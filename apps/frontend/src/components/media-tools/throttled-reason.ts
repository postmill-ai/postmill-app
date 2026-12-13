import i18next from '@postmill-ai/react/translation/i18next';

// Nest's ThrottlerGuard body. LayoutContext.afterRequest already shows the
// user-facing rate-limit notice; rendering this framework string on top of it
// replaces the localized copy with untranslated internals.
const THROTTLER_REASON = /^(?:ThrottlerException:\s*)?Too Many Requests$/i;

export const isThrottlerReason = (reason: unknown): boolean =>
  typeof reason === 'string' && THROTTLER_REASON.test(reason.trim());

/** The shared user-facing copy for a throttled response. */
export const rateLimitedMessage = (): string =>
  i18next.t(
    'rate_limited',
    'Too many requests. Please slow down and try again in a moment.'
  );

/**
 * Returns the shared rate-limit notice when a 429 carries only Nest's framework
 * throttle reason; otherwise null so the caller keeps its specific reason (or
 * its own translated fallback).
 */
export const throttledMessage = (status: number, reason: unknown): string | null =>
  status === 429 && isThrottlerReason(reason) ? rateLimitedMessage() : null;
