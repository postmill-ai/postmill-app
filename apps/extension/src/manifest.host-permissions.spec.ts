import { describe, expect, it } from 'vitest';
import { buildHostPermissions } from './manifest.host-permissions';

describe('buildHostPermissions', () => {
  it('grants the frontend, backend, and provider hosts', () => {
    expect(
      buildHostPermissions({
        frontendUrl: 'https://app.postmill.ai',
        backendUrl: 'https://api.postmill.ai',
        providerPermissions: ['*://*.skool.com/*'],
      })
    ).toEqual([
      'https://app.postmill.ai/*',
      'https://api.postmill.ai/*',
      '*://*.skool.com/*',
    ]);
  });

  it('normalizes trailing slashes and backend paths', () => {
    expect(
      buildHostPermissions({
        frontendUrl: 'https://app.postmill.ai/',
        backendUrl: 'http://localhost:3000/api/',
      })
    ).toEqual(['https://app.postmill.ai/*', 'http://localhost:3000/api/*']);
  });

  it('omits blank values and de-duplicates overlapping hosts', () => {
    expect(
      buildHostPermissions({
        frontendUrl: ' https://app.postmill.ai/ ',
        backendUrl: 'https://app.postmill.ai',
        providerPermissions: [''],
      })
    ).toEqual(['https://app.postmill.ai/*']);
  });
});
