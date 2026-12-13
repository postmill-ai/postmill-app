import { describe, expect, it } from 'vitest';
import { CORS_EXPOSED_HEADERS } from './cors.config';

describe('CORS_EXPOSED_HEADERS', () => {
  it('exposes Retry-After to browser clients', () => {
    expect(CORS_EXPOSED_HEADERS).toContain('retry-after');
  });

  it('preserves the existing exposed headers', () => {
    expect(CORS_EXPOSED_HEADERS).toEqual([
      'reload',
      'onboarding',
      'activate',
      'retry-after',
      'x-copilotkit-runtime-client-gql-version',
    ]);
  });
});
