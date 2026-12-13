'use client';

/**
 * Helpers for the NO_WORKSPACE redirect.
 *
 * A 403 `NO_WORKSPACE` normally means the tab is about to leave the app, so
 * `afterRequest` navigates straight to /no-workspace. A media-save batch is the
 * exception: /files/save-media persists one row per call, so a batch can
 * already have written rows when a later call reports NO_WORKSPACE. Navigating
 * mid-batch would unload the tab before the uploader could confirm those rows.
 *
 * Such a request opts out with `deferNoWorkspaceRedirect`; the caller then
 * finishes its work and calls `navigateToNoWorkspace` itself, first stashing a
 * notice that /no-workspace renders so the saved rows are not left for the user
 * to discover manually.
 *
 * The count is recorded per settled call (`recordNoWorkspaceSavedRows`), not
 * after the batch's `Promise.allSettled`: one `/files/save-media` call can
 * never settle, and the batch continuation that would stash the count never
 * runs. The deferral cap below still lets an unmarked poll route the tab away,
 * so `navigateToNoWorkspace` flushes every unfinished batch's recorded rows
 * before it navigates.
 *
 * The uploader also marks the whole batch with `beginNoWorkspaceSaveBatch`, so
 * every other in-flight request (app-wide polls included) defers too. Without
 * that, an unmarked 403 could still unload the tab mid-batch. Each batch's own
 * deferral is capped by `NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS` so a save
 * that never settles cannot keep the tab from ever reaching /no-workspace,
 * without an older batch's cap releasing a younger batch that is still saving.
 */

/** Session key holding the count of rows saved just before the redirect. */
export const NO_WORKSPACE_SAVED_MEDIA_KEY = 'files:no-workspace-saved-media';

export type DeferredNoWorkspaceRedirectInit = RequestInit & {
  /** Handle the NO_WORKSPACE redirect in the caller instead of `afterRequest`. */
  deferNoWorkspaceRedirect?: boolean;
};

export type NoWorkspaceSavedMediaNotice = {
  count: number;
};

/**
 * Request-init marker read by `afterRequest`. It stays on the client: `fetch`
 * ignores unknown init members, so nothing extra is sent to the backend.
 */
export function shouldDeferNoWorkspaceRedirect(
  options?: RequestInit | null,
): boolean {
  return (
    (options as DeferredNoWorkspaceRedirectInit | null | undefined)
      ?.deferNoWorkspaceRedirect === true
  );
}

/**
 * One save batch in flight.
 *
 * A per-request marker alone is not enough: app-wide polls (the unread-count
 * poll revalidates every 30s and on focus) can receive `NO_WORKSPACE` while a
 * batch is still saving and would unload the tab before the uploader stashes
 * what already persisted. While any non-expired batch is active, every request
 * defers the redirect, and the uploader owns the route out when the batch
 * settles.
 *
 * The start time is per batch rather than shared: a shared start let an older
 * batch's expiry release a younger batch that had only just begun saving, so an
 * unmarked 403 could navigate before the younger batch stashed its rows.
 */
export type NoWorkspaceSaveBatch = {
  readonly startedAt: number;
  /**
   * Rows this batch persisted but has not moved into the notice yet.
   *
   * Filled as each save call settles so a call that never settles cannot hide
   * the rows that already landed.
   */
  pendingSavedRows: number;
};

const activeSaveBatches = new Set<NoWorkspaceSaveBatch>();
let pendingRedirect = false;

/**
 * Upper bound on how long a save batch may hold the redirect.
 *
 * A `/files/save-media` response can stall (or the shared fetch wrapper can
 * substitute a promise that never settles), and the batch marker is only
 * released when every save settles. Without a bound, a single hung save would
 * suppress the `NO_WORKSPACE` redirect for the life of the tab, leaving the
 * composer locked and the user on a workspace they no longer belong to. Normal
 * save-media latency is a few seconds; a minute is far above it, so only a
 * genuinely stuck batch hits the cap.
 */
export const NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS = 60_000;

/** Whether any tracked batch is still inside its own deferral window. */
function hasUnexpiredSaveBatch(now: number): boolean {
  for (const batch of activeSaveBatches) {
    if (now - batch.startedAt < NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS) {
      return true;
    }
  }
  return false;
}

/**
 * Mark a media-save batch as in flight. Always pair with
 * {@link endNoWorkspaceSaveBatch} in a `finally` block, passing back the
 * returned handle so a failed batch cannot leave the redirect deferred forever
 * (and so it never releases a different batch's window).
 */
export function beginNoWorkspaceSaveBatch(): NoWorkspaceSaveBatch {
  const batch = { startedAt: Date.now(), pendingSavedRows: 0 };
  activeSaveBatches.add(batch);
  return batch;
}

/**
 * Mark a media-save batch as settled.
 *
 * Pass the handle from {@link beginNoWorkspaceSaveBatch}. Omitting it releases
 * the oldest tracked batch, for cleanup paths that did not keep the handle.
 */
