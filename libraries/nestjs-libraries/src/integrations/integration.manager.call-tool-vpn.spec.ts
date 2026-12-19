import { describe, it, expect, vi } from 'vitest';
import { IntegrationManager } from './integration.manager';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

// POST /integrations/function (and mention autocomplete, which dispatches
// through the same callTool chokepoint) invokes a provider outside publish. It
// must enter the channel's VPN dispatcher or the request egresses from the
// server IP. Selection resolution itself (no selection, unresolved proxy,
// resolution failure) is covered by ChannelEgressService's own spec.
describe('IntegrationManager.callTool VPN egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    providerConfigId: 'cfg-1',
    internalId: 'internal-1',
    token: 'token',
  };

  const build = (
    overrides: {
      dispatcher?: unknown;
      refresh?: unknown;
    } = {}
  ) => {
    const repository = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const refreshIntegrationService = {
      refresh: vi.fn().mockResolvedValue({ accessToken: 'fresh-token' }),
      ...(overrides.refresh as object),
    };
    const channelEgressService = {
      resolve: vi
        .fn()
        .mockResolvedValue(
          overrides.dispatcher === undefined
            ? { tag: 'vpn' }
            : overrides.dispatcher
        ),
    };

    const manager = new IntegrationManager(
      {} as any,
      { listManifests: vi.fn().mockReturnValue([]) } as any,
      {} as any,
      repository as any,
      refreshIntegrationService as any,
      channelEgressService as any
    );
    return {
      manager,
      repository,
      refreshIntegrationService,
      channelEgressService,
    };
  };

  const stubProvider = (manager: IntegrationManager, provider: any) => {
    (manager as any).getSocialIntegration = vi
      .fn()
      .mockResolvedValue(provider);
    (manager as any).getAllTools = vi
      .fn()
      .mockReturnValue({ x: [{ methodName: 'mention' }] });
  };

  it('runs a dynamic tool call through the channel dispatcher', async () => {
    const dispatcher = { tag: 'vpn' };
    let seen: unknown;
    const provider = {
      identifier: 'x',
      mention: vi.fn(async () => {
        seen = getVpnDispatcher();
        return [];
      }),
    };
    const { manager, channelEgressService } = build({ dispatcher });
    stubProvider(manager, provider);

    const result = await manager.callTool('org-1', 'int-1', 'mention', {
      query: 'postmill',
    });

    expect(result).toEqual([]);
    expect(seen).toBe(dispatcher);
    expect(channelEgressService.resolve).toHaveBeenCalledWith(integration);
  });

  it('falls back to direct egress when the channel has no dispatcher', async () => {
    let seen: unknown = 'unset';
    const provider = {
      identifier: 'x',
      mention: vi.fn(async () => {
        seen = getVpnDispatcher();
        return [];
      }),
    };
    const { manager, channelEgressService } = build();
    channelEgressService.resolve.mockResolvedValue(undefined);
    stubProvider(manager, provider);

    await manager.callTool('org-1', 'int-1', 'mention', { query: 'a' });

    expect(seen).toBeUndefined();
  });

  it('keeps the dispatcher across the token-refresh retry', async () => {
    const dispatcher = { tag: 'vpn' };
    const seen: unknown[] = [];
    const provider = {
      identifier: 'x',
      refreshWait: false,
      mention: vi
        .fn()
        .mockImplementationOnce(async () => {
          seen.push(getVpnDispatcher());
          throw new RefreshToken('expired');
        })
        .mockImplementationOnce(async () => {
          seen.push(getVpnDispatcher());
          return [];
        }),
    };
    const { manager, refreshIntegrationService, channelEgressService } = build({
      dispatcher,
    });
    stubProvider(manager, provider);

    const result = await manager.callTool('org-1', 'int-1', 'mention', {
      query: 'postmill',
    });

    expect(result).toEqual([]);
    expect(provider.mention).toHaveBeenCalledTimes(2);
    expect(refreshIntegrationService.refresh).toHaveBeenCalledWith(integration);
    expect(seen).toEqual([dispatcher, dispatcher]);
    expect(channelEgressService.resolve).toHaveBeenCalledTimes(2);
  });
});
