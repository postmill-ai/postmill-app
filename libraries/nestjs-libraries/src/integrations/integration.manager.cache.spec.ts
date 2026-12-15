import { describe, it, expect, vi, beforeEach } from 'vitest';

const redis = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
  };
});
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redis,
}));

import { IntegrationManager } from './integration.manager';

describe('IntegrationManager — getIntegrationListResponse cache', () => {
  let manager: IntegrationManager;

  const makeProvider = (identifier: string, overrides: Record<string, any> = {}) => ({
    identifier,
    name: 'X',
    editor: 'normal',
    stripLinks: undefined,
    customFields: undefined,
    changeProfilePicture: undefined,
    changeNickname: undefined,
    ...overrides,
  });

  const fakeKernel = {
    listManifests: vi.fn().mockReturnValue([]),
  } as any;

  const fakeResolutionService = () =>
    ({
      resolveProvider: vi.fn().mockReturnValue({
        capability: {
          rawProvider: makeProvider('x', { name: 'X\n(Twitter)' }),
        },
        module: { manifest: { status: 'active' } },
      }),
    } as any);

  beforeEach(() => {
    redis.store.clear();
    vi.clearAllMocks();

    manager = new IntegrationManager(
      {} as any,
      fakeKernel,
      fakeResolutionService(),
      {
        getIntegrationsList: vi.fn().mockResolvedValue([
          {
            id: 'int-1',
            name: 'X Account',
            internalId: 'x-1',
            providerIdentifier: 'x',
            disabled: false,
            picture: null,
            profile: 'profile',
            type: 'social',
            postingTimes: '[]',
            inBetweenSteps: false,
            refreshNeeded: false,
            providerConfigId: 'config-1',
            additionalSettings: null,
          },
        ]),
      } as any,
      {} as any
    );
  });

  it('computes on first call and caches the result for 60s', async () => {
    const res = await manager.getIntegrationListResponse('org-1');

    expect(res).toEqual({
      integrations: [
        expect.objectContaining({ id: 'int-1', providerName: 'X' }),
      ],
    });
    expect(redis.set).toHaveBeenCalledWith(
      'integrations:list:org-1',
      expect.any(String),
      'EX',
      60
    );
  });

  it('exposes the channel credential config so reconnects keep the named app', async () => {
    const res = await manager.getIntegrationListResponse('org-1');

    expect(res.integrations[0]).toMatchObject({ providerConfigId: 'config-1' });
  });

  it('uses one providerName for Instagram Business and Standalone without replacing account names', async () => {
    const rows = await (manager as any)._integrationRepository.getIntegrationsList(
      'org-1'
    );
    (manager as any)._integrationRepository.getIntegrationsList.mockResolvedValue([
      {
        ...rows[0],
        id: 'business-1',
        name: 'Business account',
        providerIdentifier: 'instagram',
      },
      {
        ...rows[0],
        id: 'standalone-1',
        name: 'Standalone account',
        providerIdentifier: 'instagram-standalone',
      },
    ]);
    (manager as any)._providerResolutionService.resolveProvider.mockImplementation(
      (_domain: string, identifier: string) => ({
        capability: {
          rawProvider: makeProvider(identifier, {
            name:
              identifier === 'instagram'
                ? 'Instagram\n(Facebook Business)'
                : 'Instagram\n(Standalone)',
          }),
        },
        module: { manifest: { status: 'active' } },
      })
    );

    const res = await manager.getIntegrationListResponse('org-1');

    expect(
      res.integrations.map(({ id, name, providerName }) => ({
        id,
        name,
        providerName,
      }))
    ).toEqual([
      {
        id: 'business-1',
        name: 'Business account',
        providerName: 'Instagram',
      },
      {
        id: 'standalone-1',
        name: 'Standalone account',
        providerName: 'Instagram',
      },
    ]);
  });

  it('sorts reversed repository rows by id before caching the payload', async () => {
    const repository = (manager as any)._integrationRepository;
    const [first] = await repository.getIntegrationsList('org-1');
    repository.getIntegrationsList.mockResolvedValue([
      { ...first, id: 'int-2', internalId: 'x-2' },
      first,
    ]);

    const res = await manager.getIntegrationListResponse('org-1');

    expect(res.integrations.map((integration) => integration.id)).toEqual([
      'int-1',
      'int-2',
    ]);
    const cached = JSON.parse(redis.store.get('integrations:list:org-1')!);
    expect(cached.integrations.map((integration: any) => integration.id)).toEqual([
      'int-1',
      'int-2',
    ]);
  });

  it('serves a cached result without recomputing', async () => {
    redis.store.set('integrations:list:org-1', JSON.stringify({ integrations: [] }));

    const res = await manager.getIntegrationListResponse('org-1');

    expect(res).toEqual({ integrations: [] });
    expect(redis.get).toHaveBeenCalledWith('integrations:list:org-1');
  });

  it('invalidates the cached key', async () => {
    await manager.getIntegrationListResponse('org-1');
    expect(redis.store.has('integrations:list:org-1')).toBe(true);

    await manager.invalidateIntegrationListCache('org-1');

    expect(redis.del).toHaveBeenCalledWith('integrations:list:org-1');
    expect(redis.store.has('integrations:list:org-1')).toBe(false);
  });
});
