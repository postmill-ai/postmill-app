import { describe, expect, it } from 'vitest';
import { buildOAuthState, oauthProviderFromState } from './oauth.state';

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
