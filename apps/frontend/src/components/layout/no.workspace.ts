'use client';

/**
 * Helpers for the NO_WORKSPACE redirect.
 *
 * A 403 `NO_WORKSPACE` normally means the tab is about to leave the app, so
 * `afterRequest` navigates straight to /no-workspace. A batch that persists
 * files one request at a time is the exception: /files/save-media writes one
 * row per call and a Designer static export uploads one file per output, so a
 * batch can already have written files when a later call reports
 * NO_WORKSPACE. Navigating mid-batch would unload the tab before the batch
 * could confirm those files.
 *
 * Such a request opts out with `deferNoWorkspaceRedirect`; the caller then
 * finishes its work and calls `navigateToNoWorkspace` itself, first stashing a
 * notice that /no-workspace renders so the saved files are not left for the
 * user to discover manually.
 *
 * The batch's owner also marks it with `beginNoWorkspaceBatch`, so every other
 * in-flight request (app-wide polls included) defers too. Without that, an
 * unmarked 403 could still unload the tab mid-batch. That deferral is capped
 * (`NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS` by default) so a batch that never
 * settles cannot keep the tab from ever reaching /no-workspace; a batch that
 * keeps making progress can extend the deadline as it goes.
 *
 * A batch that outlives its bound can still have written files. It registers a
 * notice flusher, which runs just before the tab redirects — from the layout's
 * cap-triggered redirect and from the last batch out
 * (`consumeNoWorkspaceRedirectPending`) — so those files are reported even
 * though the batch never settled and therefore never stashed its own count.
 */

/** Session key holding the count of files saved just before the redirect. */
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
 * Number of save/export batches currently in flight.
 *
 * A per-request marker alone is not enough: app-wide polls (the unread-count
 * poll revalidates every 30s and on focus) can receive `NO_WORKSPACE` while a
 * batch is still saving and would unload the tab before the batch stashes what
 * already persisted. While any batch is active, every request defers the
 * redirect, and the batch's owner owns the route out when it settles.
 */
let activeBatches = 0;
let pendingRedirect = false;
let deferralDeadline = 0;

/** A batch's hook to report files it persisted, run just before a redirect. */
type NoWorkspaceBatchNoticeFlusher = () => void;

/**
 * Notice flushers of the batches still inside their deadline. A batch registers
 * one when it can hold already-uploaded files that a cap-triggered redirect
 * must report even though the batch never settles.
 */
const activeBatchNoticeFlushers = new Set<NoWorkspaceBatchNoticeFlusher>();

/**
 * Flushers of batches that outlived their deadline while still in flight. They
 * run only when the layout actually redirects: a slow batch that recovers and
 * settles normally must not leave a stale saved-files notice behind.
 */
const expiredBatchNoticeFlushers = new Set<NoWorkspaceBatchNoticeFlusher>();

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
export const NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS = 60_000;

/**
 * Upper bound for the Designer's static-export batch.
 *
 * That batch renders and uploads one file per output and can legitimately run
 * for minutes, while a single `/media/designs/render` attempt is allowed to run
 * for `EXPORT_REQUEST_TIMEOUT_MS` (120s). The export batch re-arms this deadline
 * after every settled output, so only a task that stops making progress — not a
 * long but healthy export — can reach the bound.
 */
export const NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS = 5 * 60_000;

/**
 * Push this batch's deadline out, without ever pulling it in. Bounded so a hung
 * task cannot suppress the redirect for the life of the tab.
 */
function holdDeferral(maxDeferralMs: number): void {
  deferralDeadline = Math.max(
    deferralDeadline,
    Date.now() + Math.max(0, maxDeferralMs),
  );
}

/**
 * Drop the deferral once the active batch has outlived its deadline. A late
 * settlement still stashes its files, but nothing keeps the redirect deferred.
 */
function releaseExpiredBatches(): void {
  if (activeBatches === 0) {
    return;
  }
  if (Date.now() < deferralDeadline) {
    return;
  }
  activeBatches = 0;
  deferralDeadline = 0;
  // The batch may still be in flight, so keep its notice flusher until the
  // redirect actually happens or the batch settles.
  for (const flushNotice of activeBatchNoticeFlushers) {
    expiredBatchNoticeFlushers.add(flushNotice);
  }
  activeBatchNoticeFlushers.clear();
}

/**
 * Report the files persisted by every batch that overran its deferral, just
 * before the tab redirects to /no-workspace. A cap-triggered redirect means the
 * batch never settled, so this is its only chance to record what already
 * reached the Files library. Safe to call when nothing expired.
 */
export function flushExpiredNoWorkspaceBatchNotices(): void {
  if (expiredBatchNoticeFlushers.size === 0) {
    return;
  }
  const flushers = Array.from(expiredBatchNoticeFlushers);
  expiredBatchNoticeFlushers.clear();
  for (const flushNotice of flushers) {
    flushNotice();
  }
}

