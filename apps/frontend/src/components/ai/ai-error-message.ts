import { providerErrorFromBody } from '@postmill-ai/frontend/components/ai/provider-error';

// The backend answers AI refusals with a typed body — `{ error, message }` —
// where `error` names the refusal (BudgetExceeded, …) and `message` is the raw
// reason code. UI surfaces should show the friendly copy for the type, never
// the code itself. Shared so every surface (inline panels, banners, toasts)
// resolves the same body to the same sentence.

export type Translate = (
  key: string,
  fallback: string,
  params?: Record<string, unknown>
) => string;

interface Copy {
  key: string;
  fallback: string;
}

export const AI_ERROR_COPY: Record<string, Copy> = {
  BudgetExceeded: {
    key: 'ai_budget_exceeded_message',
    fallback:
      "Your organization's AI budget cap has been reached. Adjust it in Settings → AI → LLM Providers.",
  },
  GuardrailViolation: {
    key: 'ai_guardrail_violation_message',
    fallback: 'This request was blocked by a content policy',
  },
  CapabilityNotAvailable: {
    key: 'ai_capability_not_available_message',
    fallback: "Image generation isn't available on the current AI provider",
  },
};

const AI_ERROR_DEFAULT: Copy = {
  key: 'ai_error_default',
  fallback: 'An AI error occurred',
};

// Older routes put the budget reason on `message` with no typed `error` tag
// (POST /ai/media answered 500 `{ message: 'org_budget_exceeded' }` before
// KAN-1660). It is the same refusal, so it gets the same copy.
const BUDGET_REASON_CODES = new Set([
  'org_budget_exceeded',
  'provider_budget_exceeded',
]);

function messageOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (Array.isArray(value)) {
    const joined = value.filter((v) => typeof v === 'string').join(', ');
    return joined || undefined;
  }
  return undefined;
}

// Is this response body an AI budget refusal (an organization-state answer)
// rather than request throttling, even though both arrive as HTTP 429?
export function isBudgetRefusal(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  return (
    record.error === 'BudgetExceeded' ||
    BUDGET_REASON_CODES.has(messageOf(record.message) ?? '')
  );
}

// Best human-readable sentence for an AI error body (or bare string): friendly
// copy for a known refusal type, the provider's own message for an upstream
// failure, otherwise the server message, else the caller's fallback.
export function aiErrorMessage(
  t: Translate,
  error: unknown,
  fallbackKey = AI_ERROR_DEFAULT.key,
  fallback = AI_ERROR_DEFAULT.fallback
): string {
  const fallbackCopy = () =>
    fallbackKey === AI_ERROR_DEFAULT.key && fallback === AI_ERROR_DEFAULT.fallback
      ? t(AI_ERROR_DEFAULT.key, AI_ERROR_DEFAULT.fallback)
      : t(fallbackKey, fallback);

  if (typeof error === 'string') {
    return BUDGET_REASON_CODES.has(error)
      ? t(AI_ERROR_COPY.BudgetExceeded.key, AI_ERROR_COPY.BudgetExceeded.fallback)
      : error || fallbackCopy();
  }
  if (!error || typeof error !== 'object') {
    return fallbackCopy();
  }

  const providerError = providerErrorFromBody(error);
  if (providerError) return providerError.message;

  const record = error as Record<string, unknown>;
  const type = typeof record.error === 'string' ? record.error : undefined;
  const message = messageOf(record.message);

  const copy =
    (type && AI_ERROR_COPY[type]) ??
    (message && BUDGET_REASON_CODES.has(message)
      ? AI_ERROR_COPY.BudgetExceeded
      : undefined);
  if (copy) return t(copy.key, copy.fallback);

  return message || fallbackCopy();
}
