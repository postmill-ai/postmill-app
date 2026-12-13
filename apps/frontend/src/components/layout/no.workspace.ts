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
 * The uploader also marks the whole media batch with
 * `beginNoWorkspaceSaveBatch` — every `/files/save-media` batch and every local
 * `/files/upload-server` upload — so every other in-flight request (app-wide
 * polls included) defers too. Without that, an unmarked 403 could still unload
 * the tab mid-batch. That deferral is capped by
 * `NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS` so a save that never settles cannot
 * keep the tab from ever reaching /no-workspace. A local upload renews the
 * deadline on upload progress (`renewNoWorkspaceSaveBatchDeferral`), because a
 * 1 GB video can legitimately outlast the cap; a stalled upload emits no
 * progress and is still bounded.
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
 * Number of media batches (save calls or local uploads) currently in flight.
 *
 * A per-request marker alone is not enough: app-wide polls (the unread-count
 * poll revalidates every 30s and on focus) can receive `NO_WORKSPACE` while a
 * batch is still saving and would unload the tab before the uploader stashes
 * what already persisted. While any batch is active, every request defers the
 * redirect, and the uploader owns the route out when the batch settles.
 */
let activeSaveBatches = 0;
let pendingRedirect = false;
let deferralStartedAt = 0;

/**
 * Upper bound on how long a save batch may hold the redirect.
 *
 * A `/files/save-media` response can stall (or the shared fetch wrapper can
 * substitute a promise that never settles), and the batch marker is only
 * released when every save settles. Without a bound, a single hung save would
 * suppress the `NO_WORKSPACE` redirect for the life of the tab, leaving the
 * composer locked and the user on a workspace they no longer belong to. Normal
 * save-media latency is a few seconds; a minute is far above it, so only a
 * genuinely stuck batch hits the cap. Local uploads can run for minutes (a 1 GB
 * video), so they renew the deadline on progress while they are moving bytes.
 */
export const NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS = 60_000;

/**
 * Drop the deferral once the oldest active batch has outlived the cap. A late
 * settlement still stashes its rows, but nothing keeps the redirect deferred.
 */
function releaseExpiredSaveBatches(): void {
  if (activeSaveBatches === 0) {
    return;
  }
  if (Date.now() - deferralStartedAt < NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS) {
    return;
  }
  activeSaveBatches = 0;
  deferralStartedAt = 0;
}

/**
 * Mark a media batch (a save batch or a local upload) as in flight. Always pair
 * with {@link endNoWorkspaceSaveBatch} in a `finally` block so a failed batch
 * cannot leave the redirect deferred forever.
 */
export function beginNoWorkspaceSaveBatch(): void {
  if (activeSaveBatches === 0) {
    deferralStartedAt = Date.now();
  }
  activeSaveBatches += 1;
}

/** Mark a media batch as settled. Never goes below zero. */
export function endNoWorkspaceSaveBatch(): void {
  activeSaveBatches = Math.max(0, activeSaveBatches - 1);
  if (activeSaveBatches === 0) {
    deferralStartedAt = 0;
  }
}

/** Whether a media batch is still in flight (within the deferral cap). */
export function isNoWorkspaceSaveBatchActive(): boolean {
  releaseExpiredSaveBatches();
  return activeSaveBatches > 0;
}

/**
 * Push the deferral deadline forward while an active batch is still making
 * progress.
 *
 * A local upload can legitimately run for minutes (a 1 GB video on a slow
 * connection), and the fixed cap alone would let a poll route away while rows
 * were still being stored. Renewing on observed progress keeps the redirect
 * deferred for the upload's lifetime without removing the bound: a batch that
 * has genuinely stalled emits no progress, so its deadline is left to expire.
 * A no-op once the batch has expired or settled.
 */
export function renewNoWorkspaceSaveBatchDeferral(): void {
  if (activeSaveBatches === 0) {
    return;
  }
  deferralStartedAt = Date.now();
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
  releaseExpiredSaveBatches();
  // Overlapping batches: the first to settle must not unload the tab before
  // the others can stash the rows they saved.
  if (activeSaveBatches > 0) {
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
  if (window.location.pathname === '/no-workspace') {
    return;
  }
  window.location.href = '/no-workspace';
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
