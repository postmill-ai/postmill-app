import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

const {
  redisStore,
  getAllowedSocialsIntegrations,
  getSocialIntegration,
  getSocialIntegrationUnchecked,
  requireClientInformation,
  createOrUpdateIntegration,
  refreshNeeded,
  checkPreviousConnections,
  getIntegrationById,
  saveProviderPage,
  getOrgById,
  startRefreshWorkflow,
  tagItem,
  invalidateIntegrationListCache,
  getProviderVersion,
  consumeChannelCredentials,
} = vi.hoisted(() => ({
  redisStore: new Map<string, string>(),
  getAllowedSocialsIntegrations: vi.fn(),
  getSocialIntegration: vi.fn(),
  getSocialIntegrationUnchecked: vi.fn(),
  requireClientInformation: vi.fn(),
  createOrUpdateIntegration: vi.fn(),
  refreshNeeded: vi.fn(),
  checkPreviousConnections: vi.fn(),
  getIntegrationById: vi.fn(),
  saveProviderPage: vi.fn(),
  getOrgById: vi.fn(),
  startRefreshWorkflow: vi.fn(),
  tagItem: vi.fn(),
  invalidateIntegrationListCache: vi.fn(),
  getProviderVersion: vi.fn(),
  consumeChannelCredentials: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
    }),
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
    }),
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {
    getAllowedSocialsIntegrations = getAllowedSocialsIntegrations;
    getSocialIntegration = getSocialIntegration;
    getSocialIntegrationUnchecked = getSocialIntegrationUnchecked;
    requireClientInformation = requireClientInformation;
    invalidateIntegrationListCache = invalidateIntegrationListCache;
    consumeChannelCredentials = consumeChannelCredentials;
    getSocialProviderName = () => 'Test Provider';
  },
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({
    IntegrationService: class {
      createOrUpdateIntegration = createOrUpdateIntegration;
      refreshNeeded = refreshNeeded;
      checkPreviousConnections = checkPreviousConnections;
      getIntegrationById = getIntegrationById;
      saveProviderPage = saveProviderPage;
      getProviderVersion = getProviderVersion;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service',
  () => ({
    RefreshIntegrationService: class {
      startRefreshWorkflow = startRefreshWorkflow;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class {
      getOrgById = getOrgById;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.service',
  () => ({
    CampaignTagService: class {
      tagItem = tagItem;
    },
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/integration.missing.scopes',
  () => ({ NotEnoughScopesFilter: class { catch() {} } })
);

vi.mock('@postmill-ai/nestjs-libraries/integrations/social.abstract', () => ({
  SocialAbstract: class {},
  NotEnoughScopes: class {
    constructor(
      public message = 'Not enough scopes, when choosing a provider, please add all the scopes',
      public expected = true
    ) {}
  },
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface',
  () => ({})
);

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: class {
    static fixedEncryption = vi.fn((value: string) => `enc:${value}`);
    static fixedDecryption = (value: string) => value.replace(/^enc:/, '');
    static signJWT = vi.fn(() => 'signed-jwt');
    static verifyJWT = vi.fn(() => ({}));
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(async () => ({})),
}));

vi.mock('@postmill-ai/nestjs-libraries/security/return-url.validator', () => ({
  isAllowedReturnUrl: () => true,
}));

import { NoAuthIntegrationsController } from './no.auth.integrations.controller';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { CampaignTagService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

const authDetails = {
  accessToken: 'access-token',
  expiresIn: 3600,
  refreshToken: 'refresh-token',
  id: 'prov-123',
  name: 'Test Channel',
  picture: 'https://pic.example/x.png',
  username: 'testuser',
  additionalSettings: [],
};

const makeProvider = (overrides: Record<string, any> = {}) => ({
  customFields: false,
  isBetweenSteps: false,
  externalUrl: undefined,
  oneTimeToken: false,
  isChromeExtension: false,
  authenticate: vi.fn(async () => ({ ...authDetails })),
  ...overrides,
});

const body = (state: string, extra: Record<string, any> = {}) =>
  ({ state, code: 'code', timezone: '0', ...extra }) as any;

describe('NoAuthIntegrationsController — OAuth state replay (F11)', () => {
  let controller: NoAuthIntegrationsController;

  beforeEach(() => {
    redisStore.clear();
    vi.clearAllMocks();

    getAllowedSocialsIntegrations.mockReturnValue(['testprovider']);
    requireClientInformation.mockResolvedValue({});
    getOrgById.mockResolvedValue({ id: 'org-1', isTrailing: false });
    createOrUpdateIntegration.mockResolvedValue({
      id: 'int-1',
      token: 't',
      refreshToken: 'r',
      customInstanceDetails: 'c',
    });
    checkPreviousConnections.mockResolvedValue(false);
    getIntegrationById.mockResolvedValue(null);
    startRefreshWorkflow.mockResolvedValue(undefined);
    getProviderVersion.mockResolvedValue(undefined);
    consumeChannelCredentials.mockResolvedValue(undefined);

    controller = new NoAuthIntegrationsController(
      new (IntegrationManager as any)(),
      new (IntegrationService as any)(),
      new (RefreshIntegrationService as any)(),
      new (OrganizationService as any)(),
      new (CampaignTagService as any)()
    );
  });

  it('rejects a disallowed provider as a 400', async () => {
    await expect(
      controller.connectSocialMedia('otherprovider', body('state'))
    ).rejects.toMatchObject({ status: 400 });
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });

  it.each([{}, { state: 'unknown' }])(
    'rejects an invalid provider-page state as a 400: %j',
    async (pageBody) => {
      await expect(
        controller.saveProviderPage('int-1', pageBody as any)
      ).rejects.toMatchObject({ status: 400 });
      expect(saveProviderPage).not.toHaveBeenCalled();
    }
  );

  it("passes the provider's platform-level id (rootId) through as arg 19 so it lands in rootInternalId", async () => {
    const provider = makeProvider({
      customFields: true,
      authenticate: vi.fn(async () => ({ ...authDetails, id: 'ig-pro-1', rootId: 'app-scoped-9' })),
    });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-root', 'org-1');

    await controller.connectSocialMedia('testprovider', body('state-root'));

    const args = createOrUpdateIntegration.mock.calls[0];
    expect(args[6]).toBe('ig-pro-1'); // internalId stays the API-facing id
    expect(args[18]).toBe('app-scoped-9');
  });

  it('leaves rootInternalId to default when the provider reports no rootId', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-noroot', 'org-1');
    await controller.connectSocialMedia('testprovider', body('state-noroot'));
    expect(createOrUpdateIntegration.mock.calls[0][18]).toBeUndefined();
  });

  it('customFields provider: consumes organization:${state} — a second POST with the same state is rejected', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    // customFields providers have no `login:` key — `organization:` is the only
    // capability key, so this is the path that stayed replayable pre-F11.
    redisStore.set('organization:state-cf', 'org-1');

    const first = await controller.connectSocialMedia(
      'testprovider',
      body('state-cf')
    );
    expect(first.id).toBe('int-1');
    expect(ioRedis.del).toHaveBeenCalledWith('organization:state-cf');

    await expect(
      controller.connectSocialMedia('testprovider', body('state-cf'))
    ).rejects.toThrow('Invalid or expired state');
    expect(provider.authenticate).toHaveBeenCalledTimes(1);
  });

  it('customFields provider: authenticates with the server-side credential blob, not the callback code', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-cf-stored', 'org-1');
    consumeChannelCredentials.mockResolvedValue(
      Buffer.from(JSON.stringify({ apiKey: 'key+密码' }), 'utf8').toString('base64')
    );

    await controller.connectSocialMedia(
      'testprovider',
      // The callback carries only the opaque state as `code` — never the secret.
      body('state-cf-stored', { code: 'state-cf-stored' })
    );

    expect(consumeChannelCredentials).toHaveBeenCalledWith(
      'state-cf-stored',
      'testprovider'
    );
    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        code: Buffer.from(JSON.stringify({ apiKey: 'key+密码' }), 'utf8').toString('base64'),
      }),
      expect.anything()
    );
    expect(createOrUpdateIntegration.mock.calls[0][15]).toBe(
      'enc:{"apiKey":"key+密码"}'
    );
  });

  it('extension provider: authenticates with the server-side cookie blob and consumes login state', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-ext-stored', 'org-1');
    redisStore.set('login:state-ext-stored', 'verifier');
    const cookies = Buffer.from(
      JSON.stringify({ client_id: 'client-1', auth_token: 'token' }),
      'utf8'
    ).toString('base64');
    consumeChannelCredentials.mockResolvedValue(cookies);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-ext-stored', { code: 'state-ext-stored' })
    );

    expect(consumeChannelCredentials).toHaveBeenCalledWith(
      'state-ext-stored',
      'testprovider'
    );
    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ code: cookies }),
      expect.anything()
    );
    expect(redisStore.has('login:state-ext-stored')).toBe(false);
  });

  it('customFields provider: falls back to the legacy body payload when no server-side blob exists', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-cf-legacy', 'org-1');
    consumeChannelCredentials.mockResolvedValue(undefined);
    const legacyCode = Buffer.from(
      JSON.stringify({ apiKey: 'legacy-key' }),
      'utf8'
    ).toString('base64');

    await controller.connectSocialMedia(
      'testprovider',
      body('state-cf-legacy', { code: legacyCode })
    );

    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ code: legacyCode }),
      expect.anything()
    );
  });

  it('web3 provider: authenticates with the staged connect code, not the callback code', async () => {
    const provider = makeProvider({ usesStagedConnectCode: true, isWeb3: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-web3-stored', 'org-1');
    redisStore.set('login:state-web3-stored', 'verifier');
    const payload = Buffer.from(
      JSON.stringify({ fid: 9, signer_uuid: 'signer+uuid=密码' }),
      'utf8'
    ).toString('base64');
    consumeChannelCredentials.mockResolvedValue(payload);

    await controller.connectSocialMedia(
      'testprovider',
      // The callback carries only the opaque state as `code`.
      body('state-web3-stored', { code: 'state-web3-stored' })
    );

    expect(consumeChannelCredentials).toHaveBeenCalledWith(
      'state-web3-stored',
      'testprovider'
    );
    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ code: payload }),
      expect.anything()
    );
    expect(redisStore.has('login:state-web3-stored')).toBe(false);
  });

  it('web3 provider: falls back to the legacy callback code when nothing was staged', async () => {
    const provider = makeProvider({ usesStagedConnectCode: true, isWeb3: true });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('organization:state-web3-legacy', 'org-1');
    redisStore.set('login:state-web3-legacy', 'verifier');
    consumeChannelCredentials.mockResolvedValue(undefined);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-web3-legacy', { code: 'chat-id-123' })
    );

    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'chat-id-123' }),
      expect.anything()
    );
  });

  it('standard OAuth provider: consumes both login: and organization: keys', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('login:state-1', 'verifier');
    redisStore.set('organization:state-1', 'org-1');

    await controller.connectSocialMedia('testprovider', body('state-1'));

    expect(ioRedis.del).toHaveBeenCalledWith('login:state-1');
    expect(ioRedis.del).toHaveBeenCalledWith('organization:state-1');
    expect(redisStore.has('login:state-1')).toBe(false);
    expect(redisStore.has('organization:state-1')).toBe(false);

    // A fresh connect must invalidate the composer's channel-list cache,
    // otherwise the new channel is invisible for up to 60s.
    expect(invalidateIntegrationListCache).toHaveBeenCalledWith('org-1');

    await expect(
      controller.connectSocialMedia('testprovider', body('state-1'))
    ).rejects.toThrow('Invalid or expired state');
    expect(provider.authenticate).toHaveBeenCalledTimes(1);
  });

  it('resolves the provider WITH the org from organization:${state} (per-org enabled gate)', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('login:state-org', 'verifier');
    redisStore.set('organization:state-org', 'org-77');

    await controller.connectSocialMedia('testprovider', body('state-org'));

    // Org-less resolution 404'd every provider that is enabled only by an org
    // credential set — BYO OAuth apps and 'direct' channels (Bluesky & co.).
    expect(getSocialIntegration).toHaveBeenCalledWith(
      'testprovider',
      'org-77'
    );
  });

  it('unknown state: rejects before resolving the provider', async () => {
    await expect(
      controller.connectSocialMedia('testprovider', body('state-missing'))
    ).rejects.toThrow('Invalid or expired state');
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });

  it('two-step provider: keeps organization:${state} for the page-selection save but still blocks connect replay', async () => {
    const provider = makeProvider({
      isBetweenSteps: true,
      pages: vi.fn(async () => [{ id: 'p1' }]),
    });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('login:state-2', 'verifier');
    redisStore.set('organization:state-2', 'org-1');

    const first = await controller.connectSocialMedia(
      'testprovider',
      body('state-2')
    );
    expect(first.pages).toEqual([{ id: 'p1' }]);

    // `organization:` must survive — saveProviderPage re-reads it with the same
    // state — while the consumed `login:` key already blocks a connect replay.
    expect(ioRedis.del).not.toHaveBeenCalledWith('organization:state-2');
    await expect(
      controller.connectSocialMedia('testprovider', body('state-2'))
    ).rejects.toThrow('Invalid or expired state');

    const pageBody = { state: 'state-2', page: 'p1' } as any;
    await controller.saveProviderPage('int-1', pageBody);
    expect(saveProviderPage).toHaveBeenCalledWith('org-1', 'int-1', pageBody);
  });

  it('refresh flow: consumes organization:${state} even for two-step providers', async () => {
    const provider = makeProvider({
      isBetweenSteps: true,
      reConnect: vi.fn(async () => ({ ...authDetails })),
    });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('login:state-3', 'verifier');
    redisStore.set('organization:state-3', 'org-3');
    redisStore.set('refresh:state-3', authDetails.id);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-3', { refresh: authDetails.id })
    );

    expect(provider.reConnect).toHaveBeenCalledWith(
      authDetails.id,
      authDetails.id,
      authDetails.accessToken
    );
    expect(ioRedis.del).toHaveBeenCalledWith('organization:state-3');

    await expect(
      controller.connectSocialMedia(
        'testprovider',
        body('state-3', { refresh: authDetails.id })
      )
    ).rejects.toThrow('Invalid or expired state');
  });

  it('customFields refresh: resolves a row ID to the matching provider account ID', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    getIntegrationById.mockResolvedValue({ internalId: authDetails.id });
    redisStore.set('organization:state-row', 'org-1');
    redisStore.set('refresh:state-row', 'row-cuid-1');

    await controller.connectSocialMedia(
      'testprovider',
      body('state-row', { refresh: 'row-cuid-1' })
    );

    expect(getIntegrationById).toHaveBeenCalledWith('org-1', 'row-cuid-1');
    expect(createOrUpdateIntegration.mock.calls[0][6]).toBe(authDetails.id);
    expect(redisStore.has('refresh:state-row')).toBe(false);
  });

  it('customFields refresh: rejects a provider account that does not match the row', async () => {
    const provider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(provider);
    getIntegrationById.mockResolvedValue({ internalId: 'other-account' });
    redisStore.set('organization:state-mismatch', 'org-1');
    redisStore.set('refresh:state-mismatch', 'row-cuid-1');

    await expect(
      controller.connectSocialMedia(
        'testprovider',
        body('state-mismatch', { refresh: 'row-cuid-1' })
      )
    ).rejects.toThrow('Please refresh the channel that needs to be refreshed');

    expect(getIntegrationById).toHaveBeenCalledWith('org-1', 'row-cuid-1');
    expect(createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  // KAN-473: the Home widget, Analytics channel health and post recovery
  // reconnect entry points all send the channel row id as `refresh`.
  it('OAuth refresh: resolves a row ID to the channel internalId and reconnects that row once', async () => {
    const provider = makeProvider({
      reConnect: vi.fn(async () => ({ ...authDetails })),
    });
    getSocialIntegration.mockResolvedValue(provider);
    getIntegrationById.mockResolvedValue({ internalId: authDetails.id });
    redisStore.set('login:state-oauth-row', 'verifier');
    redisStore.set('organization:state-oauth-row', 'org-1');
    redisStore.set('refresh:state-oauth-row', 'row-cuid-1');

    await controller.connectSocialMedia(
      'testprovider',
      body('state-oauth-row', { refresh: 'row-cuid-1' })
    );

    expect(getIntegrationById).toHaveBeenCalledWith('org-1', 'row-cuid-1');
    expect(provider.reConnect).toHaveBeenCalledWith(
      authDetails.id,
      authDetails.id,
      authDetails.accessToken
    );
    expect(createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(createOrUpdateIntegration.mock.calls[0][6]).toBe(authDetails.id);
  });

  it('OAuth refresh: rejects a row ID when the provider account does not match', async () => {
    const provider = makeProvider({
      reConnect: vi.fn(async () => ({ ...authDetails })),
    });
    getSocialIntegration.mockResolvedValue(provider);
    getIntegrationById.mockResolvedValue({ internalId: 'other-account' });
    redisStore.set('login:state-oauth-mismatch', 'verifier');
    redisStore.set('organization:state-oauth-mismatch', 'org-1');
    redisStore.set('refresh:state-oauth-mismatch', 'row-cuid-1');

    await expect(
      controller.connectSocialMedia(
        'testprovider',
        body('state-oauth-mismatch', { refresh: 'row-cuid-1' })
      )
    ).rejects.toThrow('Please refresh the channel that needs to be refreshed');

    expect(createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('platform-ID refresh: falls through unchanged when no row matches', async () => {
    const provider = makeProvider({
      reConnect: vi.fn(async () => ({ ...authDetails })),
    });
    getSocialIntegration.mockResolvedValue(provider);
    getIntegrationById.mockResolvedValue(null);
    redisStore.set('login:state-platform-id', 'verifier');
    redisStore.set('organization:state-platform-id', 'org-1');
    redisStore.set('refresh:state-platform-id', authDetails.id);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-platform-id', { refresh: authDetails.id })
    );

    expect(getIntegrationById).toHaveBeenCalledWith('org-1', authDetails.id);
    expect(provider.reConnect).toHaveBeenCalledWith(
      authDetails.id,
      authDetails.id,
      authDetails.accessToken
    );
    expect(createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(createOrUpdateIntegration.mock.calls[0][6]).toBe(authDetails.id);
  });

  it('refresh of a v2-pinned channel through the platform env app keeps v2', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    // The platform env OAuth app carries no version — requireClientInformation
    // reports the v1 default, which must not overwrite the stored pin.
    requireClientInformation.mockResolvedValue({
      client_id: 'env-id',
      client_secret: 'env-secret',
    });
    redisStore.set('login:state-pin', 'verifier');
    redisStore.set('organization:state-pin', 'org-1');
    getProviderVersion.mockResolvedValue('v2');
    redisStore.set('refresh:state-pin', authDetails.id);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-pin', { refresh: 'int-row-1' })
    );

    expect(getProviderVersion).toHaveBeenCalledWith('org-1', authDetails.id);
    // Arg 18 is providerVersion — a reconnect must forward the stored pin, not
    // the env app's implied v1 default.
    expect(createOrUpdateIntegration.mock.calls[0][17]).toBe('v2');
  });

  it('new channel still takes the version supplied by its named credential config', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    requireClientInformation.mockResolvedValue({
      client_id: 'org-id',
      client_secret: 'org-secret',
      version: 'v2',
    });
    redisStore.set('login:state-new', 'verifier');
    redisStore.set('organization:state-new', 'org-1');
    redisStore.set('config:state-new', 'config-1');

    await controller.connectSocialMedia('testprovider', body('state-new'));

    expect(getProviderVersion).toHaveBeenCalledWith('org-1', authDetails.id);
    expect(createOrUpdateIntegration.mock.calls[0][17]).toBe('v2');
  });

  it('re-adding an existing v2-pinned channel without refresh keeps v2', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    requireClientInformation.mockResolvedValue({
      client_id: 'env-id',
      client_secret: 'env-secret',
    });
    redisStore.set('login:state-readd', 'verifier');
    redisStore.set('organization:state-readd', 'org-1');
    getProviderVersion.mockResolvedValue('v2');

    await controller.connectSocialMedia('testprovider', body('state-readd'));

    expect(getProviderVersion).toHaveBeenCalledWith('org-1', authDetails.id);
    expect(createOrUpdateIntegration.mock.calls[0][17]).toBe('v2');
  });

  it('externalUrl provider: merges the stashed dynamic credentials into authenticate and persists them encrypted', async () => {
    const provider = makeProvider({
      externalUrl: async () => ({ client_id: 'dyn-id', client_secret: 'dyn-secret' }),
    });
    getSocialIntegration.mockResolvedValue(provider);
    requireClientInformation.mockResolvedValue({
      client_id: 'static-id',
      client_secret: 'static-secret',
    });
    redisStore.set('login:state-ext', 'verifier');
    redisStore.set('organization:state-ext', 'org-1');
    const externalDetails = JSON.stringify({
      client_id: 'dyn-id',
      client_secret: 'dyn-secret',
      instanceUrl: 'https://mastodon.example',
    });
    redisStore.set('external:state-ext', externalDetails);

    await controller.connectSocialMedia('testprovider', body('state-ext'));

    // The per-instance app credentials (and instanceUrl) must reach the token
    // exchange, winning over the static org/env app.
    expect(provider.authenticate).toHaveBeenCalledWith(
      { code: 'code', codeVerifier: 'verifier', refresh: undefined },
      {
        client_id: 'dyn-id',
        client_secret: 'dyn-secret',
        instanceUrl: 'https://mastodon.example',
      }
    );
    // The one-time Redis stash is consumed and persisted encrypted as
    // customInstanceDetails (arg 16 of createOrUpdateIntegration).
    expect(redisStore.has('external:state-ext')).toBe(false);
    expect(createOrUpdateIntegration.mock.calls[0][15]).toBe(
      `enc:${externalDetails}`
    );
  });

  it('externalUrl provider: works when the deployment has no static credentials at all', async () => {
    const provider = makeProvider({
      externalUrl: async () => ({ client_id: 'dyn-id', client_secret: 'dyn-secret' }),
    });
    getSocialIntegration.mockResolvedValue(provider);
    requireClientInformation.mockRejectedValue(new Error('not configured'));
    redisStore.set('login:state-ext2', 'verifier');
    redisStore.set('organization:state-ext2', 'org-1');
    redisStore.set(
      'external:state-ext2',
      JSON.stringify({
        client_id: 'dyn-id',
        client_secret: 'dyn-secret',
        instanceUrl: 'https://mastodon.example',
      })
    );

    const result = await controller.connectSocialMedia(
      'testprovider',
      body('state-ext2')
    );

    expect(result.id).toBe('int-1');
    expect(provider.authenticate).toHaveBeenCalledWith(
      expect.anything(),
      {
        client_id: 'dyn-id',
        client_secret: 'dyn-secret',
        instanceUrl: 'https://mastodon.example',
      }
    );
  });

  it('unknown/expired state: rejects with 400 "Invalid or expired state" (not a bare 500)', async () => {
    const provider = makeProvider();
    getSocialIntegration.mockResolvedValue(provider);
    // nothing in redis for this state

    const err = await controller
      .connectSocialMedia('testprovider', body('state-gone'))
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('Invalid or expired state');

    // customFields provider with no organization: key — same contract
    const cfProvider = makeProvider({ customFields: true });
    getSocialIntegration.mockResolvedValue(cfProvider);
    const err2 = await controller
      .connectSocialMedia('testprovider', body('state-gone'))
      .catch((e) => e);
    expect(err2).toBeInstanceOf(BadRequestException);
    expect(err2.message).toBe('Invalid or expired state');
  });

  it.each(['instagram-standalone', 'instagram'])('returns a sanitized %s OAuth error and logs non-secret operator context', async (integration) => {
    const warn = vi
      .spyOn((controller as any)._logger, 'warn')
      .mockImplementation(() => {});
    const provider = makeProvider({
      authenticate: vi.fn().mockRejectedValue({
        message: 'Unknown Error',
        json: JSON.stringify({
          error: { message: 'Invalid client credential; access_token=secret' },
        }),
      }),
      handleErrors: vi.fn(),
    });
    getSocialIntegration.mockResolvedValue(provider);
    getAllowedSocialsIntegrations.mockReturnValue(['testprovider', 'instagram-standalone', 'instagram']);
    redisStore.set('login:state-ig-error', 'verifier');
    redisStore.set('organization:state-ig-error', 'org-1');
    redisStore.set('config:state-ig-error', 'config-1');

    const err = await controller
      .connectSocialMedia(integration, body('state-ig-error'))
      .catch((error) => error);

    expect(provider.handleErrors).not.toHaveBeenCalled();
    expect(err.message).toBe('Invalid client credential; access_token=[redacted]');
    expect(err.message).not.toBe('Authentication failed');
    expect(err.expected).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      `social-connect authentication failed: provider=${integration} organization=org-1 providerConfig=config-1 expected=true detail=Invalid client credential; access_token=[redacted]`
    );
    expect(warn.mock.calls[0][0]).not.toContain('secret');
    expect(warn.mock.calls[0][0]).not.toContain('state-ig-error');
  });

  it('redacts OAuth credentials from the log when authenticate fails with a transport error', async () => {
    const warn = vi
      .spyOn((controller as any)._logger, 'warn')
      .mockImplementation(() => {});
    const provider = makeProvider({
      authenticate: vi.fn().mockRejectedValue(
        new Error(
          'Outbound request to https://graph.facebook.com/v20.0/oauth/access_token?client_id=app&client_secret=topsecret&code=authcode&fb_exchange_token=exchange-token timed out after 30000ms'
        )
      ),
      handleErrors: vi.fn(),
    });
    getSocialIntegration.mockResolvedValue(provider);
    getAllowedSocialsIntegrations.mockReturnValue(['testprovider']);
    redisStore.set('login:state-transport-error', 'verifier');
    redisStore.set('organization:state-transport-error', 'org-1');

    const err = await controller
      .connectSocialMedia('testprovider', body('state-transport-error'))
      .catch((error) => error);

    expect(err.message).toBe('Authentication failed');
    expect(err.expected).toBe(false);
    const logged = warn.mock.calls[0][0];
    expect(logged).not.toContain('topsecret');
    expect(logged).not.toContain('authcode');
    expect(logged).not.toContain('exchange-token');
    expect(logged).toContain('client_secret=[REDACTED]');
  });

  it('keeps an opaque provider exception unexpected so the frontend still reports it', async () => {
    const provider = makeProvider({
      authenticate: vi.fn().mockRejectedValue(new TypeError('provider bug')),
    });
    getSocialIntegration.mockResolvedValue(provider);
    redisStore.set('login:state-opaque-error', 'verifier');
    redisStore.set('organization:state-opaque-error', 'org-1');

    const err = await controller
      .connectSocialMedia('testprovider', body('state-opaque-error'))
      .catch((error) => error);

    expect(err.message).toBe('Authentication failed');
    expect(err.expected).toBe(false);
  });

  it('extension refresh encrypts the raw Skool cookie JSON instead of signing it', async () => {
    const cookies = JSON.stringify({ client_id: 'client-1', auth_token: 'cookie-secret' });
    const integration = {
      id: 'int-1',
      organizationId: 'org-1',
      internalId: 'prov-123',
      providerIdentifier: 'skool',
      name: 'Skool',
    };
    vi.mocked(AuthService.verifyJWT).mockReturnValue({
      integrationId: 'int-1',
      organizationId: 'org-1',
      internalId: 'prov-123',
      provider: 'skool',
    } as any);
    getIntegrationById.mockResolvedValue(integration);
    const provider = makeProvider({ isChromeExtension: true });
    getSocialIntegration.mockResolvedValue(provider);
    getSocialIntegrationUnchecked.mockReturnValue(provider);

    const result = await controller.extensionRefreshCookies({
      jwt: 'extension-jwt',
      cookies: Buffer.from(cookies).toString('base64'),
    } as any);

    expect(result).toEqual({ success: true });
    expect(AuthService.fixedEncryption).toHaveBeenCalledWith(cookies);
    expect(AuthService.signJWT).not.toHaveBeenCalled();
    expect(createOrUpdateIntegration.mock.calls[0][15]).toBe(`enc:${cookies}`);
  });
});

