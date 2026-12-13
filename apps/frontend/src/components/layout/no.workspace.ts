'use client';

/**
 * Helpers for the 403 `NO_WORKSPACE` redirect.
 *
 * `afterRequest` treats `NO_WORKSPACE` as a session-level refusal and sends the
 * tab to /no-workspace immediately. A `/files/save-media` batch is the awkward
 * case: the endpoint persists one File row per call, so several rows can land
 * before a later call in the same batch is refused. The redirect does not wait
 * for the uploader, and a transient toast cannot survive the unload, so those
 * rows used to end up as passive entries in the Files library.
 *
 * A save batch registers itself here and records each row as soon as its call
 * returns. `navigateToNoWorkspace` flushes every unfinished batch into
 * sessionStorage before navigating, and /no-workspace renders that handoff as a
 * persistent notice. Batches that finish with the workspace intact discard
 * themselves, so a normal upload can never leave a stale notice behind.
 */

/** Session key holding the rows saved just before the redirect. */
export const NO_WORKSPACE_SAVED_MEDIA_KEY = 'files:no-workspace-saved-media';

/** Keep the notice short even when a large batch persisted. */
const MAX_NOTICE_FILE_NAMES = 12;

export type NoWorkspaceSavedMediaNotice = {
  count: number;
  names: string[];
};

type PendingMediaSaveBatch = {
  count: number;
  names: string[];
  flushed: boolean;
};

/**
 * Batches that are still settling. Module scope: the uploader outlives any one
 * render, and `afterRequest` is rebuilt whenever its deps change.
 */
const pendingMediaSaveBatches = new Set<PendingMediaSaveBatch>();

export type NoWorkspaceMediaSaveBatch = {
  /** Record one row that this batch persisted, naming it for the notice. */
  recordSaved(name?: string | null): void;
  /** Finish with the workspace intact: drop the count instead of reporting it. */
  settle(): void;
};

/**
 * Track a `/files/save-media` batch so rows that persisted before a redirect
 * are not lost. Call `settle()` when the batch completes normally.
 */
export function beginNoWorkspaceMediaSaveBatch(): NoWorkspaceMediaSaveBatch {
  const entry: PendingMediaSaveBatch = {
    count: 0,
    names: [],
    flushed: false,
  };
  pendingMediaSaveBatches.add(entry);

  return {
    recordSaved(name?: string | null) {
      if (entry.flushed) {
        return;
      }
      entry.count += 1;
      if (typeof name === 'string' && name.trim()) {
        entry.names.push(name.trim());
      }
    },
    settle() {
      pendingMediaSaveBatches.delete(entry);
    },
  };
}

function isNoticeName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Move every unfinished batch's saved rows into the session notice. Returns the
 * number of rows handed off. Called at the redirect chokepoint so a batch that
 * never settles (its continuation never runs) is still reported.
 */
export function flushNoWorkspaceSavedMedia(): number {
  let count = 0;
  const names: string[] = [];

  for (const entry of pendingMediaSaveBatches) {
    if (!entry.flushed) {
      count += entry.count;
      names.push(...entry.names);
      entry.flushed = true;
    }
  }
  pendingMediaSaveBatches.clear();

  if (count > 0) {
    stashNoWorkspaceSavedMedia({ count, names });
  }
  return count;
}

/**
 * Remember rows that persisted before a NO_WORKSPACE redirect. Counts and names
 * merge so an overlapping batch cannot hide what the other one saved.
 */
export function stashNoWorkspaceSavedMedia(
  notice: { count: number; names?: string[] }
): void {
  if (
    typeof window === 'undefined' ||
    !Number.isFinite(notice.count) ||
    notice.count <= 0
  ) {
    return;
  }
  try {
    const existing = readNoWorkspaceSavedMedia();
    const merged = {
      count: (existing?.count ?? 0) + Math.floor(notice.count),
      names: Array.from(
        new Set([...(existing?.names ?? []), ...(notice.names ?? [])])
      ).slice(0, MAX_NOTICE_FILE_NAMES),
    };
    window.sessionStorage.setItem(
      NO_WORKSPACE_SAVED_MEDIA_KEY,
      JSON.stringify(merged)
    );
  } catch {
    // Storage can be unavailable (private mode, disabled cookies). The redirect
    // still happens; it just carries no saved-file notice.
  }
}

/** Read the pending saved-media handoff, if any. */
export function readNoWorkspaceSavedMedia(): NoWorkspaceSavedMediaNotice | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<NoWorkspaceSavedMediaNotice> | null;
    if (!parsed || typeof parsed.count !== 'number' || parsed.count <= 0) {
      return null;
    }
    return {
      count: Math.floor(parsed.count),
      names: Array.isArray(parsed.names) ? parsed.names.filter(isNoticeName) : [],
    };
  } catch {
    return null;
  }
}

/** Drop the handoff when the user leaves /no-workspace. */
export function clearNoWorkspaceSavedMedia(): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage.removeItem(NO_WORKSPACE_SAVED_MEDIA_KEY);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

/**
 * Send the tab to the no-workspace screen, after handing off any rows that were
 * already saved. This is the only navigation path for a `NO_WORKSPACE` refusal.
 */
export function navigateToNoWorkspace(): void {
  if (typeof window === 'undefined') {
    return;
  }
  flushNoWorkspaceSavedMedia();
  if (window.location.pathname === '/no-workspace') {
    return;
  }
  window.location.href = '/no-workspace';
}
