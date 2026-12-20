import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import { IntegrationService } from './integration.service';
import { IntegrationRepository } from './integration.repository';
import { incompleteAnalytics } from '@postmill-ai/provider-kernel';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

const redis = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  };
});

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redis,
}));

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: vi.fn() },
  isInngestEnabled: vi.fn().mockReturnValue(true),
}));

describe('IntegrationService.getIntegrationsHealth', () => {
  it('returns every non-deleted channel for the analytics health surface', async () => {
    const rows = [
      { id: 'i1', refreshNeeded: false, disabled: false },
      { id: 'i2', refreshNeeded: false, disabled: true },
    ];
    const repository = { getIntegrationsHealth: vi.fn().mockResolvedValue(rows) } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(service.getIntegrationsHealth('org-1')).resolves.toBe(rows);
    expect(repository.getIntegrationsHealth).toHaveBeenCalledWith('org-1');
  });
});

describe('IntegrationService.hasActiveIntegration', () => {
  it('delegates the organization-scoped probe to the repository', async () => {
    const repository = {
      hasActiveIntegration: vi.fn().mockResolvedValue(false),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(service.hasActiveIntegration('org-1')).resolves.toBe(false);
    expect(repository.hasActiveIntegration).toHaveBeenCalledWith('org-1');
  });
});

describe('IntegrationService.existsByInternalId', () => {
  it('resolves the provider account ID within the requested organization', async () => {
    const integration = { id: 'int-1' };
    const repository = {
      existsByInternalId: vi.fn().mockResolvedValue(integration),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.existsByInternalId('org-1', 'provider-account-1'),
    ).resolves.toBe(integration);
    expect(repository.existsByInternalId).toHaveBeenCalledWith(
      'org-1',
      'provider-account-1',
    );
  });
});

describe('IntegrationService.findFreeDateTime', () => {
  it('returns per-channel parsed schedules for the selected channels', async () => {
    const repository = {
      getPostingTimes: vi.fn().mockResolvedValue([
        { id: 'int-1', postingTimes: '[{"time":120},{"time":400}]' },
      ]),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    expect(await service.findFreeDateTime('org-1', ['int-1'])).toEqual([
      { id: 'int-1', times: [120, 400] },
    ]);
    expect(repository.getPostingTimes).toHaveBeenCalledWith('org-1', ['int-1']);
  });
});

describe('IntegrationService.getHealthSummary', () => {
  it('returns only unhealthy integrations and omits token fields', async () => {
    const repository = {
      getIntegrationsHealth: vi.fn().mockResolvedValue([
        { id: 'i1', name: 'X', providerIdentifier: 'x', picture: 'x.png', refreshNeeded: false, disabled: false, tokenExpiration: null },
        { id: 'i2', name: 'LinkedIn', providerIdentifier: 'linkedin', picture: 'li.png', refreshNeeded: true, disabled: false, tokenExpiration: null },
        { id: 'i3', name: 'Bluesky', providerIdentifier: 'bluesky', picture: 'bs.png', refreshNeeded: false, disabled: true, tokenExpiration: null },
      ]),
    } as any;

    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const result = await service.getHealthSummary('org-1');

    expect(result).toHaveLength(2);
    expect(result.map((i) => i.id)).toEqual(['i2', 'i3']);
    for (const item of result) {
      expect(item).not.toHaveProperty('token');
      expect(item).not.toHaveProperty('refreshToken');
    }
  });

  it('returns empty array when all channels are healthy', async () => {
    const repository = {
      getIntegrationsHealth: vi.fn().mockResolvedValue([
        { id: 'i1', refreshNeeded: false, disabled: false },
      ]),
    } as any;

    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    expect(await service.getHealthSummary('org-1')).toEqual([]);
  });
});

describe('IntegrationService.informAboutRefreshError (24h dedup)', () => {
  const integration = {
    id: 'int-yt',
    organizationId: 'org-1',
    providerIdentifier: 'youtube',
  } as any;

  const build = (hasRecent: boolean | Error) => {
    const notificationService = {
      hasRecentForIntegration: vi.fn().mockImplementation(
        hasRecent instanceof Error
          ? () => Promise.reject(hasRecent)
          : () => Promise.resolve(hasRecent)
      ),
      notify: vi.fn().mockResolvedValue(undefined),
    } as any;
    const service = new IntegrationService(
      {} as any,
      {} as any,
      {} as any,
      notificationService,
      {} as any,
      {} as any,
      {} as any
    );
    return { service, notificationService };
  };

  it('notifies when no recent refresh-error notification exists for the channel', async () => {
    const { service, notificationService } = build(false);

    await service.informAboutRefreshError('org-1', integration);

    expect(notificationService.hasRecentForIntegration).toHaveBeenCalledWith(
      'org-1',
      'channels',
      'int-yt',
      24 * 60 * 60 * 1000
    );
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'channels',
        metadata: expect.objectContaining({ integrationId: 'int-yt' }),
      })
    );
  });

  it('skips the notification when one was already sent within 24h', async () => {
    const { service, notificationService } = build(true);

    await service.informAboutRefreshError('org-1', integration);

    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('notifies anyway when the dedup probe fails (never suppress the alert)', async () => {
    const { service, notificationService } = build(new Error('db down'));

    await service.informAboutRefreshError('org-1', integration);

    expect(notificationService.notify).toHaveBeenCalled();
  });
});

describe('IntegrationService.refreshTokens', () => {
  it('continues the sweep past a failing integration', async () => {
    const failProvider = {
      identifier: 'youtube',
      oneTimeToken: false,
      refreshToken: vi.fn().mockRejectedValue(new Error('dead token')),
    };
    const okProvider = {
      identifier: 'x',
      oneTimeToken: false,
      refreshToken: vi.fn().mockResolvedValue({
        refreshToken: 'new-r',
        accessToken: 'new-a',
        expiresIn: 3600,
        name: 'Provider-renamed X account',
      }),
    };
    const repository = {
      needsToBeRefreshed: vi.fn().mockResolvedValue([
        { id: 'i-dead', organizationId: 'org-1', providerIdentifier: 'youtube', providerVersion: 'v1', refreshToken: 'old-r', name: 'YT', internalId: 'yt-1' },
        { id: 'i-ok', organizationId: 'org-1', providerIdentifier: 'x', providerVersion: 'v1', refreshToken: 'old-x', name: 'X', internalId: 'x-1' },
      ]),
      refreshNeeded: vi.fn().mockResolvedValue(undefined),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi.fn((id: string) =>
        id === 'youtube' ? failProvider : okProvider
      ),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    } as any;
    const notificationService = {
      hasRecentForIntegration: vi.fn().mockResolvedValue(false),
      notify: vi.fn().mockResolvedValue(undefined),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      notificationService,
      {} as any,
      {} as any,
      {} as any,
      { resolve: vi.fn().mockResolvedValue(undefined) } as any
    );
    const upsert = vi
      .spyOn(service, 'createOrUpdateIntegration')
      .mockResolvedValue({} as any);

    await service.refreshTokens();

    // The dead channel is flagged + the user alerted (deduped)…
    expect(repository.refreshNeeded).toHaveBeenCalledWith('org-1', 'i-dead');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    // …and the healthy channel behind it still refreshes (no batch abort).
    expect(okProvider.refreshToken).toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(
      undefined,
      false,
      'org-1',
      'X',
      undefined,
      'social',
      'x-1',
      'x',
      'new-a',
      'new-r',
      3600,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'i-ok'
    );
  });

  it('uses the refreshed business name for Pinterest', async () => {
    const provider = {
      identifier: 'pinterest',
      oneTimeToken: false,
      refreshToken: vi.fn().mockResolvedValue({
        refreshToken: 'new-r',
        accessToken: 'new-a',
        expiresIn: 3600,
        name: 'Solstice Supply Co.',
      }),
    };
    const repository = {
      needsToBeRefreshed: vi.fn().mockResolvedValue([
        {
          id: 'i-pinterest',
          organizationId: 'org-1',
          providerIdentifier: 'pinterest',
          providerVersion: 'v1',
          refreshToken: 'old-r',
          name: '123456789012345',
          internalId: 'pinterest-1',
        },
      ]),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { resolve: vi.fn().mockResolvedValue(undefined) } as any
    );
    const upsert = vi
      .spyOn(service, 'createOrUpdateIntegration')
      .mockResolvedValue({} as any);

    await service.refreshTokens();

    expect(upsert.mock.calls[0][3]).toBe('Solstice Supply Co.');
  });

  it('resolves refresh credentials through the integration named config', async () => {
    const clientInformation = {
      client_id: 'named-client',
      client_secret: 'named-secret',
    };
    const provider = {
      identifier: 'x',
      oneTimeToken: false,
      refreshToken: vi.fn().mockResolvedValue({
        refreshToken: 'new-r',
        accessToken: 'new-a',
        expiresIn: 3600,
        name: 'X',
      }),
    };
    const repository = {
      needsToBeRefreshed: vi.fn().mockResolvedValue([
        {
          id: 'i-x',
          organizationId: 'org-1',
          providerIdentifier: 'x',
          providerVersion: 'v1',
          providerConfigId: 'config-1',
          refreshToken: 'old-r',
          name: 'X',
          internalId: 'x-1',
        },
      ]),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      requireClientInformation: vi.fn(
        async (_identifier: string, _orgId: string, configId?: string) =>
          configId === 'config-1' ? clientInformation : undefined
      ),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { resolve: vi.fn().mockResolvedValue(undefined) } as any
    );
    vi.spyOn(service, 'createOrUpdateIntegration').mockResolvedValue({} as any);

    await service.refreshTokens();

    expect(manager.requireClientInformation).toHaveBeenCalledWith(
      'x',
      'org-1',
      'config-1'
    );
    expect(provider.refreshToken).toHaveBeenCalledWith('old-r', clientInformation);
  });
});

describe('IntegrationService.checkAnalytics', () => {
  beforeEach(() => {
    redis.store.clear();
    vi.clearAllMocks();
  });

  const build = (
    analytics = vi.fn(),
    refresh = vi.fn(),
    channelEgressService?: ChannelEgressService
  ) => {
    const repository = {
      getIntegrationById: vi.fn().mockResolvedValue({
        id: 'i1',
        organizationId: 'org-1',
        providerIdentifier: 'instagram',
        providerVersion: 'v1',
        providerConfigId: null,
        type: 'social',
        token: 'token',
        tokenExpiration: null,
        internalId: 'internal-1',
      }),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi.fn(() => ({ analytics })),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
      mergeExternalInstanceDetails: vi.fn((_integration: any, details: any) => details),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      { refresh } as any,
      {} as any,
      {} as any,
      channelEgressService
    );
    return { service, analytics, refresh, manager };
  };

  it('resolves client information with the provider identifier instead of the row ID', async () => {
    const { service, manager } = build(vi.fn().mockResolvedValue([]));

    await service.checkAnalytics({ id: 'org-1' } as any, 'i1', '30');

    expect(manager.requireClientInformation).toHaveBeenCalledWith(
      'instagram',
      'org-1',
      null
    );
  });

  it('caches a rejected provider fetch separately and allows recovery', async () => {
    const analytics = vi
      .fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce([
        { label: 'Likes', data: [{ date: '2026-01-02', total: 5 }] },
      ]);
    const { service } = build(analytics);
    const org = { id: 'org-1' } as any;

    await expect(service.checkAnalytics(org, 'i1', '30')).rejects.toThrow(
      'provider unavailable'
    );
    expect(redis.store.has('integration:org-1:i1:30')).toBe(false);
    expect(redis.store.get('integration-failed:org-1:i1:30')).toBe('1');

    await expect(service.checkAnalytics(org, 'i1', '30')).rejects.toThrow(
      'Analytics refresh failed recently'
    );
    expect(analytics).toHaveBeenCalledTimes(1);

    redis.store.delete('integration-failed:org-1:i1:30');
    await expect(service.checkAnalytics(org, 'i1', '30')).resolves.toEqual([
      { label: 'Likes', data: [{ date: '2026-01-02', total: 5 }] },
    ]);
    expect(analytics).toHaveBeenCalledTimes(2);
    expect(redis.store.get('integration:org-1:i1:30')).toBe(
      JSON.stringify([
        { label: 'Likes', data: [{ date: '2026-01-02', total: 5 }] },
      ])
    );
  });

  it('treats an incomplete provider analytics result as a failure and does not cache it as success', async () => {
    const analytics = vi.fn().mockResolvedValue(
      incompleteAnalytics('X timeline still had another page', [
        {
          label: 'Impressions',
          data: [{ date: '2026-01-02', total: '0' }],
        },
      ])
    );
    const { service } = build(analytics);
    const org = { id: 'org-1' } as any;

    await expect(service.checkAnalytics(org, 'i1', '30')).rejects.toThrow(
      'Analytics result incomplete: X timeline still had another page'
    );
    expect(redis.store.has('integration:org-1:i1:30')).toBe(false);
    expect(redis.store.get('integration-failed:org-1:i1:30')).toBe('1');
  });

  it('caches a missing token refresh response as a failure', async () => {
    const refresh = vi.fn().mockResolvedValue(null);
    const { service, analytics } = build(vi.fn(), refresh);

    await expect(
      service.checkAnalytics({ id: 'org-1' } as any, 'i1', '30', true)
    ).rejects.toThrow('Failed to refresh integration token');

    expect(redis.store.get('integration-failed:org-1:i1:30')).toBe('1');
    expect(redis.store.has('integration:org-1:i1:30')).toBe(false);
    expect(analytics).not.toHaveBeenCalled();
  });

  it('caches a token refresh without an access token as a failure', async () => {
    const refresh = vi.fn().mockResolvedValue({});
    const { service, analytics } = build(vi.fn(), refresh);
    const disconnect = vi
      .spyOn(service, 'disconnectChannel')
      .mockResolvedValue(undefined as any);

    await expect(
      service.checkAnalytics({ id: 'org-1' } as any, 'i1', '30', true)
    ).rejects.toThrow('Integration token refresh returned no access token');

    expect(disconnect).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'i1' })
    );
    expect(redis.store.get('integration-failed:org-1:i1:30')).toBe('1');
    expect(redis.store.has('integration:org-1:i1:30')).toBe(false);
    expect(analytics).not.toHaveBeenCalled();
  });

  it('clears the failure marker once a forced refresh succeeds', async () => {
    const rows = [{ label: 'Likes', data: [{ date: '2026-01-02', total: 5 }] }];
    const analytics = vi
      .fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce(rows);
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh' });
    const { service } = build(analytics, refresh);
    const org = { id: 'org-1' } as any;

    await expect(service.checkAnalytics(org, 'i1', '30')).rejects.toThrow(
      'provider unavailable'
    );
    await expect(service.checkAnalytics(org, 'i1', '30', true)).resolves.toEqual(
      rows
    );
    await expect(service.checkAnalytics(org, 'i1', '30')).resolves.toEqual(rows);
    expect(redis.store.has('integration-failed:org-1:i1:30')).toBe(false);
  });

  it('manual recovery bypasses the failure marker without refreshing a healthy static-token channel', async () => {
    const rows = [{ label: 'Followers', data: [{ date: '2026-01-02', total: 20 }] }];
    const analytics = vi.fn().mockResolvedValue(rows);
    const refresh = vi.fn();
    const { service } = build(analytics, refresh);
    const disconnect = vi
      .spyOn(service, 'disconnectChannel')
      .mockResolvedValue(undefined as any);
    const org = { id: 'org-1' } as any;
    redis.store.set('integration-failed:org-1:i1:30', '1');

    await expect(
      service.checkAnalytics(org, 'i1', '30', false, true)
    ).resolves.toEqual(rows);

    expect(refresh).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(analytics).toHaveBeenCalledTimes(1);
    expect(redis.store.get('integration:org-1:i1:30')).toBe(
      JSON.stringify(rows)
    );
    expect(redis.store.has('integration-failed:org-1:i1:30')).toBe(false);
  });

  it('clears the failure marker when manual recovery is served from a warm cache', async () => {
    const rows = [{ label: 'Followers', data: [{ date: '2026-01-02', total: 20 }] }];
    const analytics = vi.fn();
    const refresh = vi.fn();
    const { service } = build(analytics, refresh);
    const org = { id: 'org-1' } as any;
    redis.store.set('integration:org-1:i1:30', JSON.stringify(rows));
    redis.store.set('integration-failed:org-1:i1:30', '1');

    await expect(
      service.checkAnalytics(org, 'i1', '30', false, true)
    ).resolves.toEqual(rows);
    expect(analytics).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(redis.store.has('integration-failed:org-1:i1:30')).toBe(false);

    // The following ordinary read must recover immediately from the marker.
    await expect(service.checkAnalytics(org, 'i1', '30')).resolves.toEqual(rows);
  });

  it('passes offset windows to the provider and scopes the cache key by offset', async () => {
    const rows = [{ label: 'Likes', data: [{ date: '2026-01-02', total: 5 }] }];
    const analytics = vi.fn().mockResolvedValue(rows);
    const { service } = build(analytics);
    const org = { id: 'org-1' } as any;

    await expect(
      service.checkAnalytics(org, 'i1', '30', false, false, { offsetDays: 30 })
    ).resolves.toEqual(rows);
    expect(analytics).toHaveBeenCalledWith(
      'internal-1',
      'token',
      30,
      undefined,
      { offsetDays: 30 }
    );
    expect(redis.store.has('integration:org-1:i1:30:30')).toBe(true);

    await expect(
      service.checkAnalytics(org, 'i1', '30', false, false, { offsetDays: 30 })
    ).resolves.toEqual(rows);
    expect(analytics).toHaveBeenCalledTimes(1);
  });

  it('refreshes once then records the failure when the provider keeps throwing RefreshTokenError', async () => {
    const analytics = vi
      .fn()
      .mockRejectedValue(new RefreshTokenError('instagram', '{}', ''));
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh' });
    const { service } = build(analytics, refresh);
    const org = { id: 'org-1' } as any;

    await expect(service.checkAnalytics(org, 'i1', '30')).rejects.toThrow(
      RefreshTokenError
    );

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(analytics).toHaveBeenCalledTimes(2);
    expect(redis.store.get('integration-failed:org-1:i1:30')).toBe('1');
    expect(redis.store.has('integration:org-1:i1:30')).toBe(false);
  });

  it('runs the analytics fetch on the channel VPN dispatcher', async () => {
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };
    let seenDispatcher: unknown;
    let refreshSeenDispatcher: unknown;
    const analytics = vi.fn(async () => {
      seenDispatcher = getVpnDispatcher();
      return [];
    });
    const refresh = vi.fn(async () => {
      refreshSeenDispatcher = getVpnDispatcher();
      return { accessToken: 'fresh' };
    });
    const egress = new ChannelEgressService(
      {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
          identifier: 'custom-proxy',
          regionId: 'region-1',
          vpnVersion: 'v1',
        }),
      } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
    );
    const { service } = build(analytics, refresh, egress);

    await service.checkAnalytics({ id: 'org-1' } as any, 'i1', '30', true);

    expect(refreshSeenDispatcher).toBe(vpnDispatcher);
    expect(seenDispatcher).toBe(vpnDispatcher);
    expect(getVpnDispatcher()).toBeUndefined();
  });
});

