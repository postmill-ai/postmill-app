import { describe, it, expect, vi } from 'vitest';
import { IntegrationsActivity } from './integrations.activity';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

describe('IntegrationsActivity scheduled token refresh', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'x',
  } as any;
  const vpnDispatcher = { id: 'vpn-dispatcher-1' };

  const build = (selection: Record<string, string> | null) => {
    let seenDispatcher: unknown;
    const refresh = vi.fn(async () => {
      seenDispatcher = getVpnDispatcher();
      return { accessToken: 'fresh-token' };
    });
    const egressConfig = {
      getVpnSelectionForIntegration: vi.fn().mockResolvedValue(selection),
    };
    const channelEgressService = new ChannelEgressService(
      egressConfig as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
    );
    const activity = new IntegrationsActivity(
      {} as any,
      { refresh } as any,
      channelEgressService
    );
    return {
      activity,
      refresh,
      getSeenDispatcher: () => seenDispatcher,
    };
  };

  it('runs the scheduled refresh inside the channel dispatcher', async () => {
    const { activity, refresh, getSeenDispatcher } = build({
      identifier: 'custom-proxy',
      regionId: 'region-1',
      vpnVersion: 'v1',
    });

    await expect(activity.refreshToken(integration)).resolves.toEqual({
      accessToken: 'fresh-token',
    });

    expect(refresh).toHaveBeenCalledWith(integration);
    expect(getSeenDispatcher()).toBe(vpnDispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it('keeps direct egress for a channel without a VPN selection', async () => {
    const { activity, getSeenDispatcher } = build(null);

    await activity.refreshToken(integration);

    expect(getSeenDispatcher()).toBeUndefined();
  });
});
