import { describe, expect, it, vi } from 'vitest';
import {
  buildOAuthState,
  claimOAuthState,
  clearOAuthPkceChallenge,
  getOAuthPkceChallenge,
  isValidOAuthPkceChallenge,
  isValidOAuthPkceVerifier,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_LENGTH,
  OAUTH_STATE_TTL_SECONDS,
  oauthPkceKey,
  oauthProviderFromState,
  oauthStateFromAuthorizeUrl,
  oauthStateKey,
  oauthStateMatchesCookie,
  parseOAuthState,
  requiresBrowserBoundOAuthState,
  storeOAuthPkceChallenge,
  storeOAuthState,
} from './oauth.state';

function makeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: vi.fn(async (key: string, value: string, ..._args: unknown[]) => {
      store.set(key, value);
      return 'OK';
    }),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    del: vi.fn(async (key: string) => {
      const existed = store.delete(key);
      return existed ? 1 : 0;
    }),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
  };
}

describe('oauth state provider tag', () => {
  it('round-trips a provider through the state value', () => {
    const state = buildOAuthState('GENERIC', 'nonce-1');

    expect(state).toBe('postmill:generic:nonce-1');
    expect(oauthProviderFromState(state)).toBe('GENERIC');
  });

  it('uppercases the provider it extracts', () => {
    expect(oauthProviderFromState('postmill:github:abc_DEF-123')).toBe(
      'GITHUB'
    );
  });

  it.each([
    undefined,
    null,
    '',
    'login.abcdefghijklmnop',
    'login',
    'state-1',
    'postmill:github',
    'postmill:github:nonce:extra',
    'postmill::nonce',
    'other:github:nonce',
    'postmill:git hub:nonce',
  ])('returns null for a state it did not issue: %s', (state) => {
    expect(oauthProviderFromState(state)).toBeNull();
  });
});

describe('parseOAuthState', () => {
  it('splits a fully-formed state into provider and nonce', () => {
    expect(parseOAuthState('postmill:github:abcdefghijklmnop')).toEqual({
      provider: 'GITHUB',
      nonce: 'abcdefghijklmnop',
    });
  });

  it.each([
    undefined,
    null,
    '',
    'legacy-state',
    'postmill:github',
    'postmill:github:short',
    'postmill::abcdefghijklmnop',
    `other:github:${'a'.repeat(16)}`,
    `postmill:git hub:${'a'.repeat(16)}`,
  ])('rejects a state that is not a minted tag: %s', (state) => {
    expect(parseOAuthState(state)).toBeNull();
  });
});

describe('browser binding for OAuth login state', () => {
  it('names the HttpOnly state cookie', () => {
    expect(OAUTH_STATE_COOKIE).toBe('postmill_oauth_state');
  });

  it.each([
    'APPLE',
    'FACEBOOK',
    'GENERIC',
    'GITHUB',
    'GOOGLE',
    'LINKEDIN',
    'X',
    'google',
  ])('requires browser binding for %s', (provider) => {
    expect(requiresBrowserBoundOAuthState(provider)).toBe(true);
  });

  it.each([undefined, null, '', 'LOCAL', 'FARCASTER', 'WALLET'])(
    'does not require an OAuth state cookie for %s',
    (provider) => {
      expect(requiresBrowserBoundOAuthState(provider)).toBe(false);
    }
  );

  it('reads the state from an authorize URL', () => {
    expect(
      oauthStateFromAuthorizeUrl(
        'https://idp.example.com/authorize?client_id=x&state=postmill%3Agithub%3Aabcdefghijklmnop'
      )
    ).toBe('postmill:github:abcdefghijklmnop');
  });

  it.each(['not-a-url', 'https://idp.example.com/authorize?client_id=x'])(
    'returns null when the URL has no state: %s',
    (link) => {
      expect(oauthStateFromAuthorizeUrl(link)).toBeNull();
    }
  );

  it('matches only the exact state issued to this browser', () => {
    const state = 'postmill:github:abcdefghijklmnop';

    expect(oauthStateMatchesCookie(state, state)).toBe(true);
    expect(oauthStateMatchesCookie(state, `${state}x`)).toBe(false);
    expect(oauthStateMatchesCookie(state, state.slice(0, -1))).toBe(false);
    expect(oauthStateMatchesCookie(state, 'postmill:github:zyxwvutsrqponmlk')).toBe(
      false
    );
  });

  it.each([
    [undefined, undefined],
    [undefined, 'postmill:github:abcdefghijklmnop'],
    ['postmill:github:abcdefghijklmnop', undefined],
    ['', ''],
    ['postmill:github:abcdefghijklmnop', ''],
  ])('fails closed for missing state (%s) or cookie (%s)', (state, cookie) => {
    expect(oauthStateMatchesCookie(state, cookie)).toBe(false);
  });

  it('rejects non-string state or cookie values (array parameter tampering)', () => {
    const state = 'postmill:github:abcdefghijklmnop';

    expect(oauthStateMatchesCookie([state, state], state)).toBe(false);
    expect(oauthStateMatchesCookie(state, [state, state])).toBe(false);
    expect(oauthStateMatchesCookie(['a', 'b'], ['a', 'b'])).toBe(false);
    expect(oauthStateMatchesCookie(123, '123')).toBe(false);
    expect(oauthStateMatchesCookie(null, null)).toBe(false);
  });

  it('rejects over-long states before the constant-time loop', () => {
    const maxLengthState = 'a'.repeat(OAUTH_STATE_MAX_LENGTH);
    const overLongState = 'a'.repeat(OAUTH_STATE_MAX_LENGTH + 1);

    expect(oauthStateMatchesCookie(maxLengthState, maxLengthState)).toBe(true);
    expect(oauthStateMatchesCookie(overLongState, overLongState)).toBe(false);
  });
});

