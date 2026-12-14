import { describe, expect, it } from 'vitest';
import { CORS_EXPOSED_HEADERS } from './cors.config';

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
