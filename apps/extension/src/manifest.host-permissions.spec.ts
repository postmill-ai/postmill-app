import { describe, expect, it } from 'vitest';
import { buildHostPermissions } from './manifest.host-permissions';

describe('buildHostPermissions', () => {
  it('grants the backend and provider hosts', () => {
    expect(
      buildHostPermissions({
        backendUrl: 'https://api.postmill.ai',
        providerPermissions: ['*://*.skool.com/*'],
      })
    ).toEqual(['https://api.postmill.ai/*', '*://*.skool.com/*']);
  });

  it('normalizes trailing slashes and backend paths', () => {
    expect(
      buildHostPermissions({
        backendUrl: 'http://localhost:3000/api/',
      })
    ).toEqual(['http://localhost:3000/api/*']);
  });

  it('omits blank values and de-duplicates overlapping hosts', () => {
    expect(
      buildHostPermissions({
        backendUrl: ' https://api.postmill.ai/ ',
        providerPermissions: ['https://api.postmill.ai', ''],
      })
    ).toEqual(['https://api.postmill.ai/*']);
  });
});
