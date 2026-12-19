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
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const activity = new IntegrationsActivity(
      integrationService as any,
      { refresh } as any,
      channelEgressService
    );
    return {
      activity,
      integrationService,
      refresh,
      getSeenDispatcher: () => seenDispatcher,
    };
  };

  it('runs the scheduled refresh inside the channel dispatcher without returning credentials', async () => {
    const { activity, integrationService, refresh, getSeenDispatcher } = build({
      identifier: 'custom-proxy',
      regionId: 'region-1',
      vpnVersion: 'v1',
    });

    await expect(
      activity.refreshToken({ id: 'int-1', organizationId: 'org-1' })
    ).resolves.toBe(true);

    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'org-1',
      'int-1'
    );
    expect(refresh).toHaveBeenCalledWith(integration);
    expect(getSeenDispatcher()).toBe(vpnDispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it('keeps direct egress for a channel without a VPN selection', async () => {
    const { activity, getSeenDispatcher } = build(null);

    await activity.refreshToken(integration);

    expect(getSeenDispatcher()).toBeUndefined();
  });

  it('returns only non-secret scheduling metadata for Inngest step output', async () => {
    const { activity, integrationService } = build(null);
    integrationService.getIntegrationById.mockResolvedValue({
      ...integration,
      tokenExpiration: new Date('2027-01-01T00:00:00.000Z'),
      deletedAt: null,
      refreshNeeded: false,
      token: 'decrypted-access-token',
      refreshToken: 'decrypted-refresh-token',
      customInstanceDetails: 'decrypted-instance-secret',
    });

    const result = await activity.getIntegrationsById('int-1', 'org-1');

    expect(result).toEqual({
      id: 'int-1',
      organizationId: 'org-1',
      tokenExpiration: new Date('2027-01-01T00:00:00.000Z'),
      deletedAt: null,
      refreshNeeded: false,
    });
    expect(result).not.toHaveProperty('token');
    expect(result).not.toHaveProperty('refreshToken');
    expect(result).not.toHaveProperty('customInstanceDetails');
  });
});
