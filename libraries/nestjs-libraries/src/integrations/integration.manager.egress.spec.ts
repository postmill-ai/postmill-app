import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { IntegrationManager } from './integration.manager';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

describe('IntegrationManager.callTool channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'x',
    internalId: 'internal-1',
    token: 'token-1',
  } as any;
  const dispatcher = { id: 'vpn-dispatcher-1' };

  const build = (vpn: boolean) => {
    const providerSeen: unknown[] = [];
    const refreshSeen: unknown[] = [];
    let shouldRefresh = true;
    const provider = {
      identifier: 'x',
      refreshWait: false,
      search: vi.fn(async () => {
        providerSeen.push(getVpnDispatcher());
        if (shouldRefresh) {
          shouldRefresh = false;
          throw new RefreshToken();
        }
        return { ok: true };
      }),
    };
    const refresh = vi.fn(async () => {
      refreshSeen.push(getVpnDispatcher());
      return { accessToken: 'fresh-token' };
    });
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue(
          vpn
            ? {
                identifier: 'custom-proxy',
                regionId: 'region-1',
                vpnVersion: 'v1',
              }
            : null
        ),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(dispatcher) } as any
    );
    const manager = new IntegrationManager(
      {} as any,
      {} as any,
      {} as any,
      { getIntegrationById: vi.fn().mockResolvedValue(integration) } as any,
      { refresh } as any,
      egress
    );
    vi.spyOn(manager, 'getSocialIntegration').mockResolvedValue(provider as any);
    vi.spyOn(manager, 'getAllTools').mockReturnValue({
      x: [{ methodName: 'search', description: 'Search', dataSchema: [] }],
    } as any);

    return { manager, providerSeen, refreshSeen };
  };

  it.each([true, false])(
    'runs the provider tool and token refresh with VPN=%s',
    async (vpn) => {
      const { manager, providerSeen, refreshSeen } = build(vpn);

      await expect(
        manager.callTool('org-1', 'int-1', 'search', { q: 'hello' })
      ).resolves.toEqual({ ok: true });

      const expected = vpn ? dispatcher : undefined;
      expect(providerSeen).toEqual([expected, expected]);
      expect(refreshSeen).toEqual([expected]);
      expect(getVpnDispatcher()).toBeUndefined();
    }
  );
});
