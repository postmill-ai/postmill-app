import { describe, expect, it } from 'vitest';
import { CORS_EXPOSED_HEADERS, getCorsOrigins } from './cors.config';

describe('CORS_EXPOSED_HEADERS', () => {
  it('exposes Retry-After to browser clients', () => {
    expect(CORS_EXPOSED_HEADERS).toContain('retry-after');
  });

  it('exposes Logout so cross-origin session expiry can sign the user out', () => {
    expect(CORS_EXPOSED_HEADERS).toContain('logout');
  });

  it('preserves the existing exposed headers', () => {
    expect(CORS_EXPOSED_HEADERS).toEqual([
      'reload',
      'onboarding',
      'activate',
      'logout',
      'retry-after',
      'x-copilotkit-runtime-client-gql-version',
    ]);
  });
});

describe('getCorsOrigins', () => {
  it('allows the configured Chrome extension origin', () => {
    const origins = getCorsOrigins({
      FRONTEND_URL: 'https://app.postmill.ai',
      MAIN_URL: 'https://postmill.ai',
      EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
    });

    expect(origins).toEqual([
      'https://app.postmill.ai',
      'http://localhost:6274',
      'https://postmill.ai',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    ]);
  });

  it('accepts a full chrome-extension origin from EXTENSION_ID', () => {
    expect(
      getCorsOrigins({
        EXTENSION_ID: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      })
    ).toEqual([
      'http://localhost:6274',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    ]);
  });

  it('omits the extension origin when EXTENSION_ID is unset', () => {
    expect(getCorsOrigins({ FRONTEND_URL: 'https://app.postmill.ai' })).toEqual([
      'https://app.postmill.ai',
      'http://localhost:6274',
    ]);
  });
});
