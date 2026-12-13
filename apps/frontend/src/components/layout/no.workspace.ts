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
 * notice flusher, which the layout runs just before a cap-triggered redirect
 * (`flushExpiredNoWorkspaceBatchNotices`), so those files are reported even
 * though the batch never settled and therefore never stashed its own count.
 *
 * Every batch owns its own deadline and its own registration. Overlapping
 * batches commonly have different bounds (a save's 60s, an export's 5min), so
 * one batch expiring — or settling late after it expired — must never clear a
 * newer batch's deferral.
 */

/** Session key holding the count of files saved just before the redirect. */
export const NO_WORKSPACE_SAVED_MEDIA_KEY = 'files:no-workspace-saved-media';

/**
 * Session key holding the count of files whose save was still unresolved when
 * the tab left the workspace. The server may commit those rows after the client
 * stops observing the response, so the user is told to check Files rather than
 * being left with a count that silently omits them.
 */
export const NO_WORKSPACE_PENDING_MEDIA_KEY = 'files:no-workspace-pending-media';

export type DeferredNoWorkspaceRedirectInit = RequestInit & {
  /** Handle the NO_WORKSPACE redirect in the caller instead of `afterRequest`. */
  deferNoWorkspaceRedirect?: boolean;
};

export type NoWorkspaceSavedMediaNotice = {
  count: number;
};

