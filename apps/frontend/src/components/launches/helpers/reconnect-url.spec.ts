import { describe, expect, it } from 'vitest';
import { buildReconnectUrl } from './reconnect-url';

describe('buildReconnectUrl', () => {
  it('omits config for a channel on the default credential config', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'facebook',
        integrationId: 'channel-1',
      }),
    ).toBe('/integrations/social/facebook?refresh=channel-1');
  });

  it('forwards a named credential config', () => {
    expect(
      buildReconnectUrl({
        providerIdentifier: 'facebook',
        integrationId: 'channel-1',
        providerConfigId: 'config-1',
      }),
    ).toBe('/integrations/social/facebook?refresh=channel-1&config=config-1');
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
