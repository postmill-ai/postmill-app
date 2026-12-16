import { describe, expect, it } from 'vitest';

import {
  canConnectFromAddChannel,
  canInviteFromAddChannel,
  getSettingsOnlyChannels,
  type AddChannelProvider,
} from './add-channel-visibility';

const provider = (
  overrides: Partial<AddChannelProvider> & Pick<AddChannelProvider, 'identifier'>
): AddChannelProvider => ({
  name: overrides.identifier,
  isExternal: false,
  isWeb3: false,
  isChromeExtension: false,
  ...overrides,
});

describe('Add Channel provider visibility', () => {
  it('hides token-auth channels with no Add Channel flow (LINE)', () => {
    const line = provider({ identifier: 'line', authType: 'token' });

    expect(canConnectFromAddChannel(line)).toBe(false);
    expect(getSettingsOnlyChannels([line])).toEqual([line]);
  });

  it('keeps token-auth channels that have their own Add Channel flow', () => {
    const telegram = provider({
      identifier: 'telegram',
      authType: 'token',
      isWeb3: true,
    });

    expect(canConnectFromAddChannel(telegram)).toBe(true);
    expect(getSettingsOnlyChannels([telegram])).toEqual([]);
  });

  it('keeps OAuth, direct, external, extension and custom-field providers', () => {
    const providers = [
      provider({ identifier: 'x', authType: 'oauth1' }),
      provider({ identifier: 'bluesky', authType: 'direct' }),
      provider({ identifier: 'akkoma', authType: 'direct', isExternal: true }),
      provider({ identifier: 'skool', authType: 'direct', isChromeExtension: true }),
      provider({
        identifier: 'discourse',
        authType: 'direct',
        customFields: [{ key: 'baseUrl' }],
      }),
      provider({ identifier: 'legacy-oauth', authType: null }),
    ];

    expect(getSettingsOnlyChannels(providers)).toEqual([]);
    expect(providers.every(canConnectFromAddChannel)).toBe(true);
  });

  it('never offers invite links for settings-only token channels', () => {
    expect(
      canInviteFromAddChannel(provider({ identifier: 'line', authType: 'token' }))
    ).toBe(false);
  });

  it('offers invite links only for OAuth-style channels', () => {
    expect(
      canInviteFromAddChannel(provider({ identifier: 'x', authType: 'oauth1' }))
    ).toBe(true);
    expect(
      canInviteFromAddChannel(
        provider({ identifier: 'akkoma', authType: 'oauth2', isExternal: true })
      )
    ).toBe(false);
    expect(
      canInviteFromAddChannel(
        provider({ identifier: 'telegram', authType: 'token', isWeb3: true })
      )
    ).toBe(false);
  });
});