describe('IntegrationService.refreshTokens VPN egress', () => {
  const integration = {
    id: 'i-ok',
    organizationId: 'org-1',
    providerIdentifier: 'x',
    providerConfigId: 'cfg-1',
    providerVersion: 'v1',
    refreshToken: 'old-x',
    name: 'X',
    internalId: 'x-1',
  };

  const build = (dispatcher: unknown) => {
    let seen: unknown;
    const provider = {
      identifier: 'x',
      oneTimeToken: false,
      refreshToken: vi.fn(async () => {
        seen = getVpnDispatcher();
        return { refreshToken: 'new-r', accessToken: 'new-a', expiresIn: 3600 };
      }),
    };
    const repository = {
      needsToBeRefreshed: vi.fn().mockResolvedValue([integration]),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    } as any;
    const channelEgressService = {
      resolve: vi.fn().mockResolvedValue(dispatcher),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      channelEgressService
    );
    vi.spyOn(service, 'createOrUpdateIntegration').mockResolvedValue({} as any);
    return { service, channelEgressService, seen: () => seen };
  };

  it('runs each channel token refresh inside its VPN dispatcher', async () => {
    const dispatcher = { tag: 'vpn' } as any;
    const { service, channelEgressService, seen } = build(dispatcher);

    await service.refreshTokens();

    expect(seen()).toBe(dispatcher);
    expect(channelEgressService.resolve).toHaveBeenCalledWith(integration);
  });

  it('resolves a dispatcher per channel across a multi-channel sweep', async () => {
    const integrations = ['i-a', 'i-b', 'i-c'].map((id) => ({
      ...integration,
      id,
      internalId: `${id}-internal`,
      providerConfigId: `cfg-${id}`,
    }));
    const seen: Record<string, unknown> = {};
    const providers = integrations.map((channel) => ({
      identifier: 'x',
      oneTimeToken: false,
      refreshToken: vi.fn(async () => {
        seen[channel.id] = getVpnDispatcher();
        return { refreshToken: `r-${channel.id}`, accessToken: `a-${channel.id}`, expiresIn: 3600 };
      }),
    }));
    const repository = {
      needsToBeRefreshed: vi.fn().mockResolvedValue(integrations),
    } as any;
    const manager = {
      getSocialIntegrationUnchecked: vi
        .fn()
        .mockReturnValueOnce(providers[0])
        .mockReturnValueOnce(providers[1])
        .mockReturnValueOnce(providers[2]),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    } as any;
    const channelEgressService = {
      resolve: vi.fn(async (channel: any) =>
        channel.id === 'i-c' ? undefined : { tag: channel.id }
      ),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      channelEgressService
    );
    vi.spyOn(service, 'createOrUpdateIntegration').mockResolvedValue({} as any);

    await service.refreshTokens();

    expect(seen['i-a']).toEqual({ tag: 'i-a' });
    expect(seen['i-b']).toEqual({ tag: 'i-b' });
    expect(seen['i-c']).toBeUndefined();
    expect(channelEgressService.resolve.mock.calls.map(([c]: any[]) => c.id)).toEqual([
      'i-a',
      'i-b',
      'i-c',
    ]);
  });

  it('refreshes directly when the channel has no VPN selection', async () => {
    const { service, seen } = build(undefined);

    await service.refreshTokens();

    expect(seen()).toBeUndefined();
  });

  it('keeps an ambient dispatcher when re-resolution returns undefined', async () => {
    const ambient = { tag: 'ambient' } as any;
    const { service, seen } = build(undefined);

    await runWithVpnDispatcher(ambient, () => service.refreshTokens());

    expect(seen()).toBe(ambient);
  });
});

