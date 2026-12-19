import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { genericAuthModule } from './auth.adapter';
import { OAuthLoginStateError } from '@postmill-ai/helpers/auth/oauth.state';

const ORIGINAL_ENV = { ...process.env };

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

function makeCtx(extras: any = {}) {
  const redis = extras.redis ?? makeRedis();
  return {
    credentials: {},
    encryption: {
      encrypt: async (v: string) => `enc:${v}`,
      decrypt: async (v: string) => v.replace(/^enc:/, ''),
    },
    fetch: vi.fn(),
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: { ...extras, redis },
  } as any;
}

async function scopeOf(ctx = makeCtx()) {
  const link = await genericAuthModule.create(ctx).generateLink();
  return new URL(link).searchParams.get('scope');
}

beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.POSTMILL_OAUTH_CLIENT_ID = 'oidc-id';
  process.env.POSTMILL_OAUTH_CLIENT_SECRET = 'oidc-secret';
  process.env.POSTMILL_OAUTH_AUTH_URL = 'https://idp.example.com/authorize';
  process.env.POSTMILL_OAUTH_TOKEN_URL = 'https://idp.example.com/token';
  process.env.POSTMILL_OAUTH_USERINFO_URL = 'https://idp.example.com/userinfo';
  delete process.env.POSTMILL_OAUTH_SCOPE;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('genericAuthModule callback provider tag', () => {
  it('tags the authorize state with GENERIC so the shared /settings callback can route it', async () => {
    const ctx = makeCtx();
    const link = await genericAuthModule.create(ctx).generateLink();
    const url = new URL(link);

    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/settings'
    );
    expect(url.searchParams.get('state')).toMatch(
      /^postmill:generic:[A-Za-z0-9_-]{16,}$/
    );
  });

  it('stores the minted nonce for one redemption with a 600-second TTL', async () => {
    const ctx = makeCtx();
    const link = await genericAuthModule.create(ctx).generateLink();
    const state = new URL(link).searchParams.get('state')!;
    const nonce = state.split(':')[2];

    expect(ctx.extras.redis.set).toHaveBeenCalledWith(
      `login:generic:sso:state:${nonce}`,
      '1',
      'EX',
      600
    );
  });

  it('exchanges a state this server minted exactly once', async () => {
    const ctx = makeCtx();
    const capability = genericAuthModule.create(ctx);
    const link = await capability.generateLink();
    const state = new URL(link).searchParams.get('state')!;
    ctx.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'oidc-token' }),
    });

    await expect(capability.getToken('code', undefined, state)).resolves.toBe(
      'oidc-token'
    );
    await expect(
      capability.getToken('code', undefined, state)
    ).rejects.toBeInstanceOf(OAuthLoginStateError);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.extras.redis.getdel).toHaveBeenCalledWith(
      `login:generic:sso:state:${state.split(':')[2]}`
    );
  });

  it.each([
    ['a missing state', undefined, false],
    ['an empty state', '', false],
    ['an untagged state', 'legacy-state', false],
    ['an unknown nonce', `postmill:generic:${'a'.repeat(22)}`, true],
    ['a state tagged for GitHub', `postmill:github:${'b'.repeat(22)}`, false],
  ])(
    'rejects %s before resolving credentials or calling the token endpoint',
    async (_label, state, claims) => {
      const ctx = makeCtx();
      const capability = genericAuthModule.create(ctx);

      await expect(
        capability.getToken('code', undefined, state as string | undefined)
      ).rejects.toBeInstanceOf(OAuthLoginStateError);
      expect(ctx.fetch).not.toHaveBeenCalled();
      expect(ctx.extras.redis.getdel).toHaveBeenCalledTimes(claims ? 1 : 0);
    }
  );
});

describe('genericAuthModule env bootstrap scopes', () => {
  it('defaults to "openid profile email" when POSTMILL_OAUTH_SCOPE is unset', async () => {
    expect(await scopeOf()).toBe('openid profile email');
  });

  it('defaults when POSTMILL_OAUTH_SCOPE is blank', async () => {
    process.env.POSTMILL_OAUTH_SCOPE = '   ';
    expect(await scopeOf()).toBe('openid profile email');
  });

  it('requests the trimmed POSTMILL_OAUTH_SCOPE as a space-separated scope param', async () => {
    process.env.POSTMILL_OAUTH_SCOPE = '  openid email groups offline_access ';
    const link = await genericAuthModule.create(makeCtx()).generateLink();
    expect(link).toContain('scope=openid+email+groups+offline_access');
    expect(new URL(link).searchParams.get('scope')).toBe(
      'openid email groups offline_access',
    );
  });

  it('DB-managed scopes still win over POSTMILL_OAUTH_SCOPE', async () => {
    process.env.POSTMILL_OAUTH_SCOPE = 'openid env-scope';
    const repo = {
      findByProvider: vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db-id',
        clientSecret: 'enc:db-secret',
        authUrl: 'https://db-idp.example.com/authorize',
        tokenUrl: 'https://db-idp.example.com/token',
        userInfoUrl: 'https://db-idp.example.com/userinfo',
        scopes: 'openid db-scope',
      }),
    };
    expect(await scopeOf(makeCtx({ authProviderRepo: repo }))).toBe(
      'openid db-scope',
    );
  });
});
