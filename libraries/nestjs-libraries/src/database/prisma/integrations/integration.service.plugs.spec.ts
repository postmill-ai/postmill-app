import { describe, it, expect, vi, beforeEach } from 'vitest';

// Side-effectful imports pulled in transitively by integration.service — stub them so the unit
// constructs without a Redis connection or a real storage adapter.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
  RedisService: class {},
}));
vi.mock('@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service', () => ({
  StorageService: class {
    getLocalAdapterForOrg = vi.fn().mockResolvedValue({ uploadSimple: vi.fn(), uploadFile: vi.fn() });
  },
}));

import { IntegrationService } from './integration.service';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import {
  clearAllCredentials,
  getOrgCredential,
  setCredentials,
} from '@postmill-ai/nestjs-libraries/integrations/credentials';

/**
 * Regression guard for the v3.7.1 cold-cache plug bug (§4.6).
 *
 * Plug automation hooks (e.g. X OAuth1 autoRepostPost / autoPlugPost / repostPostUsers) sign with
 * the provider's app credentials read via getOrgCredential(orgId, identifier, key), which resolves
 * from the lazily-populated per-org credential cache. Plugs run in worker processes that may not
 * have warmed the org's cache, and as of v3.7.1 there is no process.env fallback — so the plug
 * dispatchers (processPlugs / processInternalPlug) MUST warm the cache (via
 * integrationManager.getClientInformation, which ensureFresh-es the org) before invoking the plug.
 *
 * These tests model a COLD cache and a getClientInformation mock that warms it the way the real
 * OrgProviderConfigManager.ensureFresh would. If the warm is removed from the code under test, the
 * cache stays cold and the plug observes an empty app key — the semantic assertions fail.
 */
