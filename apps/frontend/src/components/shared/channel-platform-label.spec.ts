import { describe, expect, it } from 'vitest';
import { getChannelPlatformName } from './channel-platform-label';

describe('getChannelPlatformName', () => {
  it.each(['instagram', 'instagram-standalone'])(
    'uses providerName for %s',
    (identifier) => {
      expect(
        getChannelPlatformName({ identifier, providerName: ' Instagram ' }),
      ).toBe('Instagram');
    },
  );

  it('capitalizes the base identifier when providerName is missing or blank', () => {
    expect(
      getChannelPlatformName({ identifier: 'instagram-standalone' }),
    ).toBe('Instagram');
    expect(
      getChannelPlatformName({
        identifier: 'instagram-standalone',
        providerName: '   ',
      }),
    ).toBe('Instagram');
  });
});
