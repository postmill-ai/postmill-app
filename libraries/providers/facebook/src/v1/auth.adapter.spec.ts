import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { facebookAuthModule } from './auth.adapter';

const ORIGINAL_ENV = { ...process.env };

function mockResponse(body: any) {
  return { json: async () => body } as any;
}

function makeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: vi.fn(async (key: string, value: string, ..._args: unknown[]) => {
      store.set(key, value);
      return 'OK';
    }),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
  };
}

function makeCtx(overrides?: { fetch?: any; extras?: any }) {
  const fetchMock = overrides?.fetch ?? vi.fn();
  const redis = overrides?.extras?.redis ?? makeRedis();
  const ctx = {
    credentials: {},
    encryption: {
      encrypt: async (v: string) => `enc:${v}`,
      decrypt: async (v: string) => v.replace(/^enc:/, ''),
    },
    fetch: fetchMock,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: { ...overrides?.extras, redis },
  } as any;
  return { ctx, fetchMock, redis };
}

function setEnv() {
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.FACEBOOK_APP_ID = 'fb-app-id';
  process.env.FACEBOOK_APP_SECRET = 'fb-app-secret';
  delete process.env.FACEBOOK_SSO_CONFIG_ID;
  delete process.env.FACEBOOK_CONFIG_ID;
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('facebookAuthModule', () => {
  it('exposes the auth manifest shape', () => {
    expect(facebookAuthModule.manifest).toMatchObject({
      domain: 'auth',
      providerId: 'facebook',
      version: 'v1',
      status: 'active',
      authType: 'oauth2',
    });
  });

  describe('generateLink', () => {
    it('builds the Facebook dialog URL with a per-attempt provider-tagged state from env creds', async () => {
      const { ctx, redis } = makeCtx();
      const link = await facebookAuthModule.create(ctx).generateLink();
      const url = new URL(link);

      expect(url.origin + url.pathname).toBe(
        'https://www.facebook.com/v20.0/dialog/oauth'
      );
      expect(url.searchParams.get('client_id')).toBe('fb-app-id');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.com/integrations/social/facebook'
      );
      expect(url.searchParams.get('state')).toMatch(
        /^postmill:facebook:[A-Za-z0-9_-]{16,}$/
      );
      expect(url.searchParams.get('scope')).toBe('public_profile,email');
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^login:facebook:sso:state:/),
        '1',
        'EX',
        600
      );
    });

    it('throws when neither DB config nor env creds are present', async () => {
      delete process.env.FACEBOOK_APP_ID;
      delete process.env.FACEBOOK_APP_SECRET;
      const { ctx } = makeCtx();

      await expect(
        facebookAuthModule.create(ctx).generateLink()
      ).rejects.toThrow('Facebook auth provider is not configured');
    });

    it('prefers an enabled DB config over env creds (decrypts secrets)', async () => {
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db-app-id',
        clientSecret: 'enc:db-app-secret',
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(findByProvider).toHaveBeenCalledWith('FACEBOOK');
      expect(link).toContain('client_id=db-app-id');
      expect(link).not.toContain('fb-app-id');
    });

    it('falls back to env when the DB row is disabled', async () => {
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: false,
        clientId: 'enc:db-app-id',
        clientSecret: 'enc:db-app-secret',
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(link).toContain('client_id=fb-app-id');
    });

    // Facebook Login for Business: Meta rejects scope= on Business-type apps;
    // the dialog must carry a Configuration id instead.
    it('replaces the scope with config_id from FACEBOOK_SSO_CONFIG_ID', async () => {
      process.env.FACEBOOK_SSO_CONFIG_ID = 'login cfg 1';
      const { ctx } = makeCtx();

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(link).toContain('&config_id=login%20cfg%201');
      expect(link).not.toContain('scope=');
      expect(link).toContain('client_id=fb-app-id');
      expect(link).toContain('&state=postmill%3Afacebook%3A');
    });

    it('falls back to the channel FACEBOOK_CONFIG_ID when no login Configuration is set', async () => {
      process.env.FACEBOOK_CONFIG_ID = 'channel-cfg';
      const { ctx } = makeCtx();

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(link).toContain('&config_id=channel-cfg');
      expect(link).not.toContain('scope=');
    });

    it('prefers the login Configuration over the channel one', async () => {
      process.env.FACEBOOK_SSO_CONFIG_ID = 'login-cfg';
      process.env.FACEBOOK_CONFIG_ID = 'channel-cfg';
      const { ctx } = makeCtx();

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(link).toContain('&config_id=login-cfg');
      expect(link).not.toContain('channel-cfg');
    });

    it('keeps the scope URL for DB-configured creds even when an env config id exists', async () => {
      // A Configuration belongs to one Meta app — never attach the env app's
      // id to a different app's client_id.
      process.env.FACEBOOK_SSO_CONFIG_ID = 'login-cfg';
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db-app-id',
        clientSecret: 'enc:db-app-secret',
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await facebookAuthModule.create(ctx).generateLink();

      expect(link).toContain('client_id=db-app-id');
      expect(link).toContain('&scope=public_profile,email');
      expect(link).not.toContain('config_id');
    });
  });

  describe('getToken', () => {
    it('exchanges a state this server minted against the Graph token endpoint', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(mockResponse({ access_token: 'fb-token' }));
      const { ctx } = makeCtx({ fetch: fetchMock });
      const capability = facebookAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      const token = await capability.getToken('code-123', undefined, state);

      expect(token).toBe('fb-token');
      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain(
        'https://graph.facebook.com/v20.0/oauth/access_token'
      );
      expect(url).toContain('client_id=fb-app-id');
      expect(url).toContain('client_secret=fb-app-secret');
      expect(url).toContain('code=code-123');
      expect(url).toContain(
        `redirect_uri=${encodeURIComponent(
          'https://app.example.com/integrations/social/facebook'
        )}`
      );
    });

    it.each([
      ['a missing state', undefined],
      ['an untagged state', 'login'],
      ['a state tagged for another provider', `postmill:google:${'a'.repeat(22)}`],
    ])(
      'rejects %s before calling the token endpoint',
      async (_label, state) => {
        const { ctx, fetchMock } = makeCtx();
        const capability = facebookAuthModule.create(ctx);

        await expect(
          capability.getToken('code-123', undefined, state as string | undefined)
        ).rejects.toThrow('Facebook login state');
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it('rejects a replayed state after the first exchange', async () => {
      const { ctx, fetchMock } = makeCtx({
        fetch: vi.fn().mockResolvedValue(mockResponse({ access_token: 'fb' })),
      });
      const capability = facebookAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      await expect(
        capability.getToken('code-123', undefined, state)
      ).resolves.toBe('fb');
      await expect(
        capability.getToken('code-123', undefined, state)
      ).rejects.toThrow('Facebook login state was not issued');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getUser', () => {
    it('maps the Graph /me response', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        mockResponse({
          id: '123',
          name: 'Ann Example',
          email: 'ann@example.com',
          picture: { data: { url: 'https://pic.example.com/ann.jpg' } },
        })
      );
      const { ctx } = makeCtx({ fetch: fetchMock });

      const user = await facebookAuthModule.create(ctx).getUser('fb-token');

      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain('https://graph.facebook.com/v20.0/me');
      expect(url).toContain('access_token=fb-token');
      expect(user).toEqual({
        email: 'ann@example.com',
        emailVerified: false,
        id: '123',
        picture: 'https://pic.example.com/ann.jpg',
        name: 'Ann Example',
      });
    });

    it('synthesizes a stable address when Facebook returns no email', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        mockResponse({
          id: '123',
          name: 'Ann Example',
          picture: { data: { url: 'https://pic.example.com/ann.jpg' } },
        })
      );
      const { ctx } = makeCtx({ fetch: fetchMock });

      const user = await facebookAuthModule.create(ctx).getUser('fb-token');

      expect(user.email).toBe('fb_123@facebook.login.postmill.local');
      expect(user.id).toBe('123');
    });

    it('fails closed when the Graph response has no id (KAN-1332)', async () => {
      // A bad/expired token gives a Graph error body, not a profile. Without
      // this guard the adapter minted the shared 'undefined' identity.
      const fetchMock = vi
        .fn()
        .mockResolvedValue(mockResponse({ error: { code: 190 } }));
      const { ctx } = makeCtx({ fetch: fetchMock });

      await expect(
        facebookAuthModule.create(ctx).getUser('bad-token')
      ).resolves.toBe(false);
    });
  });
});