describe('IntegrationService.deleteChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
  });

  const build = () => {
    const repository = {
      deleteChannel: vi.fn().mockResolvedValue({ id: 'int-1' }),
    } as any;
    const audit = { create: vi.fn().mockResolvedValue(undefined) } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      audit,
    );
    return { service, repository };
  };

  it('emits a refresh-token cancel with a unique id after deleting', async () => {
    const { service, repository } = build();

    const result = await service.deleteChannel('org-1', 'int-1');

    expect(repository.deleteChannel).toHaveBeenCalledWith('org-1', 'int-1');
    expect(result).toEqual({ id: 'int-1' });
    // F3: kill any still-sleeping token-refresh loop for the deleted channel.
    expect(inngest.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inngest.send).mock.calls[0][0]).toEqual({
      name: 'integration/refresh-token/cancel',
      data: { integrationId: 'int-1' },
      id: expect.stringMatching(/^refresh_cancel_int-1_[0-9a-f-]{36}$/),
    });
  });

  it('uses a fresh cancel id per delete (24h dedup window)', async () => {
    const { service } = build();

    await service.deleteChannel('org-1', 'int-1');
    await service.deleteChannel('org-1', 'int-1');

    const ids = vi.mocked(inngest.send).mock.calls.map(([event]) => (event as any).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('does not emit a cancel when Inngest is disabled', async () => {
    vi.mocked(isInngestEnabled).mockReturnValue(false);
    const { service } = build();

    await service.deleteChannel('org-1', 'int-1');

    expect(inngest.send).not.toHaveBeenCalled();
  });
});

describe('IntegrationService published-post import enqueue', () => {
  const build = (existing: boolean) => {
    const repository = {
      existsByInternalId: vi.fn().mockResolvedValue(existing),
      createOrUpdateIntegration: vi.fn().mockResolvedValue({ id: 'int-1' }),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { create: vi.fn().mockResolvedValue(undefined) } as any
    );
    return { service, repository };
  };
  const connect = (service: IntegrationService) =>
    service.createOrUpdateIntegration(
      undefined,
      false,
      'org-1',
      'Channel',
      undefined,
      'social',
      'account-1',
      'x',
      'token',
      'refresh',
      3600,
      'user',
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
  });

  it('passes no provider version through when the caller omits it', async () => {
    const { service, repository } = build(true);

    await connect(service);

    // Refresh callers omit the version; a 'v1' default here would reset a
    // pinned channel on the repository's update branch.
    expect(repository.createOrUpdateIntegration.mock.calls[0][17]).toBeUndefined();
  });

  it('enqueues a fresh event id on every explicit reconnect', async () => {
    const { service } = build(true);

    await connect(service);
    await connect(service);

    const events = vi.mocked(inngest.send).mock.calls.map(([event]) => event as any);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.name)).toEqual([
      'post/import-published',
      'post/import-published',
    ]);
    expect(events[0].id).toMatch(/^post_import_org-1_int-1_[0-9a-f-]{36}$/);
    expect(events[1].id).not.toBe(events[0].id);
  });

  it('keeps connection successful and sends the import when analytics enqueue fails', async () => {
    const { service } = build(false);
    vi.mocked(inngest.send)
      .mockRejectedValueOnce(new Error('analytics unavailable'))
      .mockResolvedValueOnce(undefined as any);

    await expect(connect(service)).resolves.toEqual({ id: 'int-1' });
    expect(vi.mocked(inngest.send).mock.calls.map(([event]) => (event as any).name)).toEqual([
      'analytics/backfill',
      'post/import-published',
    ]);
  });

  it('does not fail a reconnect when import enqueue fails', async () => {
    const { service } = build(true);
    vi.mocked(inngest.send).mockRejectedValue(new Error('queue unavailable'));

    await expect(connect(service)).resolves.toEqual({ id: 'int-1' });
  });
});


