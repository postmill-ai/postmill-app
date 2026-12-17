import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';
import { appleAuthModule, resetAppleJwksCache } from './auth.adapter';

const ORIGINAL_ENV = { ...process.env };

// Real EC P-256 keypair so the ES256 client-secret JWT can be verified for
// real — no mocked crypto.
const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});
const privateKeyPem = privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const publicKeyPem = publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString();
const privateKeyB64 = Buffer.from(privateKeyPem, 'utf8').toString('base64');

// Apple signs id_tokens with RS256 keys published at its JWKS endpoint. These
// are distinct from the EC key used for the client-secret JWT above.
const { privateKey: idTokenPrivateKey, publicKey: idTokenPublicKey } =
  generateKeyPairSync('rsa', { modulusLength: 2048 });
const idTokenPrivateKeyPem = idTokenPrivateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const ID_TOKEN_KID = 'apple-id-token-key-1';
const idTokenJwk = {
  ...(idTokenPublicKey.export({ format: 'jwk' }) as Record<string, unknown>),
  kid: ID_TOKEN_KID,
  alg: 'RS256',
  use: 'sig',
};

function mockResponse(body: any) {
  return { json: async () => body } as any;
}

function jwksResponse(keys: Record<string, unknown>[] = [idTokenJwk]) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => ({ keys }),
  } as any;
}

function jwksFetch(keys?: Record<string, unknown>[]) {
  return vi.fn().mockResolvedValue(jwksResponse(keys));
}

