// Provider identity for the shared OAuth login callback.
//
// GitHub and generic OIDC both return the browser to `${FRONTEND_URL}/settings`
// and the callback path itself carries no provider identity. `state` is the one
// value both providers echo back verbatim, so tag it with the login provider
// that minted the authorize URL. The signed-out frontend proxy reads it to
// choose the adapter for the code exchange; the adapters also reject a state
// tagged for the other provider. This keeps DB-only generic OIDC and a
// simultaneous GitHub config working without depending on env flags.

const OAUTH_STATE_PREFIX = 'postmill';

/** Build the `state` value sent with a GitHub / generic OIDC authorize URL. */
export function buildOAuthState(provider: string, nonce: string): string {
  return `${OAUTH_STATE_PREFIX}:${provider.toLowerCase()}:${nonce}`;
}

/**
 * Provider that minted a tagged `state`, uppercased, or null when the state is
 * absent or was not issued by Postmill (e.g. channel callbacks' `login.<nonce>`
 * or a provider that omitted the value).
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
