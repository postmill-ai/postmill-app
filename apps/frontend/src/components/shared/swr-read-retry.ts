/**
 * SWR retry policy for list/read loaders.
 *
 * The shared fetch returns 4xx/5xx responses instead of throwing, and the app
 * handles some of them before the caller sees the response (the 402 payment
 * dialog in layout.context.tsx). Retrying a final 4xx refusal only repeats those
 * side effects — a dismissed 402 paywall re-opens on every backoff — and cannot
 * succeed, so it is skipped. 5xx and errors without a status (network failures)
 * stay retryable, as do 408 and 429, which are transient despite being 4xx.
 *
 * Use as `shouldRetryOnError` on the hook; it overrides the app-wide
 * `errorRetryCount: 3` default only for the errors it rejects.
 */
export const shouldRetryReadError = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== 'number') return true;
  return status >= 500 || status === 408 || status === 429;
};
