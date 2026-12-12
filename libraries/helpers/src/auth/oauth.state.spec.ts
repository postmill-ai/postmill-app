import { describe, expect, it, vi } from 'vitest';
import {
  buildOAuthState,
  claimOAuthState,
  OAUTH_STATE_TTL_SECONDS,
  oauthProviderFromState,
  oauthStateKey,
  parseOAuthState,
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
