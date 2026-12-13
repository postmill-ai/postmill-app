'use client';
import { storageGet, storageSet } from '@postmill-ai/frontend/lib/safe-storage';

import { FC, useEffect } from 'react';

// Stale-chunk recovery: after a frontend deploy, already-open sessions hold
// references to chunks that no longer exist on the server (buildId rotated) —
// dynamic imports then fail with ChunkLoadError / "Loading chunk … failed" and
// the page breaks until a manual reload. Detect that specific failure and
// reload once per session (sessionStorage guard prevents a reload loop if the
// failure persists for another reason).
const RELOAD_FLAG = 'chunk-reload-attempted';

const isChunkError = (value: unknown): boolean => {
  // A rejected dynamic import arrives as a PromiseRejectionEvent with the
  // Error in `.reason`; a runtime failure arrives as an ErrorEvent with the
  // Error in `.error` (or only a message). Playwright/browser shims may pass
  // the Error itself.
  const nested =
    (value as { reason?: unknown })?.reason ??
    (value as { error?: unknown })?.error;
  const err =
    value instanceof Error
      ? value
      : nested instanceof Error
        ? nested
        : typeof (value as { message?: unknown })?.message === 'string'
          ? new Error((value as { message: string }).message)
          : null;
  if (!err) return false;
  return (
    err.name === 'ChunkLoadError' ||
    /Loading chunk [\w-]+ failed/i.test(err.message)
  );
};

export const ChunkErrorRecovery: FC = () => {
  useEffect(() => {
    const handler = (event: Event): void => {
      if (!isChunkError(event)) return;
      if (storageGet('session', RELOAD_FLAG)) return;
      storageSet('session', RELOAD_FLAG, '1');
      // If the guard could not be persisted (storage blocked or quota full) a
      // reload would repeat on every load of the same failing chunk. Leave the
      // page to its error boundary instead of looping.
      if (!storageGet('session', RELOAD_FLAG)) return;
      window.location.reload();
    };
    window.addEventListener('error', handler);
    window.addEventListener('unhandledrejection', handler);
    return () => {
      window.removeEventListener('error', handler);
      window.removeEventListener('unhandledrejection', handler);
    };
  }, []);

  return null;
};
