import { describe, expect, it } from 'vitest';
import { getSocialProviderDisplayName } from './provider-display-name';

describe('getSocialProviderDisplayName', () => {
  it.each([
    {
      identifier: 'instagram',
      name: 'Instagram\n(Facebook Business)',
    },
    {
      identifier: 'instagram-standalone',
      name: 'Instagram\n(Standalone)',
    },
  ])('normalizes $identifier to the shared platform name', ({ identifier, name }) => {
    expect(getSocialProviderDisplayName({ name }, identifier)).toBe('Instagram');
  });

  it.each([
    { provider: undefined, name: undefined },
    { provider: { name: '' }, name: '' },
    { provider: { name: '   \n(Standalone)' }, name: '   \n(Standalone)' },
  ])('falls back to the identifier for a missing or blank provider name', ({ provider }) => {
    expect(
      getSocialProviderDisplayName(provider, 'instagram-standalone'),
    ).toBe('instagram-standalone');
  });
});
