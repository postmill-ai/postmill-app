/**
 * Shared abort gate for the AI Designer agents. The conductor passes its
 * per-dispatch AbortSignal to `dispatchToAgent` (third argument), which
 * forwards it to in-process handlers as their third argument (legacy direct
 * callers may still carry it in dispatch metadata); each handler checks it
 * before starting billable work — a cancelled/timed-out session must not
 * begin an LLM or image call that nobody will read.
 *
 * The thrown message MUST stay 'Cancelled': it matches raceWithTimeout's
 * rejection, which the conductor's `_dispatchAgent` promotes to
 * PipelineCancelledError — a user cancel, not a provider failure, so the
 * circuit breaker must not count it.
 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Cancelled');
  }
}

/** True when `err` is the abort/cancellation error thrown by these helpers. */
export function isCancellationError(err: unknown): boolean {
  return err instanceof Error && err.message === 'Cancelled';
}

/**
 * Race an already-started operation against an AbortSignal, rejecting with the
 * canonical `Cancelled` error as soon as the signal aborts. The underlying
 * promise is always observed so a late rejection after cancellation never
 * becomes an unhandled rejection.
 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw new Error('Cancelled');
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('Cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
