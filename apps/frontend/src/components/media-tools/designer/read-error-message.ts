import i18next from '@postmill-ai/react/translation/i18next';
import {
  AI_BUDGET_EXCEEDED_FALLBACK,
  AI_BUDGET_EXCEEDED_KEY,
} from '@postmill-ai/frontend/components/media-tools/budget-error';

/**
 * Read the real failure reason out of a non-OK API response.
 *
 * The media endpoints answer 409 with `{ error, category }` (the
 * DefaultNotConfiguredError envelope) and Nest's validation/billing layers
 * answer 400/402 with `message` — a plain string, or a string[] from the
 * global validation pipe. Nest's standard error body ALSO carries
 * `error: 'Bad Request'` (the generic HTTP reason phrase) next to the
 * specific `message`, so when both exist the specific one wins regardless of
 * which field holds it. Falls back to the caller's generic text when the
 * body carries nothing usable (or isn't JSON).
 */

// HTTP reason phrases Nest puts in `error` (or `message`) — never informative.
const GENERIC_REASONS = new Set(
  [
    'Bad Request',
    'Unauthorized',
    'Forbidden',
    'Not Found',
    'Method Not Allowed',
    'Not Acceptable',
    'Request Timeout',
    'Conflict',
    'Gone',
    'Payload Too Large',
    'Unsupported Media Type',
    'Unprocessable Entity',
    'Too Many Requests',
    'Internal Server Error',
    'Bad Gateway',
    'Service Unavailable',
    'Gateway Timeout',
  ].map((reason) => reason.toLowerCase())
);

// Nest's default 500 body uses sentence case ("Internal server error"), so the
// reason phrase comparison must be case-insensitive.
const isGenericReason = (value: string) => GENERIC_REASONS.has(value.toLowerCase());

// Nest's ThrottlerGuard body, with or without the exception class prefix. It is
// framework internals, never a user-facing reason: the shared response handler
// already shows the localized rate-limit notice, so echoing this text replaces
// that notice with untranslated internals.
const THROTTLER_REASON = /^(?:ThrottlerException:\s*)?Too Many Requests$/i;

export interface ErrorEnvelope {
  /** Human-readable reason, same precedence as {@link readErrorMessage}. */
  message: string;
  /** Machine-readable code from the body's `error` field, when it is a string. */
  code: string;
}

export async function readErrorEnvelope(
  res: Response,
  fallback: string
): Promise<ErrorEnvelope> {
  try {
    const body = await res.json();
    const message = (() => {
      const m = body?.message;
      if (typeof m === 'string' && m) return m;
      if (Array.isArray(m)) {
        const joined = m
          .filter((x): x is string => typeof x === 'string')
          .join(' ');
        if (joined) return joined;
      }
      return null;
    })();
    const error =
      typeof body?.error === 'string' && body.error ? body.error : null;
    const code = error ?? '';
    const reason =
      message && error
        ? isGenericReason(message) && !isGenericReason(error)
          ? error
          : message
        : message || error;
    // AI budget refusals reuse 429 but carry a raw reason code; the global
    // handler suppresses its rate-limit toast for these, so never surface the
    // internal code verbatim from here.
    if (
      error === 'BudgetExceeded' ||
      message === 'org_budget_exceeded' ||
      message === 'provider_budget_exceeded'
    ) {
      return {
        message: i18next.t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
        code,
      };
    }
    const throttled = res.status === 429 || body?.statusCode === 429;
    if (throttled && reason && THROTTLER_REASON.test(reason.trim())) {
      return {
        message: i18next.t(
          'rate_limited',
          'Too many requests. Please slow down and try again in a moment.'
        ),
        code,
      };
    }
    return {
      message: reason && !isGenericReason(reason) ? reason : fallback,
      code,
    };
  } catch {
    return { message: fallback, code: '' };
  }
}

export async function readErrorMessage(
  res: Response,
  fallback: string
): Promise<string> {
  return (await readErrorEnvelope(res, fallback)).message;
}
