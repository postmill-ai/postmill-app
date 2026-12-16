import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelEgressService } from './channel-egress.service';
import { getVpnDispatcher } from './vpn.context';

describe('ChannelEgressService', () => {
  const integration = {
    id: 'integration-1',
    organizationId: 'org-1',
    providerConfigId: 'config-1',
    providerIdentifier: 'x',
  } as any;
  let orgProviderConfigService: Record<string, ReturnType<typeof vi.fn>>;
  let orgVpnConfigService: Record<string, ReturnType<typeof vi.fn>>;
  let vpnDispatcherService: Record<string, ReturnType<typeof vi.fn>>;
  let service: ChannelEgressService;

  beforeEach(() => {
    vi.clearAllMocks();
    orgProviderConfigService = {
      getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
        identifier: 'custom-proxy',
        regionId: 'region-1',
        vpnVersion: 'v1',
      }),
    };
    orgVpnConfigService = {
      resolveProxyForChannel: vi.fn().mockResolvedValue({ region: { id: 'region-1' } }),
    };
    vpnDispatcherService = { get: vi.fn().mockReturnValue({ id: 'dispatcher-1' }) };
    service = new ChannelEgressService(
      orgProviderConfigService as any,
      orgVpnConfigService as any,
      vpnDispatcherService as any
    );
  });

  it('resolves the integration selection into a dispatcher', async () => {
    const result = await service.resolve(integration);

    expect(orgProviderConfigService.getVpnSelectionForIntegration).toHaveBeenCalledWith(
      'org-1',
      'config-1',
      'x'
    );
    expect(orgVpnConfigService.resolveProxyForChannel).toHaveBeenCalledWith(
      'org-1',
      'custom-proxy',
      'region-1',
      'v1'
    );
    expect(vpnDispatcherService.get).toHaveBeenCalledWith(
      'org-1',
      'custom-proxy',
      { region: { id: 'region-1' } }
    );
    expect(result).toEqual({ id: 'dispatcher-1' });
  });

  it('runs the complete operation inside the resolved dispatcher context', async () => {
    const dispatcher = await service.run(integration, async () => getVpnDispatcher());

    expect(dispatcher).toEqual({ id: 'dispatcher-1' });
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it('returns direct egress when no selection or proxy is available', async () => {
    orgProviderConfigService.getVpnSelectionForIntegration.mockResolvedValue(null);

    await expect(service.resolve(integration)).resolves.toBeUndefined();
    expect(orgVpnConfigService.resolveProxyForChannel).not.toHaveBeenCalled();
  });

  it('falls back to direct egress when resolution fails', async () => {
    orgProviderConfigService.getVpnSelectionForIntegration.mockRejectedValue(
      new Error('config unavailable')
    );

    await expect(service.resolve(integration)).resolves.toBeUndefined();
  });
});