describe('one-time login state store', () => {
  it('keys the nonce per provider and expires it with the 600-second TTL', async () => {
    const redis = makeRedis();

    await storeOAuthState(redis, 'GENERIC', 'abcdefghijklmnop');

    expect(OAUTH_STATE_TTL_SECONDS).toBe(600);
    expect(oauthStateKey('GENERIC', 'abcdefghijklmnop')).toBe(
      'login:generic:sso:state:abcdefghijklmnop'
    );
    expect(redis.set).toHaveBeenCalledWith(
      'login:generic:sso:state:abcdefghijklmnop',
      '1',
      'EX',
      600
    );
  });

  it('claims a nonce once and rejects a replay', async () => {
    const redis = makeRedis();
    await storeOAuthState(redis, 'GITHUB', 'abcdefghijklmnop');

    await expect(
      claimOAuthState(redis, 'GITHUB', 'abcdefghijklmnop')
    ).resolves.toBe(true);
    await expect(
      claimOAuthState(redis, 'GITHUB', 'abcdefghijklmnop')
    ).resolves.toBe(false);
    expect(redis.getdel).toHaveBeenCalledTimes(2);
  });

  it('does not let the other provider redeem the nonce', async () => {
    const redis = makeRedis();
    await storeOAuthState(redis, 'GITHUB', 'abcdefghijklmnop');

    await expect(
      claimOAuthState(redis, 'GENERIC', 'abcdefghijklmnop')
    ).resolves.toBe(false);
  });
});

describe('native OAuth PKCE store', () => {
  const state = 'postmill:google:abcdefghijklmnop';
  const challenge = 'a'.repeat(43);

  it('validates PKCE challenge and verifier shapes', () => {
    expect(isValidOAuthPkceChallenge(challenge)).toBe(true);
    expect(isValidOAuthPkceChallenge('short')).toBe(false);
    expect(isValidOAuthPkceVerifier('a'.repeat(43))).toBe(true);
    expect(isValidOAuthPkceVerifier('a'.repeat(128))).toBe(true);
    expect(isValidOAuthPkceVerifier('a'.repeat(42))).toBe(false);
    expect(isValidOAuthPkceVerifier('a'.repeat(129))).toBe(false);
    expect(isValidOAuthPkceVerifier('not valid!')).toBe(false);
  });

  it('stores the challenge under the provider state with the login TTL', async () => {
    const redis = makeRedis();

    await storeOAuthPkceChallenge(redis, 'GOOGLE', state, challenge);

    expect(oauthPkceKey('GOOGLE', state)).toBe(
      `login:google:native:pkce:${state}`
    );
    expect(redis.set).toHaveBeenCalledWith(
      oauthPkceKey('GOOGLE', state),
      challenge,
      'EX',
      OAUTH_STATE_TTL_SECONDS
    );
    await expect(getOAuthPkceChallenge(redis, 'GOOGLE', state)).resolves.toBe(
      challenge
    );
    await expect(getOAuthPkceChallenge(redis, 'GITHUB', state)).resolves.toBeNull();
  });

  it('clears a challenge once the native exchange completes', async () => {
    const redis = makeRedis();
    await storeOAuthPkceChallenge(redis, 'GOOGLE', state, challenge);

    await clearOAuthPkceChallenge(redis, 'GOOGLE', state);

    await expect(getOAuthPkceChallenge(redis, 'GOOGLE', state)).resolves.toBeNull();
  });
});
