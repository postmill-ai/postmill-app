import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { githubAuthModule } from './auth.adapter';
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

function nonceOf(state: string): string {
  return state.split(':')[2];
}

beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.GITHUB_CLIENT_ID = 'github-id';
  process.env.GITHUB_CLIENT_SECRET = 'github-secret';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('githubAuthModule callback provider tag', () => {
  it('tags the authorize state with GITHUB so the shared /settings callback can route it', async () => {
    const ctx = makeCtx();
    const link = await githubAuthModule.create(ctx).generateLink();
    const url = new URL(link);

    expect(url.origin + url.pathname).toBe(
      'https://github.com/login/oauth/authorize'
    );
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/settings'
    );
    expect(url.searchParams.get('state')).toMatch(
      /^postmill:github:[A-Za-z0-9_-]{16,}$/
    );
  });

  it('stores the minted nonce for one redemption with a 600-second TTL', async () => {
    const ctx = makeCtx();
    const link = await githubAuthModule.create(ctx).generateLink();
    const state = new URL(link).searchParams.get('state')!;
    const nonce = nonceOf(state);

    expect(ctx.extras.redis.set).toHaveBeenCalledWith(
      `login:github:sso:state:${nonce}`,
      '1',
      'EX',
      600
    );
  });

  it('exchanges a state this server minted exactly once', async () => {
    const ctx = makeCtx();
    const capability = githubAuthModule.create(ctx);
    const link = await capability.generateLink();
    const state = new URL(link).searchParams.get('state')!;
    ctx.fetch.mockResolvedValue({
      json: async () => ({ access_token: 'github-token' }),
    });

    await expect(capability.getToken('code', undefined, state)).resolves.toBe(
      'github-token'
    );
    await expect(
      capability.getToken('code', undefined, state)
    ).rejects.toBeInstanceOf(OAuthLoginStateError);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.extras.redis.getdel).toHaveBeenCalledWith(
      `login:github:sso:state:${nonceOf(state)}`
    );
  });

  it.each([
    ['a missing state', undefined, false],
    ['an empty state', '', false],
    ['an untagged state', 'legacy-state', false],
    ['an unknown nonce', `postmill:github:${'a'.repeat(22)}`, true],
    ['a state tagged for generic OIDC', `postmill:generic:${'b'.repeat(22)}`, false],
  ])(
    'rejects %s before resolving credentials or calling the token endpoint',
    async (_label, state, claims) => {
      const ctx = makeCtx();
      const capability = githubAuthModule.create(ctx);

      await expect(
        capability.getToken('code', undefined, state as string | undefined)
      ).rejects.toBeInstanceOf(OAuthLoginStateError);
      expect(ctx.fetch).not.toHaveBeenCalled();
      expect(ctx.extras.redis.getdel).toHaveBeenCalledTimes(claims ? 1 : 0);
    }
  );
});
