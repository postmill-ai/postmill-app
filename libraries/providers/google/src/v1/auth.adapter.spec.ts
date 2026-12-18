import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OAuthLoginStateError } from '@postmill-ai/helpers/auth/oauth.state';

const { userinfoGet, googleMocks } = vi.hoisted(() => {
  const userinfoGet = vi.fn();
  const client = {
    generateAuthUrl: vi.fn(),
    getToken: vi.fn(),
    setCredentials: vi.fn(),
  };
  return {
    userinfoGet,
    googleMocks: {
      client,
      OAuth2: vi.fn(function () {
        return client;
      }),
      oauth2: vi.fn(() => ({ userinfo: { get: userinfoGet } })),
    },
  };
});

vi.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: googleMocks.OAuth2 },
    oauth2: googleMocks.oauth2,
  },
}));

import { googleAuthModule } from './auth.adapter';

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

function makeCtx(overrides?: { extras?: any }) {
  const extras = overrides?.extras;
  const redis =
    extras && 'redis' in extras ? extras.redis : makeRedis();
  const ctx = {
    credentials: {},
    encryption: {
      encrypt: async (value: string) => `enc:${value}`,
      decrypt: async (value: string) => value.replace(/^enc:/, ''),
    },
    fetch: vi.fn(),
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: { ...extras, redis },
  } as any;
  return { ctx, redis };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.YOUTUBE_CLIENT_ID = 'google-client-id';
  process.env.YOUTUBE_CLIENT_SECRET = 'google-client-secret';
  googleMocks.client.generateAuthUrl.mockImplementation((options: any) => {
    const params = new URLSearchParams({
      ...options,
      scope: Array.isArray(options.scope)
        ? options.scope.join(' ')
        : options.scope,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  });
  googleMocks.client.getToken.mockResolvedValue({
    tokens: { access_token: 'google-token' },
  });
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('googleAuthModule', () => {
  it('exposes the auth manifest shape', () => {
    expect(googleAuthModule.manifest).toMatchObject({
      domain: 'auth',
      providerId: 'google',
      version: 'v1',
      status: 'active',
      authType: 'oauth2',
    });
  });

  describe('generateLink', () => {
    it('tags the authorize state per attempt and stores its nonce once', async () => {
      const { ctx, redis } = makeCtx();
      const link = await googleAuthModule.create(ctx).generateLink();
      const url = new URL(link);

      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.com/integrations/social/youtube'
      );
      expect(url.searchParams.get('state')).toMatch(
        /^postmill:google:[A-Za-z0-9_-]{16,}$/
      );
      const state = url.searchParams.get('state')!;
      expect(redis.set).toHaveBeenCalledWith(
        `login:google:sso:state:${state.split(':')[2]}`,
        '1',
        'EX',
        600
      );
    });

    it('issues a fresh state per login attempt', async () => {
      const { ctx } = makeCtx();
      const capability = googleAuthModule.create(ctx);

      const first = new URL(await capability.generateLink()).searchParams.get(
        'state'
      );
      const second = new URL(await capability.generateLink()).searchParams.get(
        'state'
      );

      expect(first).not.toBe(second);
    });

    it('throws when Redis is unavailable', async () => {
      const { ctx } = makeCtx({ extras: { redis: null } });

      await expect(
        googleAuthModule.create(ctx).generateLink()
      ).rejects.toThrow('Google auth provider requires Redis');
    });
  });

  describe('getToken', () => {
    it('exchanges the code once for a state this server minted', async () => {
      const { ctx } = makeCtx();
      const capability = googleAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      await expect(
        capability.getToken('code-123', undefined, state)
      ).resolves.toBe('google-token');
      expect(googleMocks.client.getToken).toHaveBeenCalledWith('code-123');
    });

    it.each([
      ['a missing state', undefined],
      ['an untagged state', 'login'],
      ['a state tagged for another provider', `postmill:github:${'a'.repeat(22)}`],
    ])(
      'rejects %s before exchanging the code',
      async (_label, state) => {
        const { ctx } = makeCtx();
        const capability = googleAuthModule.create(ctx);

        await expect(
          capability.getToken('code-123', undefined, state as string | undefined)
        ).rejects.toBeInstanceOf(OAuthLoginStateError);
        expect(googleMocks.client.getToken).not.toHaveBeenCalled();
      }
    );

    it('rejects a replayed state after the first exchange', async () => {
      const { ctx } = makeCtx();
      const capability = googleAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      await expect(
        capability.getToken('code-123', undefined, state)
      ).resolves.toBe('google-token');
      await expect(
        capability.getToken('code-123', undefined, state)
      ).rejects.toBeInstanceOf(OAuthLoginStateError);
      expect(googleMocks.client.getToken).toHaveBeenCalledTimes(1);
    });
  });
});


describe('googleAuthModule getUser', () => {
  it.each([true, false])(
    'maps verified_email=%s from the userinfo response',
    async (verified) => {
      userinfoGet.mockResolvedValue({
        data: {
          id: 'google-1',
          email: 'ann@example.com',
          verified_email: verified,
          picture: 'https://pic.example.com/ann.jpg',
          name: 'Ann Example',
        },
      });

      const user = await googleAuthModule
        .create(makeCtx().ctx)
        .getUser('google-token');

      expect(user).toEqual({
        id: 'google-1',
        email: 'ann@example.com',
        emailVerified: verified,
        picture: 'https://pic.example.com/ann.jpg',
        name: 'Ann Example',
      });
    }
  );
});
