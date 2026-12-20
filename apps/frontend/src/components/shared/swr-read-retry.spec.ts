import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

const withStatus = (status: number) => Object.assign(new Error('failed'), { status });

describe('shouldRetryReadError', () => {
  it('does not retry final 4xx refusals', () => {
    for (const status of [400, 401, 402, 403, 404, 409, 410, 422]) {
      expect(shouldRetryReadError(withStatus(status))).toBe(false);
    }
  });

  it('keeps transient 4xx responses retryable', () => {
    expect(shouldRetryReadError(withStatus(408))).toBe(true);
    expect(shouldRetryReadError(withStatus(429))).toBe(true);
  });

  it('keeps 5xx responses and untagged errors retryable', () => {
    expect(shouldRetryReadError(withStatus(500))).toBe(true);
    expect(shouldRetryReadError(withStatus(502))).toBe(true);
    expect(shouldRetryReadError(withStatus(503))).toBe(true);
    expect(shouldRetryReadError(new TypeError('Failed to fetch'))).toBe(true);
    expect(shouldRetryReadError(undefined)).toBe(true);
  });
});