function signIdToken(
  payload: Record<string, unknown>,
  options: {
    key?: string;
    algorithm?: jwt.Algorithm;
    expiresIn?: jwt.SignOptions['expiresIn'];
    issuer?: string;
    audience?: string;
    kid?: string;
  } = {}
): string {
  return jwt.sign(
    {
      iss: options.issuer ?? 'https://appleid.apple.com',
      aud: options.audience ?? 'ai.postmill.app.auth',
      iat: Math.floor(Date.now() / 1000),
      ...payload,
    },
    options.key ?? idTokenPrivateKeyPem,
    {
      algorithm: options.algorithm ?? 'RS256',
      keyid: options.kid ?? ID_TOKEN_KID,
      expiresIn: options.expiresIn ?? '1h',
    }
  );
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
  process.env.APPLE_CLIENT_ID = 'ai.postmill.app.auth';
  process.env.APPLE_TEAM_ID = 'TEAMID1234';
  process.env.APPLE_KEY_ID = 'KEYID5678';
  process.env.APPLE_PRIVATE_KEY = privateKeyB64;
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv();
  resetAppleJwksCache();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('appleAuthModule', () => {
  it('exposes the auth manifest shape', () => {
    expect(appleAuthModule.manifest).toMatchObject({
      domain: 'auth',
      providerId: 'apple',
      version: 'v1',
      status: 'active',
      authType: 'oauth2',
    });
  });

  describe('generateLink', () => {
    it('builds the Apple authorize URL with form_post, email scope and a per-attempt state from env creds', async () => {
      const { ctx, redis } = makeCtx();
      const link = await appleAuthModule.create(ctx).generateLink();
      const url = new URL(link);

      expect(url.origin + url.pathname).toBe(
        'https://appleid.apple.com/auth/authorize'
      );
      expect(url.searchParams.get('client_id')).toBe('ai.postmill.app.auth');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.com/auth/callback/apple'
      );
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('response_mode')).toBe('form_post');
      expect(url.searchParams.get('scope')).toBe('email');
      expect(url.searchParams.get('state')).toMatch(
        /^postmill:apple:[A-Za-z0-9_-]{16,}$/
      );
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^login:apple:sso:state:/),
        '1',
        'EX',
        600
      );
    });

    it('throws when neither DB config nor env creds are present', async () => {
      delete process.env.APPLE_CLIENT_ID;
      delete process.env.APPLE_TEAM_ID;
      delete process.env.APPLE_KEY_ID;
      delete process.env.APPLE_PRIVATE_KEY;
      const { ctx } = makeCtx();

      await expect(
        appleAuthModule.create(ctx).generateLink()
      ).rejects.toThrow('Apple auth provider is not configured');
    });

    it('prefers an enabled DB config over env creds (decrypts secrets)', async () => {
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db.services.id',
        clientSecret: `enc:${privateKeyB64}`,
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await appleAuthModule.create(ctx).generateLink();

      expect(findByProvider).toHaveBeenCalledWith('APPLE');
      expect(link).toContain('client_id=db.services.id');
      expect(link).not.toContain('ai.postmill.app.auth');
    });

    it('falls back to env when the DB row is disabled', async () => {
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: false,
        clientId: 'enc:db.services.id',
        clientSecret: `enc:${privateKeyB64}`,
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      const link = await appleAuthModule.create(ctx).generateLink();

      expect(link).toContain('client_id=ai.postmill.app.auth');
    });

    it('throws when the DB row is used but Team ID / Key ID env are missing', async () => {
      delete process.env.APPLE_TEAM_ID;
      delete process.env.APPLE_KEY_ID;
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db.services.id',
        clientSecret: `enc:${privateKeyB64}`,
      });
      const { ctx } = makeCtx({
        extras: { authProviderRepo: { findByProvider } },
      });

      await expect(
        appleAuthModule.create(ctx).generateLink()
      ).rejects.toThrow('Apple auth provider is not configured');
    });
  });

  describe('getToken', () => {
    it('exchanges the code with a freshly minted ES256 client-secret JWT', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(mockResponse({ id_token: 'apple-id-token' }));
      const { ctx } = makeCtx({ fetch: fetchMock });
      const capability = appleAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      const before = Math.floor(Date.now() / 1000);
      const token = await capability.getToken('code-123', undefined, state);

      expect(token).toBe('apple-id-token');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://appleid.apple.com/auth/token');
      expect(init.method).toBe('POST');
      expect(init.headers['Content-Type']).toBe(
        'application/x-www-form-urlencoded'
      );

      const body = new URLSearchParams(init.body);
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('code-123');
      expect(body.get('client_id')).toBe('ai.postmill.app.auth');
      expect(body.get('redirect_uri')).toBe(
        'https://app.example.com/auth/callback/apple'
      );

      // The client secret must be a verifiable ES256 JWT with Apple's claims.
      const clientSecret = body.get('client_secret')!;
      const decoded: any = jwt.verify(clientSecret, publicKeyPem, {
        algorithms: ['ES256'],
      });
      const header = jwt.decode(clientSecret, { complete: true })!.header;
      expect(decoded.iss).toBe('TEAMID1234');
      expect(decoded.aud).toBe('https://appleid.apple.com');
      expect(decoded.sub).toBe('ai.postmill.app.auth');
      expect(header.kid).toBe('KEYID5678');
      expect(header.alg).toBe('ES256');
      // 180-day lifetime (Apple's documented maximum).
      expect(decoded.exp - decoded.iat).toBe(60 * 60 * 24 * 180);
      expect(decoded.iat).toBeGreaterThanOrEqual(before);
    });

    it.each([
      ['a missing state', undefined],
      ['an untagged state', 'login'],
      ['a state tagged for another provider', `postmill:google:${'a'.repeat(22)}`],
    ])(
      'rejects %s before calling the token endpoint',
      async (_label, state) => {
        const { ctx, fetchMock } = makeCtx();
        const capability = appleAuthModule.create(ctx);

        await expect(
          capability.getToken('code-123', undefined, state as string | undefined)
        ).rejects.toThrow('Apple login state');
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it('rejects a replayed state after the first exchange', async () => {
      const { ctx, fetchMock } = makeCtx({
        fetch: vi
          .fn()
          .mockResolvedValue(mockResponse({ id_token: 'apple-id-token' })),
      });
      const capability = appleAuthModule.create(ctx);
      const state = new URL(await capability.generateLink()).searchParams.get(
        'state'
      )!;

      await expect(
        capability.getToken('code-123', undefined, state)
      ).resolves.toBe('apple-id-token');
      await expect(
        capability.getToken('code-123', undefined, state)
      ).rejects.toThrow('Apple login state was not issued');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getUser', () => {
    it('verifies a valid id_token against Apple JWKS and returns its claims', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const idToken = signIdToken({
        sub: '000123.abc',
        email: 'user@example.com',
      });

      const user = await appleAuthModule.create(ctx).getUser(idToken);

      expect(user).toEqual({
        id: '000123.abc',
        email: 'user@example.com',
        emailVerified: false,
        name: '',
      });
    });

    it('reports emailVerified only when Apple asserted the claim', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const idToken = signIdToken({
        sub: '000123.abc',
        email: 'user@example.com',
        email_verified: true,
      });

      const user = await appleAuthModule.create(ctx).getUser(idToken);

      expect(user).toEqual({
        id: '000123.abc',
        email: 'user@example.com',
        emailVerified: true,
        name: '',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://appleid.apple.com/auth/keys',
        { headers: { Accept: 'application/json' } }
      );
    });

    it('leaves email undefined when Apple withholds it (hidden relay address)', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const idToken = signIdToken({ sub: '000123.abc' });

      const user = await appleAuthModule.create(ctx).getUser(idToken);

      expect(user).toEqual({
        id: '000123.abc',
        email: undefined,
        emailVerified: false,
        name: '',
      });
    });

    it('returns false for a malformed id_token', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });

      expect(await appleAuthModule.create(ctx).getUser('not-a-jwt')).toBe(
        false
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects an id_token signed by an unrelated key even when the sub matches', async () => {
      const { privateKey: forgedKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const forgedKeyPem = forgedKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString();
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const forged = signIdToken(
        { sub: 'victim-apple-sub', email: 'victim@example.com' },
        { key: forgedKeyPem }
      );

      expect(await appleAuthModule.create(ctx).getUser(forged)).toBe(false);
    });

    it('rejects an expired id_token', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const expired = signIdToken(
        { sub: '000123.abc' },
        { expiresIn: -60 }
      );

      expect(await appleAuthModule.create(ctx).getUser(expired)).toBe(false);
    });

    it('rejects a token issued for a different audience', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const wrongAudience = signIdToken(
        { sub: '000123.abc' },
        { audience: 'com.example.other-app' }
      );

      expect(
        await appleAuthModule.create(ctx).getUser(wrongAudience)
      ).toBe(false);
    });

    it('rejects a token issued by a different issuer', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const wrongIssuer = signIdToken(
        { sub: '000123.abc' },
        { issuer: 'https://accounts.example.com' }
      );

      expect(await appleAuthModule.create(ctx).getUser(wrongIssuer)).toBe(
        false
      );
    });

    it('rejects a token using an algorithm other than RS256', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const hmacToken = jwt.sign(
        {
          iss: 'https://appleid.apple.com',
          aud: 'ai.postmill.app.auth',
          sub: '000123.abc',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        'not-an-apple-key',
        { algorithm: 'HS256', keyid: ID_TOKEN_KID }
      );

      expect(await appleAuthModule.create(ctx).getUser(hmacToken)).toBe(false);
    });

    it('rejects a token without a key id', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const noKid = jwt.sign(
        {
          iss: 'https://appleid.apple.com',
          aud: 'ai.postmill.app.auth',
          sub: '000123.abc',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        idTokenPrivateKeyPem,
        { algorithm: 'RS256' }
      );

      expect(await appleAuthModule.create(ctx).getUser(noKid)).toBe(false);
    });

    it('rejects an unsigned alg:none token', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const now = Math.floor(Date.now() / 1000);
      const part = (o: object) =>
        Buffer.from(JSON.stringify(o)).toString('base64url');
      const unsigned = `${part({
        alg: 'none',
        typ: 'JWT',
        kid: ID_TOKEN_KID,
      })}.${part({
        iss: 'https://appleid.apple.com',
        aud: 'ai.postmill.app.auth',
        sub: 'victim-apple-sub',
        iat: now,
        exp: now + 600,
      })}.`;

      expect(await appleAuthModule.create(ctx).getUser(unsigned)).toBe(false);
      // Rejected on the header, before any key lookup or JWKS fetch.
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a token whose kid is not in Apple JWKS', async () => {
      const { privateKey: otherKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const unknownKid = signIdToken(
        { sub: 'victim-apple-sub' },
        {
          key: otherKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          kid: 'not-in-apple-jwks',
        }
      );

      expect(await appleAuthModule.create(ctx).getUser(unknownKid)).toBe(
        false
      );
      // Rejected by the kid lookup, not by jwt.verify throwing on a missing key.
      expect(ctx.logger.warn).not.toHaveBeenCalled();
    });

    it('refetches JWKS for an unknown kid at most once a minute and accepts a rotated key', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-11T10:00:00Z'));
        const { privateKey: rotKey, publicKey: rotPub } =
          generateKeyPairSync('rsa', { modulusLength: 2048 });
        const rotPem = rotKey
          .export({ type: 'pkcs8', format: 'pem' })
          .toString();
        const rotJwk = {
          ...(rotPub.export({ format: 'jwk' }) as Record<string, unknown>),
          kid: 'rotated',
          alg: 'RS256',
          use: 'sig',
        };
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(jwksResponse())
          .mockResolvedValue(jwksResponse([idTokenJwk, rotJwk]));
        const { ctx } = makeCtx({ fetch: fetchMock });
        const rotated = () =>
          signIdToken({ sub: '000123.abc' }, { key: rotPem, kid: 'rotated' });

        expect(
          await appleAuthModule
            .create(ctx)
            .getUser(signIdToken({ sub: '000123.abc' }))
        ).not.toBe(false);
        expect(await appleAuthModule.create(ctx).getUser(rotated())).toBe(
          false
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);

        vi.setSystemTime(new Date('2026-12-11T10:01:30Z'));
        expect(await appleAuthModule.create(ctx).getUser(rotated())).toEqual({
          id: '000123.abc',
          email: undefined,
          emailVerified: false,
          name: '',
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(
          await appleAuthModule
            .create(ctx)
            .getUser(signIdToken({ sub: 'x' }, { key: rotPem, kid: 'bogus' }))
        ).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed and logs when Apple JWKS is unavailable', async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
      const { ctx } = makeCtx({ fetch: fetchMock });

      expect(
        await appleAuthModule.create(ctx).getUser(
          signIdToken({ sub: '000123.abc' })
        )
      ).toBe(false);
      expect(ctx.logger.warn).toHaveBeenCalledWith(
        'Apple id_token verification failed',
        expect.objectContaining({ reason: 'network down' })
      );
    });

    it('caches the JWKS document across verifications', async () => {
      const fetchMock = jwksFetch();
      const { ctx } = makeCtx({ fetch: fetchMock });
      const first = signIdToken({ sub: '000123.a' });
      const second = signIdToken({ sub: '000123.b' });

      await appleAuthModule.create(ctx).getUser(first);
      await appleAuthModule.create(ctx).getUser(second);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('validates the audience against an enabled DB client id', async () => {
      const fetchMock = jwksFetch();
      const findByProvider = vi.fn().mockResolvedValue({
        enabled: true,
        clientId: 'enc:db.services.id',
        clientSecret: `enc:${privateKeyB64}`,
      });
      const { ctx } = makeCtx({
        fetch: fetchMock,
        extras: { authProviderRepo: { findByProvider } },
      });
      const dbAudienceToken = signIdToken(
        { sub: '000123.abc' },
        { audience: 'db.services.id' }
      );

      expect(
        await appleAuthModule.create(ctx).getUser(dbAudienceToken)
      ).toEqual({
        id: '000123.abc',
        email: undefined,
        emailVerified: false,
        name: '',
      });
    });
  });
});
