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

// Upper bound for comparing an echoed state with the browser cookie. Issued
// states are far shorter; capping rejects tampered/over-long input before the
// constant-time loop.
export const OAUTH_STATE_MAX_LENGTH = 256;

/**
 * HttpOnly cookie that binds one OAuth login attempt to the browser that
 * started it. The value is the same per-attempt `state` sent to the provider;
 * the callback must present both the URL state and this cookie.
 */
export const OAUTH_STATE_COOKIE = 'postmill_oauth_state';

// Providers whose login callback is an OAuth authorization code exchange. They
// all carry a per-attempt `state` and require the browser-bound cookie above.
// Farcaster/Wallet use their own non-OAuth login handshakes.
const BROWSER_BOUND_OAUTH_PROVIDERS = new Set([
  'APPLE',
  'FACEBOOK',
  'GENERIC',
  'GITHUB',
  'GOOGLE',
  'LINKEDIN',
  'X',
]);

/** True when this provider's callback must prove it started in this browser. */
export function requiresBrowserBoundOAuthState(provider?: string | null) {
  return !!provider && BROWSER_BOUND_OAUTH_PROVIDERS.has(provider.toUpperCase());
}

/**
 * Read the `state` query parameter from an authorize URL minted by an adapter.
 * Returns null for non-URL links (e.g. Wallet) or links without a state.
 */
export function oauthStateFromAuthorizeUrl(url: string): string | null {
  try {
    const state = new URL(url).searchParams.get('state');
    return state || null;
  } catch {
    return null;
  }
}

/**
 * Compare the callback state with the browser cookie set when the login
 * started. A missing, non-string or mismatched pair fails closed. Over-long
 * values are rejected up front so the loop bound is fixed, and the loop is
 * constant-time for the same length so it does not leak a matching prefix.
 */
export function oauthStateMatchesCookie(
  state?: unknown,
  cookie?: unknown
): boolean {
  if (typeof state !== 'string' || typeof cookie !== 'string') {
    return false;
  }
  if (
    !state ||
    !cookie ||
    state.length > OAUTH_STATE_MAX_LENGTH ||
    cookie.length > OAUTH_STATE_MAX_LENGTH ||
    state.length !== cookie.length
  ) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < state.length; index++) {
    difference |= state.charCodeAt(index) ^ cookie.charCodeAt(index);
  }
  return difference === 0;
}

/** Redis surface the shared-callback adapters need for the one-time nonce. */
export interface OAuthStateRedis {
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
}

/** Redis surface needed to bind a native OAuth exchange to its PKCE verifier. */
export interface OAuthPkceRedis extends OAuthStateRedis {
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

// RFC 7636 §4.1/§4.2: the S256 challenge is 43 base64url chars, while verifiers
// are 43–128 unreserved characters. Keep the challenge bound conservative so a
// client cannot plant an oversized or malformed value in Redis.
export const OAUTH_PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const OAUTH_PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

export function isValidOAuthPkceChallenge(value?: unknown): value is string {
  return typeof value === 'string' && OAUTH_PKCE_CHALLENGE_PATTERN.test(value);
}

export function isValidOAuthPkceVerifier(value?: unknown): value is string {
  return typeof value === 'string' && OAUTH_PKCE_VERIFIER_PATTERN.test(value);
}

/**
 * Native/mobile clients cannot present the browser's HttpOnly state cookie.
 * The client instead sends an S256 PKCE challenge when it fetches the
 * authorize link; the server stores it under the server-minted state and later
 * verifies the client's verifier during the native code exchange. This binds
 * the callback to the client that started it even though the exchange happens
 * outside the browser cookie jar.
 */
export function oauthPkceKey(provider: string, state: string): string {
  return `${OAUTH_STATE_KEY_PREFIX}:${provider.toLowerCase()}:native:pkce:${state}`;
}

export async function storeOAuthPkceChallenge(
  redis: OAuthPkceRedis,
  provider: string,
  state: string,
  challenge: string
): Promise<void> {
  await redis.set(
    oauthPkceKey(provider, state),
    challenge,
    'EX',
    OAUTH_STATE_TTL_SECONDS
  );
}

export async function getOAuthPkceChallenge(
  redis: OAuthPkceRedis,
  provider: string,
  state: string
): Promise<string | null> {
  return (await redis.get(oauthPkceKey(provider, state))) ?? null;
}

export async function clearOAuthPkceChallenge(
  redis: OAuthPkceRedis,
  provider: string,
  state: string
): Promise<void> {
  await redis.del(oauthPkceKey(provider, state));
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