describe('IntegrationService.processInternalPlug', () => {
  it('resolves internal plugs in the organization context', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const repository = {
      getIntegrationById: vi.fn(async (_orgId: string, id: string) =>
        id === 'target'
          ? { id: 'target', providerIdentifier: 'x' }
          : { id: 'original', providerIdentifier: 'x' }
      ),
    } as any;
    const manager = {
      getInternalPlugs: vi.fn().mockResolvedValue({
        internalPlugs: [{ identifier: 'plug', methodName: 'run' }],
      }),
      getSocialIntegration: vi.fn().mockResolvedValue({ run }),
      getClientInformation: vi.fn().mockResolvedValue(undefined),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      manager,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await service.processInternalPlug({
      post: 'post-1',
      originalIntegration: 'original',
      integration: 'target',
      plugName: 'plug',
      orgId: 'org-1',
      delay: 0,
      information: {},
    });

    expect(manager.getInternalPlugs).toHaveBeenCalledWith('x', 'org-1');
    expect(run).toHaveBeenCalled();
  });
});

describe('IntegrationService.processPlugs', () => {
  it('passes the decrypted channel token to the plug provider function', async () => {
    const encryptedToken = AuthService.fixedEncryption('decrypted-access-token');
    const encryptedRefreshToken = AuthService.fixedEncryption('decrypted-refresh-token');

    // Use the real repository here so the test exercises the repository's
    // decryption contract end to end, not just a pre-decrypted mock row.
    const repository = new IntegrationRepository(
      {} as any,
      {} as any,
      {
        model: {
          plugs: {
            findFirst: vi.fn().mockResolvedValue({
              id: 'plug-1',
              plugFunction: 'autoRepostPost',
              data: JSON.stringify([{ name: 'likesAmount', value: '10' }]),
              integration: {
                id: 'int-1',
                organizationId: 'org-1',
                providerIdentifier: 'x',
                token: encryptedToken,
                refreshToken: encryptedRefreshToken,
              },
            }),
          },
        },
      } as any,
      {} as any,
    );

    const autoRepostPost = vi.fn().mockResolvedValue(true);
    const integrationManager = {
      getSocialIntegration: vi.fn().mockReturnValue({ autoRepostPost }),
      getClientInformation: vi.fn().mockResolvedValue({}),
    };
    const service = new IntegrationService(
      repository,
      {} as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.processPlugs({
        plugId: 'plug-1',
        postId: 'post-1',
        delay: 0,
        totalRuns: 1,
        currentRun: 1,
      })
    ).resolves.toBe(true);

    expect(autoRepostPost).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'int-1',
        token: 'decrypted-access-token',
        refreshToken: 'decrypted-refresh-token',
      }),
      'post-1',
      { likesAmount: '10' },
      {}
    );
  });

  it('passes the channel-bound client information resolved for the plug channel', async () => {
    const encryptedToken = AuthService.fixedEncryption('decrypted-access-token');
    const encryptedRefreshToken = AuthService.fixedEncryption('decrypted-refresh-token');
    const clientInformation = {
      client_id: 'bound-client-id',
      client_secret: 'bound-client-secret',
      instanceUrl: '',
    };

    const repository = new IntegrationRepository(
      {} as any,
      {} as any,
      {
        model: {
          plugs: {
            findFirst: vi.fn().mockResolvedValue({
              id: 'plug-1',
              plugFunction: 'autoRepostPost',
              data: JSON.stringify([{ name: 'likesAmount', value: '10' }]),
              integration: {
                id: 'int-1',
                organizationId: 'org-1',
                providerIdentifier: 'x',
                providerConfigId: 'cfg-bound',
                token: encryptedToken,
                refreshToken: encryptedRefreshToken,
              },
            }),
          },
        },
      } as any,
      {} as any,
    );

    const autoRepostPost = vi.fn().mockResolvedValue(true);
    const integrationManager = {
      getSocialIntegration: vi.fn().mockReturnValue({ autoRepostPost }),
      getClientInformation: vi.fn().mockResolvedValue(clientInformation),
    };
    const service = new IntegrationService(
      repository,
      {} as any,
      integrationManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.processPlugs({
        plugId: 'plug-1',
        postId: 'post-1',
        delay: 0,
        totalRuns: 1,
        currentRun: 1,
      })
    ).resolves.toBe(true);

    expect(integrationManager.getClientInformation).toHaveBeenCalledWith(
      'x',
      'org-1',
      'cfg-bound'
    );
    expect(autoRepostPost).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'int-1',
        token: 'decrypted-access-token',
        refreshToken: 'decrypted-refresh-token',
      }),
      'post-1',
      { likesAmount: '10' },
      clientInformation
    );
  });
});

