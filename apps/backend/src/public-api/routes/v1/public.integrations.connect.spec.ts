import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@sentry/nestjs', () => ({ metrics: { count: vi.fn() } }));
// Keep file-type detection inert in controller unit tests.
vi.mock('file-type', () => ({ fromBuffer: vi.fn() }));

const { redisStore, setMock } = vi.hoisted(() => ({
  redisStore: new Map<string, string>(),
  setMock: vi.fn(async (key: string, value: string) => {
    redisStore.set(key, value);
  }),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: setMock,
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
    }),
  },
}));

import { PublicIntegrationsController } from './public.integrations.controller';

describe('PublicIntegrationsController.getIntegrationUrl — optional refresh', () => {
  const org = { id: 'org-1' } as any;
  const generated = {
    codeVerifier: 'verifier-1',
    state: 'state-1',
    url: 'https://provider.example.com/oauth',
  };

  const make = (overrides: Record<string, any> = {}) => {
    const integrationManager = {
      getAllowedSocialsIntegrations: () => ['provider-x'],
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
        generateAuthUrl: vi.fn().mockResolvedValue(generated),
        ...overrides,
      }),
      requireClientInformation: vi.fn().mockResolvedValue({}),
    };
    const ctrl = new (PublicIntegrationsController as any)(
      {}, // integrationService
      {}, // postsService
      {}, // fileService
      {}, // notificationService
      integrationManager,
      {}, // refreshIntegrationService
      {}, // storageService
      {}, // aiDefaults
      {} // aiMediaService
    );
    return { ctrl, integrationManager };
  };

  beforeEach(() => {
    redisStore.clear();
    setMock.mockClear();
  });

  it('starts a fresh connection when refresh is omitted and creates no reconnect state', async () => {
    const { ctrl } = make();

    await expect(
      ctrl.getIntegrationUrl('provider-x@v1', undefined, org, undefined)
    ).resolves.toEqual({ url: generated.url });

    expect(setMock).toHaveBeenCalledWith(
      'organization:state-1',
      'org-1',
      'EX',
      3600
    );
    expect(setMock).toHaveBeenCalledWith('login:state-1', 'verifier-1', 'EX', 3600);
    expect(
      [...redisStore.keys()].filter((key) => key.startsWith('refresh:'))
    ).toEqual([]);
  });

  it('stores a supplied refresh value as the deliberate reconnect target', async () => {
    const { ctrl } = make();

    await ctrl.getIntegrationUrl('provider-x@v1', 'channel-9', org, undefined);

    expect(setMock).toHaveBeenCalledWith('refresh:state-1', 'channel-9', 'EX', 3600);
  });

  it('declares refresh as an optional query parameter for generated clients', () => {
    const parameters =
      Reflect.getMetadata(
        'swagger/apiParameters',
        PublicIntegrationsController.prototype.getIntegrationUrl
      ) ?? [];
    const refresh = parameters.find((param: any) => param.name === 'refresh');

    expect(refresh).toBeDefined();
    expect(refresh.required).toBe(false);
  });
});