describe('NoAuthIntegrationsController — extension cookie refresh', () => {
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    internalId: 'prov-123',
    providerIdentifier: 'skool',
    providerVersion: 'v2',
    name: 'Skool Community',
  };
  const refreshBody = {
    jwt: 'extension-jwt',
    cookies: Buffer.from(JSON.stringify({ cookie: 'value' })).toString('base64'),
  } as any;

  const build = (provider: ReturnType<typeof makeProvider>) => {
    getSocialIntegration.mockResolvedValue(provider);
    getSocialIntegrationUnchecked.mockReturnValue(provider);
    requireClientInformation.mockResolvedValue({});
    getIntegrationById.mockResolvedValue(integration);
    return new NoAuthIntegrationsController(
      new (IntegrationManager as any)(),
      new (IntegrationService as any)(),
      new (RefreshIntegrationService as any)(),
      new (OrganizationService as any)(),
      new (CampaignTagService as any)()
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    createOrUpdateIntegration.mockResolvedValue({ id: integration.id });
  });

  it('keeps a channel pinned to v2 on v2 when refreshing its cookies', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    const controller = build(provider);
    const verifyJWT = vi
      .spyOn(AuthService, 'verifyJWT')
      .mockReturnValue({
        integrationId: integration.id,
        organizationId: integration.organizationId,
        internalId: integration.internalId,
        provider: integration.providerIdentifier,
      } as any);

    try {
      await expect(
        controller.extensionRefreshCookies(refreshBody)
      ).resolves.toEqual({ success: true });

      // Arg 18 is providerVersion — the upsert must receive the stored pin,
      // not fall back to the 'v1' default on the update branch.
      expect(createOrUpdateIntegration.mock.calls[0][17]).toBe('v2');
      // Arg 20 identifies the target row so a concurrent delete/rename is a
      // no-op instead of a revival.
      expect(createOrUpdateIntegration.mock.calls[0][19]).toBe(integration.id);
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it('re-authorizes a refreshNeeded channel without the refresh-only id', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    const controller = build(provider);
    getIntegrationById.mockResolvedValue({
      ...integration,
      refreshNeeded: true,
    });
    const verifyJWT = vi
      .spyOn(AuthService, 'verifyJWT')
      .mockReturnValue({
        integrationId: integration.id,
        organizationId: integration.organizationId,
        internalId: integration.internalId,
        provider: integration.providerIdentifier,
      } as any);

    try {
      await expect(
        controller.extensionRefreshCookies(refreshBody)
      ).resolves.toEqual({ success: true });

      // Omit the refresh-only target id so the repository clears refreshNeeded
      // through the locked admission path instead of no-oping on a miss.
      expect(createOrUpdateIntegration.mock.calls[0][19]).toBeUndefined();
      const cookies = Buffer.from(refreshBody.cookies, 'base64').toString();
      expect(createOrUpdateIntegration.mock.calls[0][15]).toBe(`enc:${cookies}`);
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it('answers success false when the write matches no row', async () => {
    createOrUpdateIntegration.mockResolvedValue(null);
    const provider = makeProvider({ isChromeExtension: true });
    const controller = build(provider);
    const verifyJWT = vi
      .spyOn(AuthService, 'verifyJWT')
      .mockReturnValue({
        integrationId: integration.id,
        organizationId: integration.organizationId,
        internalId: integration.internalId,
        provider: integration.providerIdentifier,
      } as any);

    try {
      await expect(
        controller.extensionRefreshCookies(refreshBody)
      ).resolves.toEqual({ success: false });
    } finally {
      verifyJWT.mockRestore();
    }
  });
});

describe('NoAuthIntegrationsController channel egress', () => {
  const dispatcher = { id: 'vpn-dispatcher-1' };
  const integration = {
    id: 'int-1',
    organizationId: 'org-1',
    providerConfigId: 'cfg-1',
    providerIdentifier: 'testprovider',
    providerVersion: 'v1',
    internalId: authDetails.id,
    token: 'token-1',
    refreshToken: 'refresh-token',
    customInstanceDetails: 'custom-instance',
  };

  const build = (vpn: boolean, provider: ReturnType<typeof makeProvider>) => {
    redisStore.clear();
    vi.clearAllMocks();
    getAllowedSocialsIntegrations.mockReturnValue(['testprovider']);
    getSocialIntegration.mockResolvedValue(provider);
    getSocialIntegrationUnchecked.mockReturnValue(provider);
    requireClientInformation.mockResolvedValue({});
    getOrgById.mockResolvedValue({ id: 'org-1', isTrailing: false });
    createOrUpdateIntegration.mockResolvedValue(integration);
    getIntegrationById.mockResolvedValue(integration);
    checkPreviousConnections.mockResolvedValue(false);
    startRefreshWorkflow.mockResolvedValue(undefined);

    const getVpnSelectionForIntegration = vi.fn().mockResolvedValue(
      vpn
        ? {
            identifier: 'custom-proxy',
            regionId: 'region-1',
            vpnVersion: 'v1',
          }
        : null
    );
    const egress = new ChannelEgressService(
      { getVpnSelectionForIntegration } as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(dispatcher) } as any
    );
    const controller = new NoAuthIntegrationsController(
      new (IntegrationManager as any)(),
      new (IntegrationService as any)(),
      new (RefreshIntegrationService as any)(),
      new (OrganizationService as any)(),
      new (CampaignTagService as any)(),
      egress
    );

    return { controller, getVpnSelectionForIntegration };
  };

  it.each([true, false])('runs the OAuth token exchange with VPN=%s', async (vpn) => {
    const seen: unknown[] = [];
    const provider = makeProvider({
      authenticate: vi.fn(async () => {
        seen.push(getVpnDispatcher());
        return { ...authDetails };
      }),
    });
    const { controller, getVpnSelectionForIntegration } = build(vpn, provider);
    redisStore.set('login:state-connect', 'verifier');
    redisStore.set('organization:state-connect', 'org-1');
    redisStore.set('config:state-connect', 'cfg-1');

    await controller.connectSocialMedia('testprovider', body('state-connect'));

    expect(seen).toEqual([vpn ? dispatcher : undefined]);
    if (vpn) {
      expect(getVpnSelectionForIntegration).toHaveBeenCalledWith(
        'org-1',
        'cfg-1',
        'testprovider'
      );
    }
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it.each([true, false])('runs reconnect with VPN=%s', async (vpn) => {
    const authenticateSeen: unknown[] = [];
    const reconnectSeen: unknown[] = [];
    const provider = makeProvider({
      isBetweenSteps: true,
      authenticate: vi.fn(async () => {
        authenticateSeen.push(getVpnDispatcher());
        return { ...authDetails };
      }),
      reConnect: vi.fn(async () => {
        reconnectSeen.push(getVpnDispatcher());
        return { ...authDetails };
      }),
    });
    const { controller } = build(vpn, provider);
    redisStore.set('login:state-reconnect', 'verifier');
    redisStore.set('organization:state-reconnect', 'org-1');
    redisStore.set('config:state-reconnect', 'cfg-1');
    redisStore.set('refresh:state-reconnect', authDetails.id);

    await controller.connectSocialMedia(
      'testprovider',
      body('state-reconnect', { refresh: authDetails.id })
    );

    const expected = vpn ? dispatcher : undefined;
    expect(authenticateSeen).toEqual([expected]);
    expect(reconnectSeen).toEqual([expected]);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it.each([true, false])('lists pages after connect with VPN=%s', async (vpn) => {
    const pagesSeen: unknown[] = [];
    const provider = makeProvider({
      isBetweenSteps: true,
      pages: vi.fn(async () => {
        pagesSeen.push(getVpnDispatcher());
        return [{ id: 'page-1' }];
      }),
    });
    const { controller } = build(vpn, provider);
    redisStore.set('login:state-pages', 'verifier');
    redisStore.set('organization:state-pages', 'org-1');
    redisStore.set('config:state-pages', 'cfg-1');

    const result = await controller.connectSocialMedia(
      'testprovider',
      body('state-pages')
    );

    expect(result.pages).toEqual([{ id: 'page-1' }]);
    expect(pagesSeen).toEqual([vpn ? dispatcher : undefined]);
    expect(getVpnDispatcher()).toBeUndefined();
  });

  it.each([true, false])(
    'runs the extension cookie refresh with VPN=%s',
    async (vpn) => {
      const seen: unknown[] = [];
      const provider = makeProvider({
        isChromeExtension: true,
        authenticate: vi.fn(async () => {
          seen.push(getVpnDispatcher());
          return { ...authDetails };
        }),
      });
      const { controller, getVpnSelectionForIntegration } = build(
        vpn,
        provider
      );
      const verifyJWT = vi
        .spyOn(AuthService, 'verifyJWT')
        .mockReturnValue({
          integrationId: integration.id,
          organizationId: integration.organizationId,
          internalId: integration.internalId,
          provider: 'testprovider',
        });

      try {
        const result = await controller.extensionRefreshCookies({
          jwt: 'extension-jwt',
          cookies: Buffer.from(
            JSON.stringify({ cookie: 'value' })
          ).toString('base64'),
        } as any);

        expect(result).toEqual({ success: true });
        expect(seen).toEqual([vpn ? dispatcher : undefined]);
        if (vpn) {
          expect(getVpnSelectionForIntegration).toHaveBeenCalledWith(
            'org-1',
            'cfg-1',
            'testprovider'
          );
        }
        expect(getVpnDispatcher()).toBeUndefined();
      } finally {
        verifyJWT.mockRestore();
      }
    }
  );

  const extensionRefreshPayload = {
    integrationId: integration.id,
    organizationId: integration.organizationId,
    internalId: integration.internalId,
    provider: 'testprovider',
  };
  const extensionRefreshBody = {
    jwt: 'extension-jwt',
    cookies: Buffer.from(JSON.stringify({ cookie: 'value' })).toString('base64'),
  } as any;
  const acceptExtensionJwt = () =>
    vi.spyOn(AuthService, 'verifyJWT').mockReturnValue(extensionRefreshPayload);

  it('resolves the stored adapter without the new-connection enablement gate', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    const { controller } = build(false, provider);
    const verifyJWT = acceptExtensionJwt();

    try {
      await controller.extensionRefreshCookies(extensionRefreshBody);

      // Skool has no env app, so the gated lookup would 404 before
      // authenticate. Refresh an existing row through the unchecked path,
      // pinned to the version stored on the integration.
      expect(getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'testprovider',
        'v1'
      );
      expect(getSocialIntegration).not.toHaveBeenCalled();
      expect(provider.authenticate).toHaveBeenCalledTimes(1);
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it('still rejects a non-extension provider as a 400', async () => {
    const provider = makeProvider({ isChromeExtension: false });
    const { controller } = build(false, provider);
    const verifyJWT = acceptExtensionJwt();

    try {
      await expect(
        controller.extensionRefreshCookies(extensionRefreshBody)
      ).rejects.toMatchObject({ status: 400 });
      expect(provider.authenticate).not.toHaveBeenCalled();
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it('returns 404 when the stored adapter is unknown or retired', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    const { controller } = build(false, provider);
    getSocialIntegrationUnchecked.mockReturnValue(undefined);
    const verifyJWT = acceptExtensionJwt();

    try {
      await expect(
        controller.extensionRefreshCookies(extensionRefreshBody)
      ).rejects.toMatchObject({ status: 404 });
      expect(provider.authenticate).not.toHaveBeenCalled();
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it('returns 404 for a soft-deleted channel instead of restoring it', async () => {
    const provider = makeProvider({ isChromeExtension: true });
    const { controller } = build(false, provider);
    // getIntegrationById does not filter soft deletes, and the credential
    // upsert clears deletedAt, so a refresh must not reach the write path.
    getIntegrationById.mockResolvedValue({
      ...integration,
      deletedAt: new Date(),
    });
    const verifyJWT = acceptExtensionJwt();

    try {
      await expect(
        controller.extensionRefreshCookies(extensionRefreshBody)
      ).rejects.toMatchObject({ status: 404 });
      expect(provider.authenticate).not.toHaveBeenCalled();
      expect(createOrUpdateIntegration).not.toHaveBeenCalled();
    } finally {
      verifyJWT.mockRestore();
    }
  });

  it.each(['pages', 'companies'])(
    'redacts provider credentials from logged %s() failures after connect',
    async (fetchMethod) => {
      const provider = makeProvider({
        isBetweenSteps: true,
        [fetchMethod]: vi.fn(async () => {
          throw new Error(
            'Outbound request to https://graph.facebook.com/v20.0/me/accounts?access_token=ACCESS_SECRET&client_secret=CLIENT_SECRET&code=AUTH_CODE&fb_exchange_token=FB_TOKEN timed out after 30000ms'
          );
        }),
      });
      const { controller } = build(false, provider);
      const state = `state-${fetchMethod}-redact`;
      redisStore.set(`login:${state}`, 'verifier');
      redisStore.set(`organization:${state}`, 'org-1');
      const warn = vi
        .spyOn((controller as any)._logger, 'warn')
        .mockImplementation(() => undefined);

      const result = await controller.connectSocialMedia(
        'testprovider',
        body(state)
      );

      expect(result.pages).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to fetch pages:')
      );
      const logged = warn.mock.calls[0][0] as string;
      expect(logged).toContain('access_token=[REDACTED]');
      expect(logged).toContain('client_secret=[REDACTED]');
      expect(logged).toContain('code=[REDACTED]');
      expect(logged).toContain('fb_exchange_token=[REDACTED]');
      for (const secret of [
        'ACCESS_SECRET',
        'CLIENT_SECRET',
        'AUTH_CODE',
        'FB_TOKEN',
      ]) {
        expect(logged).not.toContain(secret);
      }
    }
  );
});