describe('IntegrationService.saveProviderPage channel egress', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'x',
    internalId: 'internal-1',
    token: 'token-1',
    inBetweenSteps: true,
  } as any;
  const dispatcher = { id: 'vpn-dispatcher-1' };

  const build = (vpn: boolean) => {
    let seenDispatcher: unknown;
    const repository = {
      getIntegrationById: vi.fn().mockResolvedValue(integration),
      checkForDeletedOnceAndUpdate: vi.fn(),
      updateIntegration: vi.fn(),
    };
    const provider = {
      fetchPageInformation: vi.fn(async () => {
        seenDispatcher = getVpnDispatcher();
        return {
          id: 'page-1',
          name: 'Page',
          username: 'page',
          picture: null,
          access_token: 'page-token',
        };
      }),
    };
    const manager = {
      getSocialIntegration: vi.fn().mockResolvedValue(provider),
    };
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
    const service = new IntegrationService(
      repository as any,
      {} as any,
      manager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      egress
    );

    return {
      service,
      repository,
      getSeenDispatcher: () => seenDispatcher,
    };
  };

  it.each([true, false])(
    'fetches page information with VPN=%s',
    async (vpn) => {
      const { service, repository, getSeenDispatcher } = build(vpn);

      await expect(
        service.saveProviderPage('org-1', 'int-1', { id: 'page-1' })
      ).resolves.toEqual({ success: true });

      expect(getSeenDispatcher()).toBe(vpn ? dispatcher : undefined);
      expect(repository.updateIntegration).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({ internalId: 'page-1' })
      );
      expect(getVpnDispatcher()).toBeUndefined();
    }
  );
});

