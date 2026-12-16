import { describe, expect, it } from 'vitest';
import {
  CHANNEL_SETTINGS_PATH,
  buildReconnectUrl,
  resolveReconnectAction,
  usesCredentialForm,
} from './reconnect-url';

describe('buildReconnectUrl', () => {
  it('builds the OAuth reconnect URL for the existing channel', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'linkedin-page',
        integrationId: 'channel 1',
      })
    ).toBe('/integrations/social/linkedin-page?refresh=channel%201');
  });

  it('forwards the channel credential config when present', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'linkedin-page',
        integrationId: 'channel-1',
        providerConfigId: 'config-1',
      })
    ).toBe('/integrations/social/linkedin-page?refresh=channel-1&config=config-1');
  });

  it('encodes the provider identifier', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'name with/slash',
        integrationId: 'channel-1',
      })
    ).toBe('/integrations/social/name%20with%2Fslash?refresh=channel-1');
  });

  it('encodes every path and query segment', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'linkedin page',
        integrationId: 'channel 1',
        providerConfigId: 'config 1',
      }),
    ).toBe(
      '/integrations/social/linkedin%20page?refresh=channel%201&config=config%201',
    );
  });
});

describe('usesCredentialForm', () => {
  it('is true when the provider exposes custom fields', () => {
    expect(usesCredentialForm({ customFields: [{ key: 'password' }] })).toBe(true);
  });

  it('is true when the channel is flagged as custom fields', () => {
    expect(usesCredentialForm({ isCustomFields: true })).toBe(true);
  });

  it('is false for OAuth-only channels', () => {
    expect(usesCredentialForm({ customFields: false, isCustomFields: false })).toBe(false);
  });
});

describe('resolveReconnectAction', () => {
  it('sends custom-field channels to channel settings instead of OAuth', () => {
    expect(
      resolveReconnectAction({
        providerIdentifier: 'bluesky',
        integrationId: 'channel-1',
        customFields: [{ key: 'password' }],
      })
    ).toEqual({ kind: 'settings', path: CHANNEL_SETTINGS_PATH });
  });

  it('starts OAuth for standard channels', () => {
    expect(
      resolveReconnectAction({
        providerIdentifier: 'linkedin-page',
        integrationId: 'channel-1',
      })
    ).toEqual({
      kind: 'oauth',
      url: '/integrations/social/linkedin-page?refresh=channel-1',
    });
  });
});
