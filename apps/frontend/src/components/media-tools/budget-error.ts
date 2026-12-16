/** Shared copy for an AI budget refusal (HTTP 429 `BudgetExceeded`). */
export const AI_BUDGET_EXCEEDED_KEY = 'ai_budget_exceeded';
export const AI_BUDGET_EXCEEDED_FALLBACK =
  'AI budget exceeded — contact your admin to increase limits.';

/**
 * A budget refusal reuses the 429 status the throttler uses, so callers must
 * match on the body's error tag — otherwise a capped org would be told to slow
 * down (or, worse, handed a provider-balance message that does not apply).
 */
export function isBudgetExceededBody(body: unknown): boolean {
  return (
    !!body &&
    typeof body === 'object' &&
    (body as { error?: unknown }).error === 'BudgetExceeded'
  );
}

/**
 * Clone a failed response and decide whether it is a budget refusal. Callers
 * that use this must not have consumed the body yet.
 */
export async function isBudgetExceededResponse(res: Response): Promise<boolean> {
  if (res.status !== 429) return false;
  const body = await res.clone().json().catch(() => null);
  return isBudgetExceededBody(body);
}
