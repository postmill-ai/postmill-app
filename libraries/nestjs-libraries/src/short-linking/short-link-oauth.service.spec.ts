import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

const redisStore = new Map<string, string>();
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
      return 1;
    }),
  },
}));

// The callback validates the redirect against FRONTEND_URL / the allowlist at
// module load; this spec is about fingerprints, so accept the test redirect.
vi.mock('@postmill-ai/nestjs-libraries/security/return-url.validator', () => ({
  isAllowedReturnUrl: () => true,
}));

import { ShortLinkOAuthService } from './short-link-oauth.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { OrgShortLinkSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { ProviderKernel } from '@postmill-ai/provider-kernel';
import type { ShortLinkAdapter } from '@postmill-ai/nestjs-libraries/short-linking/short-link.interface';
import { shortLinkAccountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

const ORG = 'org-1';
const IDENTIFIER = 'bitly';
const REDIRECT_URI = 'https://app.example.com/settings/shortlinks';
const CREDENTIALS = { accessToken: 'new-token', groupGuid: 'group-1' };

const adapter: ShortLinkAdapter = {
  identifier: IDENTIFIER,
  name: 'Bitly',
  authType: 'oauth2',
  capabilities: {
    create: true,
    expand: true,
    statistics: true,
    bulkStatistics: true,
    customDomain: true,
  },
  credentialFields: [
    { key: 'accessToken', label: 'Access Token', type: 'password', required: true },
  ],
  resolveDomain: () => 'bit.ly',
  validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
  createShortLink: vi.fn().mockResolvedValue({ shortUrl: 'https://bit.ly/abc' }),
  oauth: {
    authorizeUrl: vi.fn().mockReturnValue('https://bit.ly/oauth'),
    exchangeCode: vi.fn().mockResolvedValue(CREDENTIALS),
  },
};

function storedConfig(overrides?: Record<string, unknown>) {
  return {
    id: 'cfg-1',
    organizationId: ORG,
    identifier: IDENTIFIER,
    name: 'Bitly',
    credentials: `encrypted:${JSON.stringify({ accessToken: 'old-token' })}`,
    customDomain: 'go.acme.com',
    extraConfig: `encrypted:${JSON.stringify({ clientId: 'cid', clientSecret: 'cs' })}`,
    enabled: true,
    isActive: true,
    version: 'v1',
    accountFingerprint: 'old-fingerprint',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('ShortLinkOAuthService', () => {
  let settings: OrgShortLinkSettingsService;
  let oauth: ShortLinkOAuthService;
  let repository: any;
  let encryption: any;
  let resolution: any;
  let kernel: any;

  const stageState = (state = 'state-1') => {
    redisStore.set(
      `shortlink:oauth:${ORG}:${state}`,
      JSON.stringify({
        codeVerifier: 'verifier',
        redirectUri: REDIRECT_URI,
        identifier: IDENTIFIER,
      }),
    );
    return state;
  };

  beforeEach(() => {
    redisStore.clear();
    vi.clearAllMocks();
    (adapter.oauth!.exchangeCode as any).mockResolvedValue(CREDENTIALS);

    repository = {
      getByOrg: vi.fn().mockResolvedValue([]),
      getByIdentifier: vi.fn().mockResolvedValue(null),
      getActiveByIdentifier: vi.fn().mockResolvedValue(null),
      getById: vi.fn().mockResolvedValue(null),
      getActive: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      updateById: vi.fn().mockResolvedValue({}),
      setActive: vi.fn().mockResolvedValue({}),
    };

    encryption = {
      encrypt: vi.fn((value: string) => `encrypted:${value}`),
      decrypt: vi.fn((value: string) => {
        if (typeof value !== 'string' || !value.startsWith('encrypted:')) {
          throw new Error('Not encrypted');
        }
        return value.slice('encrypted:'.length);
      }),
    };

    resolution = {
      resolveShortLink: vi.fn().mockReturnValue(adapter),
      latestActiveVersion: vi.fn().mockReturnValue('v1'),
      resolveWriteVersion: vi.fn((_domain: string, _provider: string, version?: string) => version ?? 'v1'),
      invalidate: vi.fn(),
    };

    kernel = { listManifests: vi.fn().mockReturnValue([]) };

    settings = new OrgShortLinkSettingsService(
      repository as OrgShortLinkSettingsRepository,
      encryption as EncryptionService,
      resolution as ProviderResolutionService,
      kernel as ProviderKernel,
    );
    oauth = new ShortLinkOAuthService(settings);
  });

  it('persists the same fingerprint on an OAuth reconnect as a manual save', async () => {
    const existing = storedConfig();
    repository.getActiveByIdentifier.mockResolvedValue(existing);
    repository.getByIdentifier.mockResolvedValue(existing);
    repository.getById.mockResolvedValue(existing);

    // Manual save (includes the custom domain).
    await settings.upsertConfig(ORG, IDENTIFIER, {
      credentials: CREDENTIALS,
      customDomain: 'go.acme.com',
    });
    const manualFingerprint = repository.updateById.mock.calls[0][2].accountFingerprint;

    // OAuth reconnect of the same config (only tokens change).
    repository.updateById.mockClear();
    const state = stageState();
    await oauth.oauthCallback(ORG, IDENTIFIER, 'code', state, REDIRECT_URI, 'v1');
    const oauthFingerprint = repository.updateById.mock.calls[0][2].accountFingerprint;

    expect(manualFingerprint).toBe(
      shortLinkAccountFingerprint(IDENTIFIER, CREDENTIALS, 'go.acme.com'),
    );
    expect(oauthFingerprint).toBe(manualFingerprint);
  });

  it('sets the fingerprint on a first connect after saving client settings', async () => {
    const savedOnly = storedConfig({ credentials: null, customDomain: null });
    repository.getActiveByIdentifier.mockResolvedValue(savedOnly);
    repository.getByIdentifier.mockResolvedValue(savedOnly);
    repository.getById.mockResolvedValue(savedOnly);
    const state = stageState();

    await oauth.oauthCallback(ORG, IDENTIFIER, 'code', state, REDIRECT_URI, 'v1');

    expect(repository.upsert).not.toHaveBeenCalled();
    expect(repository.updateById).toHaveBeenCalledWith(
      ORG,
      'cfg-1',
      expect.objectContaining({
        enabled: true,
        credentials: expect.stringContaining('encrypted:'),
        accountFingerprint: shortLinkAccountFingerprint(IDENTIFIER, CREDENTIALS),
        version: 'v1',
      }),
    );
  });

  const redirectUri = 'https://app.example.com/settings?tab=shortlinks';

  function setup() {
    const adapter = {
      oauth: {
        authorizeUrl: vi.fn(
          () => 'https://bitly.com/oauth/authorize?client_id=saved-client-id',
        ),
        exchangeCode: vi.fn().mockResolvedValue({ accessToken: 'token' }),
      },
    };
    const org = {
      requireAdapter: vi.fn(() => adapter),
      getPinnedVersion: vi.fn().mockResolvedValue('v1'),
      getConfigForProvider: vi.fn(),
      getExistingConfigId: vi.fn().mockResolvedValue(null),
      updateById: vi.fn(),
      upsert: vi.fn().mockResolvedValue({}),
      computeAccountFingerprint: vi.fn().mockReturnValue('fingerprint'),
    };
    const service = new ShortLinkOAuthService(
      org as unknown as OrgShortLinkSettingsService,
    );
    return { service, adapter, org };
  }

  describe('getOAuthUrl', () => {
    it('rejects a provider that has no saved OAuth client settings', async () => {
      const { service, adapter, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: {},
      });

      await expect(service.getOAuthUrl('org-1', 'bitly', redirectUri)).rejects.toThrow(
        BadRequestException,
      );
      expect(adapter.oauth.authorizeUrl).not.toHaveBeenCalled();
      // No transient OAuth state should be minted for a URL we refuse to build.
      expect(ioRedis.set).not.toHaveBeenCalled();
    });

    it('rejects when the saved client secret is missing', async () => {
      const { service, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: { clientId: 'saved-client-id' },
      });

      await expect(service.getOAuthUrl('org-1', 'bitly', redirectUri)).rejects.toThrow(
        /client secret/i,
      );
    });

    it('builds the authorize URL from the saved client settings', async () => {
      const { service, adapter, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: { clientId: 'saved-client-id', clientSecret: 'saved-secret' },
      });

      const result = await service.getOAuthUrl('org-1', 'bitly', redirectUri);

      expect(result.url).toContain('client_id=saved-client-id');
      expect(adapter.oauth.authorizeUrl).toHaveBeenCalledWith(
        {
          orgId: 'org-1',
          credentials: {},
          extraConfig: {
            clientId: 'saved-client-id',
            clientSecret: 'saved-secret',
          },
        },
        expect.any(String),
        redirectUri,
        expect.any(String),
      );
      expect(ioRedis.set).toHaveBeenCalledWith(
        expect.stringContaining('shortlink:oauth:org-1:'),
        expect.any(String),
        'EX',
        600,
      );
    });
  });

  describe('oauthCallback', () => {
    it('refuses to exchange a code when the saved client settings are gone', async () => {
      const { service, adapter, org } = setup();
      redisStore.set(
        'shortlink:oauth:org-1:state',
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUri,
          identifier: 'bitly',
        }),
      );
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: {},
      });

      await expect(
        service.oauthCallback('org-1', 'bitly', 'code', 'state', redirectUri),
      ).rejects.toThrow(BadRequestException);
      expect(adapter.oauth.exchangeCode).not.toHaveBeenCalled();
    });
  });
});
