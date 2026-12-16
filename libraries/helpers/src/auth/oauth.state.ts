// Provider identity + one-time nonce store for the shared OAuth login callback.
//
// GitHub and generic OIDC both return the browser to `${FRONTEND_URL}/settings`
// and the callback path itself carries no provider identity. `state` is the one
// value both providers echo back verbatim, so tag it with the login provider
// that minted the authorize URL and a per-attempt nonce. The signed-out frontend
// proxy reads the tag to choose the adapter for the code exchange; the adapters
// only exchange a state whose nonce they stored in Redis, and claim it once.
// This keeps DB-only generic OIDC and a simultaneous GitHub config working
// without depending on env flags.

const OAUTH_STATE_PREFIX = 'postmill';
const OAUTH_STATE_KEY_PREFIX = 'login';
const OAUTH_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,}$/;

// Matches X's PKCE slot: a login round trip takes minutes, not hours, and an
// abandoned attempt must not leave a redeemable state behind forever.
export const OAUTH_STATE_TTL_SECONDS = 600;

/** Redis surface the shared-callback adapters need for the one-time nonce. */
export interface OAuthStateRedis {
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
}

/**
 * A callback state that this server did not mint, has already been redeemed,
 * or that belongs to the other provider. AuthService.checkExists turns it into
 * the same recoverable 400 as an expired authorization code.
 */
export class OAuthLoginStateError extends Error {
  readonly code = 'OAUTH_LOGIN_STATE_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'OAuthLoginStateError';
  }
}

/** Build the `state` value sent with a GitHub / generic OIDC authorize URL. */
export function buildOAuthState(provider: string, nonce: string): string {
  return `${OAUTH_STATE_PREFIX}:${provider.toLowerCase()}:${nonce}`;
}

/**
 * Provider that minted a tagged `state`, uppercased, or null when the state is
 * absent or was not issued by Postmill (e.g. channel callbacks' `login.<nonce>`
 * or a provider that omitted the value). Used by the proxy to choose the
 * callback route; the adapters additionally verify the nonce in Redis.
 */
export function oauthProviderFromState(
  state?: string | null
): string | null {
  if (!state) {
    return null;
  }
  const parts = state.split(':');
  if (parts.length !== 3) {
    return null;
  }
  const [prefix, provider, nonce] = parts;
  if (prefix !== OAUTH_STATE_PREFIX || !provider || !nonce) {
    return null;
  }
  if (!/^[a-z0-9_-]+$/i.test(provider)) {
    return null;
  }
  return provider.toUpperCase();
}

/**
 * Parse a fully-formed `postmill:<provider>:<nonce>` state. Unlike the routing
 * helper above, this enforces the nonce shape an adapter mints, so a forged
 * value can never be mistaken for one of ours.
 */
export function parseOAuthState(
  state?: string | null
): { provider: string; nonce: string } | null {
  const provider = oauthProviderFromState(state);
  if (!provider || !state) {
    return null;
  }
  const nonce = state.split(':')[2];
  if (!OAUTH_NONCE_PATTERN.test(nonce)) {
    return null;
  }
  return { provider, nonce };
}

/** Redis key holding one login attempt's nonce (one key per provider). */
export function oauthStateKey(provider: string, nonce: string): string {
  return `${OAUTH_STATE_KEY_PREFIX}:${provider.toLowerCase()}:sso:state:${nonce}`;
}

/** Record a freshly minted state nonce so only this provider can redeem it. */
export async function storeOAuthState(
  redis: OAuthStateRedis,
  provider: string,
  nonce: string
): Promise<void> {
  await redis.set(
    oauthStateKey(provider, nonce),
    '1',
    'EX',
    OAUTH_STATE_TTL_SECONDS
  );
}

/**
 * Redeem a state nonce exactly once. GETDEL is atomic, so a replayed callback
 * cannot win a second exchange even if two requests race.
 */
export async function claimOAuthState(
  redis: OAuthStateRedis,
  provider: string,
  nonce: string
): Promise<boolean> {
  return (await redis.getdel(oauthStateKey(provider, nonce))) !== null;
}
