import jwt from 'jsonwebtoken';
import { createPublicKey, KeyObject, randomBytes } from 'crypto';
import { metadata as providerMetadata } from './metadata';
import {
  ProviderModule,
  ProviderRuntimeContext,
  AuthCapability,
  AuthUserInfo,
} from '@postmill-ai/provider-kernel';
import {
  buildOAuthState,
  claimOAuthState,
  OAuthLoginStateError,
  OAuthStateRedis,
  parseOAuthState,
  storeOAuthState,
} from '@postmill-ai/helpers/auth/oauth.state';

// Self-contained kernel auth module for Sign in with Apple (SSO only — Apple
// has no channel/media capabilities in Postmill).
//
// Apple-specific wrinkles vs the other OAuth adapters:
// - There is no static client secret: Apple expects a freshly minted ES256
//   JWT signed with the team's .p8 private key (max lifetime 180 days).
// - The email claim is only sent on the user's FIRST consent and is absent
//   when they hide it behind Apple's private relay. Unlike X/Facebook we do
//   NOT mint a synthetic `*.login.postmill.local` address — the registration
//   flow re-prompts for an email instead (see AuthService.checkExists'
//   emailRequired flag).
// - With the `email` scope requested, Apple requires response_mode=form_post,
//   so the callback is a POST form body; a frontend route handler
//   (apps/frontend/src/app/(app)/auth/callback/apple/route.ts) converts it to
//   the standard /auth?code=...&state=login&provider=APPLE flow.
//
// DB-config precedence is preserved by reading the AuthProviderRepository the
// AuthProviderManager passes through ctx.extras. The DB row carries clientId
// (the Services ID) and clientSecret (the base64-encoded .p8 key); the Team
// ID and Key ID have no AuthProviderConfig columns and always come from env.

interface AuthProviderConfigRow {
  enabled?: boolean | null;
  clientId?: string | null;
  clientSecret?: string | null;
}

interface AuthProviderRepoLike {
  findByProvider(
    provider: string,
    version?: string,
  ): Promise<AuthProviderConfigRow | null>;
}

const APPLE_AUDIENCE = 'https://appleid.apple.com';
// Apple's documented maximum lifetime for the client-secret JWT.
const CLIENT_SECRET_TTL_SECONDS = 60 * 60 * 24 * 180;

// Apple signs the id_token returned by the code exchange with RS256. The
// public half of the signing key lives in this JWKS document; verifying
// against it is what makes the token trustworthy (the register endpoint also
// accepts an id_token directly from the browser as `providerToken`, so the
// signature check is a security boundary, not just a convenience).
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const ID_TOKEN_ALGORITHMS: jwt.Algorithm[] = ['RS256'];
const JWKS_DEFAULT_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_TTL_MS = 60 * 1000;
const JWKS_MAX_TTL_MS = 24 * 60 * 60 * 1000;
// Never let an attacker force a JWKS round-trip on every bogus `kid`.
const JWKS_MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const JWT_CLOCK_TOLERANCE_SECONDS = 30;

interface AppleJwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
}

interface AppleJwksCache {
  keys: Map<string, KeyObject>;
  fetchedAt: number;
  expiresAt: number;
}

let appleJwksCache: AppleJwksCache | null = null;
let appleJwksInFlight: Promise<AppleJwksCache> | null = null;

// Test hook: the cache is process-wide (provider instances are created per
// request), so specs must be able to start from a clean slate.
export function resetAppleJwksCache(): void {
  appleJwksCache = null;
  appleJwksInFlight = null;
}

function jwksTtlMs(response: Response): number {
  const maxAge = response.headers
    ?.get?.('cache-control')
    ?.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
  if (!maxAge) {
    return JWKS_DEFAULT_TTL_MS;
  }

  const ttl = Number(maxAge) * 1000;
  return Math.min(Math.max(ttl, JWKS_MIN_TTL_MS), JWKS_MAX_TTL_MS);
}

