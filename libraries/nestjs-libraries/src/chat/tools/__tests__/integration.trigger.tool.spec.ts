import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { getVpnDispatcher, runWithVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { IntegrationTriggerTool } from '../integration.trigger.tool';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

// Neutralize the 10s refresh-wait sleep so the bounded-retry test is instant.
vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn().mockResolvedValue(undefined),
}));

const org = makeOrganization();
const user = makeUser();

const baseInput = {
  integrationId: 'int-1',
  methodName: 'search',
  dataSchema: [{ key: 'q', value: 'hello' }],
};

function makeChannelEgress(dispatcher?: any) {
  return {
    resolve: vi.fn().mockResolvedValue(dispatcher),
  };
}

describe('IntegrationTriggerTool (9.3)', () => {
  it('bounds the refresh-retry loop and returns a structured error (does not spin forever)', async () => {
    const integration = {
      providerIdentifier: 'x',
      token: 'token-1',
      internalId: 'internal-1',
    };
    const search = vi.fn().mockRejectedValue(new RefreshToken());
    const integrationProvider = { identifier: 'x', search, refreshWait: true };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi.fn().mockReturnValue({
        x: [{ methodName: 'search', description: 'Search', dataSchema: [] }],
      }),
    };
    // Always succeeds → without a bound the loop would retry endlessly.
    const refreshIntegrationService = {
      refresh: vi.fn().mockResolvedValue({ accessToken: 'fresh-token' }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      refreshIntegrationService as any,
      makeChannelEgress() as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    // Exactly 2 provider calls (initial + one retry), then bail — not infinite.
    expect(search).toHaveBeenCalledTimes(2);
    expect(result.output).toMatch(/kept expiring/i);
  });

  it('returns a structured error when a refresh yields no accessToken', async () => {
    const integration = { providerIdentifier: 'x', token: 't', internalId: 'i' };
    const integrationProvider = {
      identifier: 'x',
      search: vi.fn().mockRejectedValue(new RefreshToken()),
      refreshWait: false,
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    // Truthy data but no accessToken → the old empty `else {}` swallowed this.
    const refreshIntegrationService = {
      refresh: vi.fn().mockResolvedValue({ accessToken: undefined }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      refreshIntegrationService as any,
      makeChannelEgress() as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toMatch(/did not return a new access token/i);
    expect(result.output).not.toMatch(/unexpected error/i);
  });

  it('throws via parseOrg when the org context has no id (fail-closed) and never queries an integration', async () => {
    const integrationService = { getIntegrationById: vi.fn() };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn(),
      getAllTools: vi.fn(),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      makeChannelEgress() as any
    );

    await expect(
      executeTool(tool, {
        inputData: baseInput,
        organization: { name: 'No Id Org' }, // missing id
        user,
        access: { mode: 'user' },
      })
    ).rejects.toThrow('Organization context missing id');

    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
  });

  it('lets a NON-array successful provider payload survive the outputSchema', async () => {
    const integration = { providerIdentifier: 'x', token: 't', internalId: 'i' };
    // A plain object payload — the old `z.array(...)` schema would reject this.
    const payload = { profile: { id: 'u-1', handle: '@bob' }, followers: 42 };
    const integrationProvider = {
      identifier: 'x',
      search: vi.fn().mockResolvedValue(payload),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      makeChannelEgress() as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(result.output).toEqual(payload);

    // The declared outputSchema must ACCEPT the non-array success (mastra's
    // validateToolOutput would otherwise replace it with a validation error).
    const outputSchema = (tool.run() as any).outputSchema;
    expect(outputSchema.safeParse(result).success).toBe(true);
  });

  it('runs the provider method inside the channel VPN dispatcher', async () => {
    const dispatcher = { tag: 'vpn' } as any;
    const observed: Array<ReturnType<typeof getVpnDispatcher>> = [];
    const integration = {
      providerIdentifier: 'x',
      providerConfigId: 'cfg-channel',
      token: 'token-1',
      internalId: 'internal-1',
    };
    const integrationProvider = {
      identifier: 'x',
      search: vi.fn().mockImplementation(async () => {
        observed.push(getVpnDispatcher());
        return [{ id: 'result-1' }];
      }),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    const channelEgress = makeChannelEgress(dispatcher);
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      channelEgress as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(channelEgress.resolve).toHaveBeenCalledWith(integration);
    // The real AsyncLocalStorage value observed inside the provider call — not
    // just that a wrapper was mocked.
    expect(observed).toEqual([dispatcher]);
    expect(result.output).toEqual([{ id: 'result-1' }]);
  });

  it('keeps the channel dispatcher across a token-refresh retry', async () => {
    const dispatcher = { tag: 'vpn' } as any;
    const observedProvider: Array<ReturnType<typeof getVpnDispatcher>> = [];
    const observedRefresh: Array<ReturnType<typeof getVpnDispatcher>> = [];
    const integration = {
      providerIdentifier: 'x',
      providerConfigId: 'cfg-channel',
      token: 'token-1',
      internalId: 'internal-1',
    };
    const search = vi
      .fn()
      .mockImplementationOnce(async () => {
        observedProvider.push(getVpnDispatcher());
        throw new RefreshToken();
      })
      .mockImplementationOnce(async () => {
        observedProvider.push(getVpnDispatcher());
        return [{ id: 'result-1' }];
      });
    const integrationProvider = {
      identifier: 'x',
      search,
      refreshWait: false,
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    const refreshIntegrationService = {
      refresh: vi.fn().mockImplementation(async () => {
        observedRefresh.push(getVpnDispatcher());
        return { accessToken: 'fresh-token' };
      }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      refreshIntegrationService as any,
      makeChannelEgress(dispatcher) as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    // The refresh retry is part of the same channel-scoped call.
    expect(observedProvider).toEqual([dispatcher, dispatcher]);
    expect(observedRefresh).toEqual([dispatcher]);
    expect(result.output).toEqual([{ id: 'result-1' }]);
  });

  it('preserves an ambient dispatcher when the channel has no VPN selection', async () => {
    const ambient = { tag: 'ambient' } as any;
    let observed: ReturnType<typeof getVpnDispatcher>;
    const integration = {
      providerIdentifier: 'x',
      token: 'token-1',
      internalId: 'internal-1',
    };
    const integrationProvider = {
      identifier: 'x',
      search: vi.fn().mockImplementation(async () => {
        observed = getVpnDispatcher();
        return [];
      }),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      makeChannelEgress(undefined) as any
    );

    await runWithVpnDispatcher(ambient, () =>
      executeTool(tool, {
        inputData: baseInput,
        organization: org,
        user,
        access: { mode: 'user' },
      })
    );

    expect(observed!).toBe(ambient);
  });

  it('leaves direct egress in place when the channel has no VPN selection and none is ambient', async () => {
    let observed: ReturnType<typeof getVpnDispatcher> = { tag: 'unset' } as any;
    const integration = {
      providerIdentifier: 'x',
      token: 'token-1',
      internalId: 'internal-1',
    };
    const integrationProvider = {
      identifier: 'x',
      search: vi.fn().mockImplementation(async () => {
        observed = getVpnDispatcher();
        return [];
      }),
    };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi
        .fn()
        .mockReturnValue({ x: [{ methodName: 'search', dataSchema: [] }] }),
    };
    const channelEgress = makeChannelEgress(undefined);
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      channelEgress as any
    );

    const result = await executeTool(tool, {
      inputData: baseInput,
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(channelEgress.resolve).toHaveBeenCalledWith(integration);
    expect(observed).toBeUndefined();
    expect(result.output).toEqual([]);
  });
  it('resolves the channel-bound config and forwards its credentials to a Discord tool', async () => {
    const integration = {
      id: 'int-1',
      providerIdentifier: 'discord',
      token: 'token-1',
      internalId: 'guild-1',
      providerConfigId: 'cfg-2',
    };
    const clientInformation = {
      client_id: 'second-id',
      client_secret: 'second-secret',
      instanceUrl: '',
      token: 'second-bot-token',
    };
    const channels = vi.fn().mockResolvedValue([]);
    const integrationProvider = { identifier: 'discord', channels };
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
    };
    const integrationManager = {
      requireClientInformation: vi.fn().mockResolvedValue(clientInformation),
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(integrationProvider),
      getAllTools: vi.fn().mockReturnValue({
        discord: [{ methodName: 'channels', description: 'Channels', dataSchema: [] }],
      }),
    };
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh: vi.fn() } as any,
      makeChannelEgress() as any
    );

    const result = await executeTool(tool, {
      inputData: {
        integrationId: 'int-1',
        methodName: 'channels',
        dataSchema: [],
      },
      organization: org,
      user,
      access: { mode: 'user' },
    });

    expect(integrationManager.requireClientInformation).toHaveBeenCalledWith(
      'discord',
      'org-test-1',
      'cfg-2'
    );
    expect(channels).toHaveBeenCalledWith(
      'token-1',
      {},
      'guild-1',
      integration,
      clientInformation
    );
    expect(result.output).toEqual([]);
  });
});

describe('IntegrationTriggerTool channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-test-1',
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
    const integrationService = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      disconnectChannel: vi.fn(),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      getAllTools: vi.fn().mockReturnValue({
        x: [{ methodName: 'search', dataSchema: [] }],
      }),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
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
    const tool = new IntegrationTriggerTool(
      integrationManager as any,
      integrationService as any,
      { refresh } as any,
      egress
    );

    return { tool, providerSeen, refreshSeen };
  };

  it.each([true, false])(
    'runs the agent provider tool and token refresh with VPN=%s',
    async (vpn) => {
      const { tool, providerSeen, refreshSeen } = build(vpn);

      const result = await executeTool(tool, {
        inputData: baseInput,
        organization: org,
        user,
        access: { mode: 'user' },
      });

      expect(result).toEqual({ output: { ok: true } });
      const expected = vpn ? dispatcher : undefined;
      expect(providerSeen).toEqual([expected, expected]);
      expect(refreshSeen).toEqual([expected]);
      expect(getVpnDispatcher()).toBeUndefined();
    }
  );
});