describe('IntegrationService.createOrUpdateIntegration — channel picture', () => {
  const localPicture =
    'https://app.example.com/uploads/org-1/2026/12/12/avatar.png';
  const remotePicture = 'https://cdn.example.com/avatar.png';
  const uploadedPicture =
    'https://app.example.com/uploads/org-1/2026/12/12/imported.png';
  let callOrder: string[];

  const build = (uploadSimple = vi.fn().mockResolvedValue(uploadedPicture)) => {
    const repository = {
      existsByInternalId: vi.fn().mockResolvedValue(true),
      createOrUpdateIntegration: vi.fn().mockImplementation(async () => {
        callOrder.push('save');
        return { id: 'int-1' };
      }),
      updateIntegrationPicture: vi.fn().mockResolvedValue({ id: 'int-1' }),
    } as any;
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/']),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({ uploadSimple }),
    } as any;
    const service = new IntegrationService(
      repository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      storage,
      { create: vi.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, repository, storage, uploadSimple };
  };

  const connect = (service: IntegrationService, picture: string) =>
    service.createOrUpdateIntegration(
      undefined,
      false,
      'org-1',
      'Channel',
      picture,
      'social',
      'account-1',
      'x',
      'token',
      'refresh',
      3600,
    );

  beforeEach(() => {
    callOrder = [];
    vi.clearAllMocks();
    vi.mocked(isInngestEnabled).mockReturnValue(true);
  });

  it('a refresh with an already-local picture makes no uploadSimple call', async () => {
    const { service, repository, storage, uploadSimple } = build();

    await connect(service, localPicture);

    expect(storage.getOrgStoragePublicPrefixes).toHaveBeenCalledWith('org-1');
    expect(storage.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(uploadSimple).not.toHaveBeenCalled();
    expect(repository.createOrUpdateIntegration).toHaveBeenCalled();
    expect(repository.createOrUpdateIntegration.mock.calls[0][4]).toBe(
      localPicture,
    );
    expect(repository.updateIntegrationPicture).not.toHaveBeenCalled();
  });

  it('recognizes a stored picture whose spelling canonicalizes to an owned prefix', async () => {
    const { service, repository, storage, uploadSimple } = build();
    storage.getOrgStoragePublicPrefixes.mockResolvedValue([
      'https://cdn.example.com/org-1/',
    ]);

    await connect(service, 'https://CDN.Example.com/org-1/avatar.png');

    expect(storage.getLocalAdapterForOrg).not.toHaveBeenCalled();
    expect(uploadSimple).not.toHaveBeenCalled();
    expect(repository.updateIntegrationPicture).not.toHaveBeenCalled();
  });

  it('persists the rotated tokens even when the picture upload fails', async () => {
    const uploadSimple = vi.fn().mockImplementation(async () => {
      callOrder.push('upload');
      throw new Error('safeFetch blocked private address');
    });
    const { service, repository } = build(uploadSimple);

    await expect(connect(service, remotePicture)).resolves.toEqual({
      id: 'int-1',
    });

    // The token write must happen before the picture is touched.
    expect(callOrder).toEqual(['save', 'upload']);
    const args = repository.createOrUpdateIntegration.mock.calls[0];
    expect(args[4]).toBe(remotePicture);
    expect(args[8]).toBe('token');
    expect(args[9]).toBe('refresh');
    expect(repository.updateIntegrationPicture).not.toHaveBeenCalled();
  });

  it('imports a remote picture after the token write and updates only the picture', async () => {
    const uploadSimple = vi.fn().mockImplementation(async () => {
      callOrder.push('upload');
      return uploadedPicture;
    });
    const { service, repository, storage } = build(uploadSimple);

    await connect(service, remotePicture);

    expect(callOrder).toEqual(['save', 'upload']);
    expect(storage.getLocalAdapterForOrg).toHaveBeenCalledWith('org-1', true);
    expect(repository.updateIntegrationPicture).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      uploadedPicture,
    );
  });
});
