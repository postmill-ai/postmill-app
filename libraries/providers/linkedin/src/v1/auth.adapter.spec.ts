import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { linkedinAuthModule } from './auth.adapter';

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
  process.env.LINKEDIN_CLIENT_ID = 'li-client-id';
  process.env.LINKEDIN_CLIENT_SECRET = 'li-client-secret';
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('linkedinAuthModule', () => {
  it('exposes the auth manifest shape', () => {
    expect(linkedinAuthModule.manifest).toMatchObject({
      domain: 'auth',
      providerId: 'linkedin',
      version: 'v1',
      status: 'active',
      authType: 'oauth2',
    });
  });

  describe('generateLink', () => {
    it('builds the LinkedIn OIDC authorization URL with a per-attempt provider-tagged state from env creds', async () => {
      const { ctx, redis } = makeCtx();
      const link = await linkedinAuthModule.create(ctx).generateLink();
      const url = new URL(link);

      expect(url.origin + url.pathname).toBe(
        'https://www.linkedin.com/oauth/v2/authorization'
      );
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('li-client-id');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.com/integrations/social/linkedin'
      );
      expect(url.searchParams.get('state')).toMatch(
        /^postmill:linkedin:[A-Za-z0-9_-]{16,}$/
      );
      expect(url.searchParams.get('scope')).toBe('openid profile email');
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^login:linkedin:sso:state:/),
        '1',
        'EX',
        600
      );
    });

    it('throws when neither DB config nor env creds are present', async () => {
      delete process.env.LINKEDIN_CLIENT_ID;
      delete process.env.LINKEDIN_CLIENT_SECRET;
      const { ctx } = makeCtx();

      await expect(
        linkedinAuthModule.create(ctx).generateLink()
      ).rejects.toThrow('LinkedIn auth provider is not configured');
    });

    it('prefers an enabled DB config over env creds (decrypts secrets)', async () => {
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db-client-id',
        clientSecret: 'enc:db-client-secret',
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await linkedinAuthModule.create(ctx).generateLink();

      expect(findByProvider).toHaveBeenCalledWith('LINKEDIN');
      expect(link).toContain('client_id=db-client-id');
      expect(link).not.toContain('li-client-id');
    });
  });

  describe('getToken', () => {
    it('posts a form-encoded exchange with a state this server minted', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(mockResponse({ access_token: 'li-token' }));
      const { ctx } = makeCtx({ fetch: fetchMock });
      const capability = linkedinAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      const token = await capability.getToken('code-123', undefined, state);

      expect(token).toBe('li-token');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://www.linkedin.com/oauth/v2/accessToken');
      expect(init.method).toBe('POST');
      expect(init.headers['Content-Type']).toBe(
        'application/x-www-form-urlencoded'
      );
      expect(init.body).toContain('grant_type=authorization_code');
      expect(init.body).toContain('code=code-123');
      expect(init.body).toContain('client_id=li-client-id');
      expect(init.body).toContain('client_secret=li-client-secret');
      expect(init.body).toContain(
        `redirect_uri=${encodeURIComponent(
          'https://app.example.com/integrations/social/linkedin'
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
        const capability = linkedinAuthModule.create(ctx);

        await expect(
          capability.getToken('code-123', undefined, state as string | undefined)
        ).rejects.toThrow('LinkedIn login state');
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it('rejects a replayed state after the first exchange', async () => {
      const { ctx, fetchMock } = makeCtx({
        fetch: vi.fn().mockResolvedValue(mockResponse({ access_token: 'li' })),
      });
      const capability = linkedinAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      await expect(
        capability.getToken('code-123', undefined, state)
      ).resolves.toBe('li');
      await expect(
        capability.getToken('code-123', undefined, state)
      ).rejects.toThrow('LinkedIn login state was not issued');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getUser', () => {
    it('maps the OIDC userinfo response (sub → id)', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        mockResponse({
          sub: 'abc123',
          email: 'ann@example.com',
          name: 'Ann Example',
          picture: 'https://pic.example.com/ann.jpg',
        })
      );
      const { ctx } = makeCtx({ fetch: fetchMock });

      const user = await linkedinAuthModule.create(ctx).getUser('li-token');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.linkedin.com/v2/userinfo');
      expect(init.headers.Authorization).toBe('Bearer li-token');
      expect(user).toEqual({
        email: 'ann@example.com',
        emailVerified: false,
        id: 'abc123',
        picture: 'https://pic.example.com/ann.jpg',
        name: 'Ann Example',
      });
    });

    it('trusts the OIDC email_verified assertion', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        mockResponse({
          sub: 'abc123',
          email: 'ann@example.com',
          email_verified: true,
          name: 'Ann Example',
        })
      );
      const { ctx } = makeCtx({ fetch: fetchMock });

      const user = await linkedinAuthModule.create(ctx).getUser('li-token');

      expect(user.emailVerified).toBe(true);
    });

    it('fails closed when the userinfo response has no subject (KAN-1332)', async () => {
      // A bad/expired token gives a 401/error body, not a profile. Without
      // this guard the adapter minted the shared 'undefined' identity.
      const fetchMock = vi
        .fn()
        .mockResolvedValue(mockResponse({ error: 'invalid_token' }));
      const { ctx } = makeCtx({ fetch: fetchMock });

      await expect(
        linkedinAuthModule.create(ctx).getUser('bad-token')
      ).resolves.toBe(false);
    });
  });
});