export type NoWorkspacePendingMediaNotice = {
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
 * Identifier of one in-flight batch. Pass it back to
 * {@link extendNoWorkspaceBatchDeferral} and {@link endNoWorkspaceBatch} so a
 * late settlement only touches its own registration.
 */
export type NoWorkspaceBatchId = number;

/**
 * Save/export batches currently in flight, keyed by their id.
 *
 * A per-request marker alone is not enough: app-wide polls (the unread-count
 * poll revalidates every 30s and on focus) can receive `NO_WORKSPACE` while a
 * batch is still saving and would unload the tab before the batch stashes what
 * already persisted. While any batch is active, every request defers the
 * redirect, and the batch's owner owns the route out when it settles.
 *
 * The deadline is per batch: an export may legitimately hold the redirect for
 * minutes while a save batch that started earlier expires after a minute.
 */
const activeBatches = new Map<NoWorkspaceBatchId, { deadline: number }>();
let nextBatchId = 0;
let pendingRedirect = false;

/** A batch's hook to report files it persisted, run just before a redirect. */
type NoWorkspaceBatchNoticeFlusher = () => void;

/**
 * Notice flusher registered by each still-open batch. It is kept after the
 * batch's deadline lapses so a late settlement can still drop it, instead of
 * letting it report stale files on a later redirect.
 */
const batchNoticeFlushers = new Map<
  NoWorkspaceBatchId,
  NoWorkspaceBatchNoticeFlusher
>();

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
 * Retire one batch whose own deadline has lapsed. The batch may still be in
 * flight, so keep its notice flusher until the redirect actually happens or
 * the batch settles.
 */
function expireBatch(id: NoWorkspaceBatchId): void {
  activeBatches.delete(id);
  const flushNotice = batchNoticeFlushers.get(id);
  if (flushNotice) {
    expiredBatchNoticeFlushers.add(flushNotice);
  }
}

/**
 * Drop each batch once it has outlived its own deadline, leaving every other
 * in-flight batch's deferral intact. A late settlement still stashes its files,
 * but nothing keeps the redirect deferred for that batch.
 */
function releaseExpiredBatches(): void {
  if (activeBatches.size === 0) {
    return;
  }
  const now = Date.now();
  for (const [id, batch] of activeBatches) {
    if (now >= batch.deadline) {
      expireBatch(id);
    }
  }
}

/**
 * Report the files persisted by every batch that overran its deferral, just
 * before the layout redirects to /no-workspace. A cap-triggered redirect means
 * the batch never settled, so this is its only chance to record what already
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
 *
 * Returns this batch's id; pass it to `extendNoWorkspaceBatchDeferral` and
 * `endNoWorkspaceBatch` so overlapping batches cannot settle each other.
 */
export function beginNoWorkspaceBatch(
  maxDeferralMs: number = NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  flushNotice?: NoWorkspaceBatchNoticeFlusher,
): NoWorkspaceBatchId {
  const id = ++nextBatchId;
  activeBatches.set(id, {
    deadline: Date.now() + Math.max(0, maxDeferralMs),
  });
  if (flushNotice) {
    batchNoticeFlushers.set(id, flushNotice);
  }
  return id;
}

/**
 * Re-arm one batch's deadline while it is still making progress. A batch that
 * runs longer than one cap (a multi-output export) stays deferred as its
 * outputs settle; only a task that hangs for a whole cap loses the deferral.
 * No-op when that batch is unknown or already expired, so it cannot revive an
 * expired one. Omit the id only for legacy callers; it then re-arms the most
 * recently started live batch.
 */
export function extendNoWorkspaceBatchDeferral(
  maxDeferralMs: number = NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  batch?: NoWorkspaceBatchId,
): void {
  const now = Date.now();
  const extend = (record: { deadline: number }): void => {
    record.deadline = Math.max(
      record.deadline,
      now + Math.max(0, maxDeferralMs),
    );
  };
  if (batch !== undefined) {
    const record = activeBatches.get(batch);
    if (!record) {
      return;
    }
    if (now >= record.deadline) {
      expireBatch(batch);
      return;
    }
    extend(record);
    return;
  }
  // Legacy no-handle form: the batch that is making progress is the newest one.
  let latest: { deadline: number } | undefined;
  for (const [id, record] of activeBatches) {
    if (now >= record.deadline) {
      expireBatch(id);
      continue;
    }
    latest = record;
  }
  if (latest) {
    extend(latest);
  }
}

/**
 * Mark one batch as settled. Pass its id so a late settlement from a batch
 * that already expired cannot decrement (and thereby clear) a newer batch's
 * deferral. Also pass the batch's `flushNotice` callback so a batch that
 * settled after its deadline cannot leave a stale saved-files notice for a
 * later redirect.
 *
 * Legacy callers that omit the id settle the oldest still-open batch; the
 * uploader and export dialog always pass the id returned by
 * {@link beginNoWorkspaceBatch}.
 */
export function endNoWorkspaceBatch(
  flushNotice?: NoWorkspaceBatchNoticeFlusher,
  batch?: NoWorkspaceBatchId,
): void {
  let endedId = batch;
  if (endedId === undefined) {
    const oldest = activeBatches.keys().next();
    if (!oldest.done) {
      endedId = oldest.value;
    }
  }
  if (endedId !== undefined) {
    const registeredFlushNotice = batchNoticeFlushers.get(endedId);
    activeBatches.delete(endedId);
    batchNoticeFlushers.delete(endedId);
    if (registeredFlushNotice) {
      expiredBatchNoticeFlushers.delete(registeredFlushNotice);
    }
  }
  // A legacy caller may settle a batch that already expired out of the active
  // map; drop the flusher it passed so it cannot report stale files later.
  if (flushNotice) {
    expiredBatchNoticeFlushers.delete(flushNotice);
  }
}

/** Whether a batch is still in flight (within its own deferral deadline). */
export function isNoWorkspaceBatchActive(): boolean {
  releaseExpiredBatches();
  return activeBatches.size > 0;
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

/** Read and clear the deferred redirect flag, once every batch has settled. */
export function consumeNoWorkspaceRedirectPending(): boolean {
  releaseExpiredBatches();
  // Overlapping batches: the first to settle must not unload the tab before
  // the others can stash the files they saved.
  if (activeBatches.size > 0) {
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

/**
 * Remember that files were still saving when a NO_WORKSPACE redirect unloaded
 * the tab. A save can commit server-side after the client stops observing it,
 * so those files are neither confirmed nor known to be absent. Counts merge so
 * overlapping batches each contribute their unresolved saves.
 */
export function stashNoWorkspacePendingMedia(count: number): void {
  if (typeof window === 'undefined' || !Number.isFinite(count) || count <= 0) {
    return;
  }
  try {
    const existing = readNoWorkspacePendingMedia();
    const notice: NoWorkspacePendingMediaNotice = {
      count: (existing?.count ?? 0) + count,
    };
    window.sessionStorage.setItem(
      NO_WORKSPACE_PENDING_MEDIA_KEY,
      JSON.stringify(notice),
    );
  } catch {
    // Storage can be unavailable (private mode, disabled cookies). The
    // redirect still happens; it just carries no uncertain-file notice.
  }
}

/** Read the pending uncertain-media count, if any. */
export function readNoWorkspacePendingMedia(): NoWorkspacePendingMediaNotice | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(NO_WORKSPACE_PENDING_MEDIA_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(
      raw,
    ) as Partial<NoWorkspacePendingMediaNotice> | null;
    if (!parsed || typeof parsed.count !== 'number' || parsed.count <= 0) {
      return null;
    }
    return { count: parsed.count };
  } catch {
    return null;
  }
}

/**
 * Drop the pending notice, or subtract one batch's share when a batch that
 * overran its bound settles before the tab actually leaves. Without the count,
 * the screen clears the whole notice when it unmounts.
 */
export function clearNoWorkspacePendingMedia(count?: number): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    if (count === undefined) {
      window.sessionStorage.removeItem(NO_WORKSPACE_PENDING_MEDIA_KEY);
      return;
    }
    if (!Number.isFinite(count) || count <= 0) {
      return;
    }
    const remaining = (readNoWorkspacePendingMedia()?.count ?? 0) - count;
    if (remaining > 0) {
      window.sessionStorage.setItem(
        NO_WORKSPACE_PENDING_MEDIA_KEY,
        JSON.stringify({ count: remaining } satisfies NoWorkspacePendingMediaNotice),
      );
    } else {
      window.sessionStorage.removeItem(NO_WORKSPACE_PENDING_MEDIA_KEY);
    }
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}
