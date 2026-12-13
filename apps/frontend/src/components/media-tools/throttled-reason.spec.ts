import { describe, expect, it } from 'vitest';
import { isThrottlerReason, rateLimitedMessage, throttledMessage } from './throttled-reason';

describe('throttledReason', () => {
  it('recognises Nest throttle reason phrases with and without the exception prefix', () => {
    expect(isThrottlerReason('ThrottlerException: Too Many Requests')).toBe(true);
    expect(isThrottlerReason('Too Many Requests')).toBe(true);
    expect(isThrottlerReason('  throttlerexception: too many requests  ')).toBe(true);
  });

  it('does not treat a specific reason as the framework throttle phrase', () => {
    expect(isThrottlerReason('Image provider is rate limited')).toBe(false);
    expect(isThrottlerReason(undefined)).toBe(false);
    expect(isThrottlerReason({ message: 'Too Many Requests' })).toBe(false);
  });

  it('returns the localized rate-limit notice for a throttled framework body', () => {
    for (const reason of ['ThrottlerException: Too Many Requests', 'Too Many Requests']) {
      const notice = throttledMessage(429, reason);
      expect(notice).toMatch(/too many requests/i);
      expect(notice).not.toContain('ThrottlerException');
    }
    expect(throttledMessage(429, 'ThrottlerException: Too Many Requests')).toBe(
      rateLimitedMessage()
    );
  });

  it('returns null so callers keep a specific reason or their own fallback', () => {
    expect(throttledMessage(429, 'Image provider is rate limited')).toBeNull();
    expect(throttledMessage(400, 'Too Many Requests')).toBeNull();
    expect(throttledMessage(429, undefined)).toBeNull();
  });
});