export function endNoWorkspaceSaveBatch(batch?: NoWorkspaceSaveBatch): void {
  if (batch) {
    activeSaveBatches.delete(batch);
    return;
  }
  let oldest: NoWorkspaceSaveBatch | undefined;
  for (const entry of activeSaveBatches) {
    if (!oldest || entry.startedAt < oldest.startedAt) {
      oldest = entry;
    }
  }
  if (oldest) {
    activeSaveBatches.delete(oldest);
  }
}

/**
 * Whether a media-save batch is still in flight (within its own deferral cap).
 *
 * Expired entries stay tracked until their batch settles; they simply stop
 * counting here. Removing them would make a late no-handle `end` release a
 * younger batch that is still saving.
 */
export function isNoWorkspaceSaveBatchActive(): boolean {
  return hasUnexpiredSaveBatch(Date.now());
}

/**
 * Remember that a request deferred its `NO_WORKSPACE` redirect while a batch
 * was active. The uploader consumes this when the batch settles: a poll can be
 * the only request that noticed the lost workspace, and the deferred response
 * would otherwise never route anywhere.
 */
export function markNoWorkspaceRedirectPending(): void {
  pendingRedirect = true;
}

/**
 * Whether a deferred `NO_WORKSPACE` redirect is waiting for a batch to settle.
 *
 * Read-only, so an overlapping batch can tell the workspace is gone and record
 * the rows it saved without stealing the redirect from the batch that settles
 * last (and therefore performs it).
 */
export function isNoWorkspaceRedirectPending(): boolean {
  return pendingRedirect;
}

/** Read and clear the deferred redirect flag, once every batch has settled. */
export function consumeNoWorkspaceRedirectPending(): boolean {
  // Overlapping batches: the first to settle must not unload the tab before
  // the others can stash the rows they saved. A batch past its own cap no
  // longer holds the redirect; a younger one still saving does.
  if (hasUnexpiredSaveBatch(Date.now())) {
    return false;
  }
  const pending = pendingRedirect;
  pendingRedirect = false;
  return pending;
}

/** Send the tab to the no-workspace screen, unless it is already there. */
export function navigateToNoWorkspace(): void {
  if (typeof window === 'undefined') {
    return;
  }
  // The batch continuation is not guaranteed to run: a save call that never
  // settles holds it open while the deferral cap lets another request's
  // NO_WORKSPACE route the tab away. Flushing here is what carries the rows
  // that already persisted onto the screen.
  flushNoWorkspaceSavedMedia();
  if (window.location.pathname === '/no-workspace') {
    return;
  }
  window.location.href = '/no-workspace';
}

/**
 * Count rows this batch persisted.
 *
 * Call it as each `/files/save-media` call resolves instead of after
 * `Promise.allSettled`: the batch continuation never runs while one call is
 * stalled, so anything counted only there would be lost.
 */
export function recordNoWorkspaceSavedRows(
  batch: NoWorkspaceSaveBatch | undefined,
  count = 1,
): void {
  if (!batch || !Number.isFinite(count) || count <= 0) {
    return;
  }
  batch.pendingSavedRows += count;
}

/** Move one settled batch's recorded rows into the pending notice. */
export function stashNoWorkspaceSavedRows(
  batch?: NoWorkspaceSaveBatch,
): void {
  if (!batch || batch.pendingSavedRows <= 0) {
    return;
  }
  const count = batch.pendingSavedRows;
  batch.pendingSavedRows = 0;
  stashNoWorkspaceSavedMedia(count);
}

/**
 * Move every unfinished batch's recorded rows into the pending notice.
 *
 * Expired and stalled batches are still tracked until they settle, so their
 * rows are included when the redirect leaves without their continuation.
 */
export function flushNoWorkspaceSavedMedia(): void {
  for (const batch of activeSaveBatches) {
    stashNoWorkspaceSavedRows(batch);
  }
}

/**
 * Remember that rows persisted before a NO_WORKSPACE redirect. Counts merge so
 * an overlapping batch cannot hide the rows the other one saved.
 */
export function stashNoWorkspaceSavedMedia(count: number): void {
  if (typeof window === 'undefined' || !Number.isFinite(count) || count <= 0) {
    return;
  }
  try {
    const existing = readNoWorkspaceSavedMedia();
    const notice: NoWorkspaceSavedMediaNotice = {
      count: (existing?.count ?? 0) + count,
    };
    window.sessionStorage.setItem(
      NO_WORKSPACE_SAVED_MEDIA_KEY,
      JSON.stringify(notice),
    );
  } catch {
    // Storage can be unavailable (private mode, disabled cookies). The
    // redirect still happens; it just carries no saved-file notice.
  }
}

/** Read the pending saved-media count, if any. */
export function readNoWorkspaceSavedMedia(): NoWorkspaceSavedMediaNotice | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(
      raw,
    ) as Partial<NoWorkspaceSavedMediaNotice> | null;
    if (!parsed || typeof parsed.count !== 'number' || parsed.count <= 0) {
      return null;
    }
    return { count: parsed.count };
  } catch {
    return null;
  }
}

/** Drop the pending notice when the screen unmounts. */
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