async function loadAppleJwks(
  ctx: ProviderRuntimeContext
): Promise<AppleJwksCache> {
  if (appleJwksInFlight) {
    return appleJwksInFlight;
  }

  appleJwksInFlight = (async () => {
    const response = await ctx.fetch(APPLE_JWKS_URL, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Apple JWKS request failed (${response.status})`);
    }

    const body = (await response.json()) as { keys?: AppleJwk[] };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body?.keys ?? []) {
      if (
        !jwk?.kid ||
        jwk.kty !== 'RSA' ||
        !jwk.n ||
        !jwk.e ||
        (jwk.use && jwk.use !== 'sig') ||
        (jwk.alg && jwk.alg !== 'RS256')
      ) {
        continue;
      }

      keys.set(
        jwk.kid,
        createPublicKey({ key: jwk as any, format: 'jwk' })
      );
    }

    if (keys.size === 0) {
      throw new Error('Apple JWKS contained no usable signing keys');
    }

    const fetchedAt = Date.now();
    const cache = {
      keys,
      fetchedAt,
      expiresAt: fetchedAt + jwksTtlMs(response),
    };
    appleJwksCache = cache;
    return cache;
  })().finally(() => {
    appleJwksInFlight = null;
  });

  return appleJwksInFlight;
}

async function getAppleJwks(
  ctx: ProviderRuntimeContext,
  forceRefresh = false
): Promise<AppleJwksCache> {
  const now = Date.now();
  if (!forceRefresh && appleJwksCache && appleJwksCache.expiresAt > now) {
    return appleJwksCache;
  }

  // A key rotation can leave a valid token with a `kid` the cached document
  // does not know about. Refresh at most once per interval so a bogus `kid`
  // cannot amplify into unbounded outbound requests.
  if (
    forceRefresh &&
    appleJwksCache &&
    now - appleJwksCache.fetchedAt < JWKS_MIN_REFRESH_INTERVAL_MS
  ) {
    return appleJwksCache;
  }

  return loadAppleJwks(ctx);
}

async function verifyIdToken(
  ctx: ProviderRuntimeContext,
  idToken: string,
  clientId: string
): Promise<{ sub: string; email?: string; emailVerified?: boolean } | null> {
  let header: jwt.JwtHeader;
  try {
    header = jwt.decode(idToken, { complete: true })?.header as jwt.JwtHeader;
  } catch {
    return null;
  }

  if (
    !header ||
    header.alg !== 'RS256' ||
    typeof header.kid !== 'string' ||
    !header.kid
  ) {
    return null;
  }

  let jwks = await getAppleJwks(ctx);
  let key = jwks.keys.get(header.kid);
  if (!key) {
    jwks = await getAppleJwks(ctx, true);
    key = jwks.keys.get(header.kid);
  }
  if (!key) {
    return null;
  }

  const payload = jwt.verify(idToken, key, {
    algorithms: ID_TOKEN_ALGORITHMS,
    issuer: APPLE_ISSUER,
    audience: clientId,
    clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
  }) as jwt.JwtPayload;

  if (typeof payload.sub !== 'string' || !payload.sub) {
    return null;
  }

  return {
    sub: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    // Apple asserts this claim for the address it returns. It can arrive as
    // a boolean or the string "true" depending on the issuer version.
    emailVerified:
      payload.email_verified === true || payload.email_verified === 'true',
  };
}

const defaultRedirect = () => `${process.env.FRONTEND_URL}/auth/callback/apple`;

function redisFrom(ctx: ProviderRuntimeContext): OAuthStateRedis {
  const redis = (ctx.extras as { redis?: OAuthStateRedis })?.redis;
  if (!redis) {
    throw new Error('Apple auth provider requires Redis (login state store)');
  }
  return redis;
}

async function resolveConfig(ctx: ProviderRuntimeContext): Promise<{
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}> {
  const teamId = process.env.APPLE_TEAM_ID || '';
  const keyId = process.env.APPLE_KEY_ID || '';

  const repo = (ctx.extras as { authProviderRepo?: AuthProviderRepoLike })
    ?.authProviderRepo;
  if (repo) {
    try {
      const db = await repo.findByProvider('APPLE');
      if (db?.enabled && db.clientId && db.clientSecret) {
        if (!teamId || !keyId) {
          // Team ID / Key ID have no AuthProviderConfig columns — env only.
          throw new Error('Apple auth provider is not configured');
        }
        return {
          clientId: await ctx.encryption.decrypt(db.clientId),
          privateKey: await ctx.encryption.decrypt(db.clientSecret),
          teamId,
          keyId,
        };
      }
    } catch {
      // fall through to env
    }
  }

  const clientId = process.env.APPLE_CLIENT_ID || '';
  const privateKey = process.env.APPLE_PRIVATE_KEY || '';
  if (!clientId || !teamId || !keyId || !privateKey) {
    throw new Error('Apple auth provider is not configured');
  }
  return { clientId, teamId, keyId, privateKey };
}

// APPLE_PRIVATE_KEY (or the DB clientSecret) is the base64-encoded contents of
// the .p8 file Apple issues for Sign in with Apple — base64 so it survives
// .env / Docker Compose round-trips without newline mangling.
function decodePrivateKey(privateKey: string): string {
  return Buffer.from(privateKey, 'base64').toString('utf8');
}

function mintClientSecret(config: {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}): string {
  return jwt.sign({}, decodePrivateKey(config.privateKey), {
    algorithm: 'ES256',
    issuer: config.teamId,
    audience: APPLE_AUDIENCE,
    subject: config.clientId,
    expiresIn: CLIENT_SECRET_TTL_SECONDS,
    keyid: config.keyId,
  });
}

class AppleAuthCapability implements AuthCapability {
  constructor(private readonly ctx: ProviderRuntimeContext) {}

  async generateLink(): Promise<string> {
    const { clientId } = await resolveConfig(this.ctx);
    const nonce = randomBytes(16).toString('base64url');
    await storeOAuthState(redisFrom(this.ctx), 'APPLE', nonce);
    return (
      'https://appleid.apple.com/auth/authorize' +
      `?client_id=${clientId}` +
      `&redirect_uri=${encodeURIComponent(defaultRedirect())}` +
      `&response_type=code` +
      `&response_mode=form_post` +
      `&scope=email` +
      `&state=${encodeURIComponent(buildOAuthState('APPLE', nonce))}`
    );
  }

  async getToken(
    code: string,
    _redirectUri?: string,
    state?: string
  ): Promise<string> {
    // Fail closed before resolving credentials or calling the token endpoint.
    const parsed = parseOAuthState(state);
    if (!parsed || parsed.provider !== 'APPLE') {
      throw new OAuthLoginStateError(
        'Apple login state is missing or belongs to another provider — restart the login'
      );
    }
    if (!(await claimOAuthState(redisFrom(this.ctx), 'APPLE', parsed.nonce))) {
      throw new OAuthLoginStateError(
        'Apple login state was not issued by this server or has expired — restart the login'
      );
    }
    const config = await resolveConfig(this.ctx);
    const { id_token } = await (
      await this.ctx.fetch('https://appleid.apple.com/auth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: config.clientId,
          client_secret: mintClientSecret(config),
          redirect_uri: defaultRedirect(),
        }).toString(),
      })
    ).json();

    return id_token;
  }

  // `idToken` is an Apple id_token. During the normal callback flow it comes
  // straight from the code exchange over TLS, but /auth/register also accepts
  // it directly from the browser as `providerToken`, so it MUST be verified
  // cryptographically (signature + issuer + audience + expiry) before its
  // `sub` is used for an identity lookup. Apple only ships the user's name in
  // the first-consent `user` form field, which we deliberately do not thread
  // through, so `name` stays empty.
  async getUser(idToken: string): Promise<AuthUserInfo | false> {
    const { clientId } = await resolveConfig(this.ctx);
    let claims: { sub: string; email?: string; emailVerified?: boolean } | null;
    try {
      claims = await verifyIdToken(this.ctx, idToken, clientId);
    } catch (err) {
      // A JWKS outage, unsupported algorithm, bad signature, or expired token
      // all fail closed — no identity is ever built from unverified claims.
      this.ctx.logger.warn('Apple id_token verification failed', {
        reason: (err as Error)?.message ?? String(err),
      });
      return false;
    }

    if (!claims) {
      return false;
    }

    return {
      id: claims.sub,
      email: claims.email,
      emailVerified: claims.emailVerified,
      name: '',
    };
  }

  async postRegistration(): Promise<void> {}
}

export const appleAuthModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'auth',
    providerId: 'apple',
    version: 'v1',
    displayName: 'Apple',
    status: 'active',
    credentialFields: [],
    capabilities: {},
    authType: 'oauth2',
  },
  create: (ctx) => new AppleAuthCapability(ctx),
};