describe('IntegrationService — plug credential cache warming (v3.7.1 §4.6)', () => {
  const ORG_ID = 'org-1';
  const PROVIDER = 'x';
  const REAL_APP_KEY = 'db-app-key';
  const REAL_APP_SECRET = 'db-app-secret';
  const BOUND_APP_KEY = 'bound-app-key';
  const BOUND_APP_SECRET = 'bound-app-secret';

  let service: IntegrationService;
  let integrationRepository: any;
  let integrationManager: any;
  let callOrder: string[];
  let observedAppKey: string | undefined;
  let observedDispatcher: any;
  let channelEgressService: any;
  let observedClientInformation: any;
  const dispatcher = { id: 'vpn-dispatcher' };

  // The plug method a provider would expose — reads its app key from the org credential cache and
  // captures the channel-bound client information passed by the dispatcher. X's plug hooks
  // (autoRepostPost / autoPlugPost / repostPostUsers) sign with the bound config.
  const plugMethod = vi.fn((...args: any[]) => {
    callOrder.push('plug');
    observedAppKey = getOrgCredential(ORG_ID, PROVIDER, 'clientId');
    observedDispatcher = getVpnDispatcher();
    observedClientInformation = args[args.length - 1];
    return true;
  });

  const mockProvider = {
    identifier: PROVIDER,
    autoRepostPost: plugMethod,
    repostPostUsers: plugMethod,
  };

  beforeEach(() => {
    clearAllCredentials(); // cold cache: nothing seeded for any org
    callOrder = [];
    observedAppKey = undefined;
    observedDispatcher = undefined;
    observedClientInformation = undefined;
    plugMethod.mockClear();
    channelEgressService = {
      run: vi.fn(async (_integration: any, operation: () => any) =>
        runWithVpnDispatcher(dispatcher, operation)
      ),
    };

    integrationManager = {
      getSocialIntegration: vi.fn().mockReturnValue(mockProvider),
      getInternalPlugs: vi.fn().mockReturnValue({
        internalPlugs: [{ identifier: 'repost', methodName: 'repostPostUsers' }],
      }),
      // Simulate ensureFresh: resolving an org's client info populates the whole-org cred cache.
      // A configId means the caller asked for the channel's bound config, which wins over the
      // org primary cache entry.
      getClientInformation: vi.fn(
        async (identifier: string, orgId: string, configId?: string) => {
          callOrder.push('warm');
          setCredentials(orgId, identifier, {
            clientId: REAL_APP_KEY,
            clientSecret: REAL_APP_SECRET,
          });
          return configId
            ? {
                client_id: BOUND_APP_KEY,
                client_secret: BOUND_APP_SECRET,
                instanceUrl: '',
              }
            : {
                client_id: REAL_APP_KEY,
                client_secret: REAL_APP_SECRET,
                instanceUrl: '',
              };
        }
      ),
    };

    integrationRepository = {
      getPlugForSystem: vi.fn().mockResolvedValue({
        id: 'plug-1',
        plugFunction: 'autoRepostPost',
        data: JSON.stringify([{ name: 'likesAmount', value: '10' }]),
        integration: {
          id: 'integration-1',
          organizationId: ORG_ID,
          providerIdentifier: PROVIDER,
          providerConfigId: 'cfg-second',
        },
      }),
      getIntegrationById: vi.fn().mockResolvedValue({
        id: 'integration-1',
        organizationId: ORG_ID,
        providerIdentifier: PROVIDER,
        providerConfigId: 'cfg-second',
      }),
    };

    service = new IntegrationService(
      integrationRepository as any,
      {} as any, // AutopostService (unused here)
      integrationManager as any,
      {} as any, // NotificationService (unused here)
      {} as any, // RefreshIntegrationService (unused here)
      {} as any, // StorageService (unused here)
      {} as any, // AuditService (unused here)
      channelEgressService as any,
    );
  });

  describe('processPlugs', () => {
    it('warms the org credential cache and forwards the channel-bound credentials to the plug', async () => {
      await service.processPlugs({
        plugId: 'plug-1',
        postId: 'post-1',
        delay: 0,
        totalRuns: 1,
        currentRun: 1,
      });

      // Resolution happened against the exact channel-bound config.
      expect(integrationManager.getClientInformation).toHaveBeenCalledWith(
        PROVIDER,
        ORG_ID,
        'cfg-second'
      );
      // Ordering: warm strictly before the plug dispatch.
      expect(callOrder).toEqual(['warm', 'plug']);
      // The plug saw the DB-backed app key, not an empty string from a cold cache.
      expect(observedAppKey).toBe(REAL_APP_KEY);
      expect(channelEgressService.run).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'integration-1' }),
        expect.any(Function)
      );
      expect(observedDispatcher).toBe(dispatcher);
      // The plug also received the channel-bound credentials (this is what X's
      // OAuth1 hooks sign with), not the org primary's.
      expect(observedClientInformation).toMatchObject({
        client_id: BOUND_APP_KEY,
        client_secret: BOUND_APP_SECRET,
      });
    });

    it('still dispatches when credential resolution fails', async () => {
      integrationManager.getClientInformation.mockRejectedValueOnce(
        new Error('not configured')
      );

      await service.processPlugs({
        plugId: 'plug-1',
        postId: 'post-1',
        delay: 0,
        totalRuns: 1,
        currentRun: 1,
      });

      expect(callOrder).toEqual(['plug']);
      expect(observedClientInformation).toBeUndefined();
    });
  });

  describe('processInternalPlug', () => {
    it('resolves the channel-bound credentials and forwards them to the internal plug', async () => {
      await service.processInternalPlug({
        post: 'post-1',
        originalIntegration: 'integration-0',
        integration: 'integration-1',
        plugName: 'repost',
        orgId: ORG_ID,
        delay: 0,
        information: {},
      });

      expect(integrationManager.getClientInformation).toHaveBeenCalledWith(
        PROVIDER,
        ORG_ID,
        'cfg-second'
      );
      expect(callOrder).toEqual(['warm', 'plug']);
      expect(observedAppKey).toBe(REAL_APP_KEY);
      expect(channelEgressService.run).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'integration-1' }),
        expect.any(Function)
      );
      expect(observedDispatcher).toBe(dispatcher);
      expect(observedClientInformation).toMatchObject({
        client_id: BOUND_APP_KEY,
        client_secret: BOUND_APP_SECRET,
      });
    });

    it('still dispatches when credential resolution fails', async () => {
      integrationManager.getClientInformation.mockRejectedValueOnce(
        new Error('not configured')
      );

      await service.processInternalPlug({
        post: 'post-1',
        originalIntegration: 'integration-0',
        integration: 'integration-1',
        plugName: 'repost',
        orgId: ORG_ID,
        delay: 0,
        information: {},
      });

      expect(callOrder).toEqual(['plug']);
      expect(observedClientInformation).toBeUndefined();
    });
  });
});
