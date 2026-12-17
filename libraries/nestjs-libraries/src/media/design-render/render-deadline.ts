/**
 * Deadline plumbing for in-process renders.
 *
 * A render deadline must STOP work, not merely stop waiting for it. The
 * in-process path owns a Chromium browser (frame capture) and one or more
 * ffmpeg children; a leaked browser/child keeps consuming CPU, memory and
 * file handles after the job has been marked failed. Likewise a late success
 * leaves its private frame/output directory behind because no caller remains
 * to consume the returned paths.
 *
 * `runWithRenderDeadline` therefore hands the work an AbortSignal and fires it
 * BEFORE rejecting on timeout. Every stage (`captureFrames`, `runFfmpeg`,
 * `mergeLocalFiles`) subscribes to that signal and tears its own resources
 * down. The aborted work is awaited (bounded) before the deadline rejects, so
 * a caller's `finally` never deletes a directory while the underlying
 * operation is still writing into it.
 */

/**
 * Grace period to wait for aborted work to unwind (close Chromium, kill
 * children, remove its own temp dir) before the timeout rejection escapes.
 * Teardown is immediate in practice; this only bounds a pathological stage
 * that ignores the signal so the job still fails instead of hanging forever.
 */
export const ABORT_SETTLE_GRACE_MS = 10_000;

/** Thrown when a render exceeds its wall-clock budget. */
export class RenderTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} exceeded the ${ms}ms wall-clock timeout`);
    this.name = 'RenderTimeoutError';
  }
}

/** The error an aborted stage should reject with (the deadline reason when present). */
export function renderAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason === undefined ? 'Render aborted' : String(reason));
  err.name = 'AbortError';
  return err;
}

/** Throw the deadline/abort reason when the signal has already fired. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw renderAbortError(signal);
}

/** Resolve after `promise` settles (either way) or after `ms`, whichever comes first. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run `task` under a wall-clock deadline.
 *
 * - The task receives an AbortSignal that fires exactly once at `ms`.
 * - On timeout the signal is aborted FIRST (kill ffmpeg children / close the
 *   capture browser), then the promise rejects with `RenderTimeoutError`.
 * - Before rejecting, the aborted task is awaited for up to
 *   {@link ABORT_SETTLE_GRACE_MS} so its teardown and temp-file cleanup finish
 *   before the caller removes shared work directories — this also covers an
 *   operation that ignores the signal and settles successfully *after* the
 *   deadline.
 */
export function runWithRenderDeadline<T>(
  task: (signal: AbortSignal) => Promise<T> | T,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new RenderTimeoutError(label, ms);

  let work: Promise<T>;
  try {
    work = Promise.resolve(task(controller.signal));
  } catch (err) {
    work = Promise.reject(err);
  }

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      // Abort before rejecting: teardown starts now, not after the caller's catch.
      controller.abort(timeoutError);
      reject(timeoutError);
    }, ms);
  });

  return (async () => {
    try {
      const result = await Promise.race([work, timeout]);
      // A task that settles successfully while the abort is being dispatched
      // (its abort listener runs before the timeout rejection) can win the
      // microtask race. The deadline still owns the outcome: never let a
      // late/resolved-after-deadline result masquerade as a successful render.
      if (timedOut) throw timeoutError;
      return result;
    } catch (err) {
      if (timedOut) throw timeoutError;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        // Never let the caller delete the shared workdir / tmpdir while the
        // aborted operation is still writing into it.
        await settleWithin(work, ABORT_SETTLE_GRACE_MS);
      }
    }
  })();
}