/**
 * Mark a batch that persists files one request at a time as in flight. Always
 * pair with {@link endNoWorkspaceBatch} in a `finally` block so a failed batch
 * cannot leave the redirect deferred forever.
 *
 * `maxDeferralMs` is how long this batch may hold the redirect without being
 * extended by {@link extendNoWorkspaceBatchDeferral}.
 *
 * `flushNotice` (optional) runs if the batch overruns that bound and the layout
 * has to redirect anyway: it must stash the count of files the batch already
 * persisted before the tab unloads. Pass the same function to
 * {@link endNoWorkspaceBatch} so a late settlement removes it again.
 */
export function beginNoWorkspaceBatch(
  maxDeferralMs: number = NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  flushNotice?: NoWorkspaceBatchNoticeFlusher,
): void {
  activeBatches += 1;
  holdDeferral(maxDeferralMs);
  if (flushNotice) {
    activeBatchNoticeFlushers.add(flushNotice);
  }
}

/**
 * Re-arm the deferral deadline while a batch is still making progress. A batch
 * that runs longer than one cap (a multi-output export) stays deferred as its
 * outputs settle; only a task that hangs for a whole cap loses the deferral.
 * No-op when no batch is active, so it cannot revive an expired one.
 */
export function extendNoWorkspaceBatchDeferral(
  maxDeferralMs: number = NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
): void {
  if (activeBatches === 0) {
    return;
  }
  holdDeferral(maxDeferralMs);
}

/**
 * Mark a batch as settled. Never goes below zero. Pass the batch's
 * `flushNotice` callback so a batch that settled after its deadline cannot
 * leave a stale saved-files notice for a later redirect.
 */
export function endNoWorkspaceBatch(
  flushNotice?: NoWorkspaceBatchNoticeFlusher,
): void {
  activeBatches = Math.max(0, activeBatches - 1);
  if (flushNotice) {
    activeBatchNoticeFlushers.delete(flushNotice);
    expiredBatchNoticeFlushers.delete(flushNotice);
  }
  if (activeBatches === 0) {
    deferralDeadline = 0;
  }
}

/** Whether a batch is still in flight (within its deferral deadline). */
export function isNoWorkspaceBatchActive(): boolean {
  releaseExpiredBatches();
  return activeBatches > 0;
}

/**
 * Remember that a request deferred its `NO_WORKSPACE` redirect while a batch
 * was active. The batch's owner consumes this when it settles: a poll can be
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
 * the files it saved without stealing the redirect from the batch that settles
 * last (and therefore performs it).
 */
export function isNoWorkspaceRedirectPending(): boolean {
  return pendingRedirect;
}

/**
 * Run the expired-batch notice flushers on the way to /no-workspace, unless the
 * tab is already there. A suppressed redirect has no screen left to render the
 * notice, so it must not write one.
 */
function flushExpiredNoticesBeforeRedirect(): void {
  if (
    typeof window !== 'undefined' &&
    window.location.pathname === '/no-workspace'
  ) {
    // Already on the screen: nothing will render a notice stashed now, and a
    // later redirect must not resurrect this batch's stale count.
    expiredBatchNoticeFlushers.clear();
    return;
  }
  flushExpiredNoWorkspaceBatchNotices();
}

/**
 * Read and clear the deferred redirect flag, once every batch has settled.
 *
 * `true` means the caller must route: it is the last batch out and owns the
 * redirect. Any batch that overran its own bound is still in flight, so its
 * notice flusher runs here as well — the owner performing the redirect is not
 * necessarily the expired batch (an overlapping save can settle last), and
 * only this consumer knows the tab is about to leave.
 */
export function consumeNoWorkspaceRedirectPending(): boolean {
  releaseExpiredBatches();
  // Overlapping batches: the first to settle must not unload the tab before
  // the others can stash the files they saved.
  if (activeBatches > 0) {
    return false;
  }
  const pending = pendingRedirect;
  pendingRedirect = false;
  if (!pending) {
    return false;
  }
  flushExpiredNoticesBeforeRedirect();
  return true;
}

/** Send the tab to the no-workspace screen, unless it is already there. */
export function navigateToNoWorkspace(): void {
  if (typeof window === 'undefined') {
    return;
  }
  if (window.location.pathname === '/no-workspace') {
    return;
  }
  // Every route out reports overrun batches, so a caller that navigates
  // without consuming a pending redirect (the layout's cap-triggered redirect)
  // cannot drop their files either.
  flushExpiredNoWorkspaceBatchNotices();
  window.location.href = '/no-workspace';
}

/**
 * Remember that files persisted before a NO_WORKSPACE redirect. Counts merge so
 * an overlapping batch cannot hide the files the other one saved.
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
