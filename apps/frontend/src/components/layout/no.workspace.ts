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

/** Drop the pending notice. */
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
 * Read the pending notice and drop it in the same step. The page keeps the
 * returned count for the visit, so the handoff can never be replayed by a later
 * visit or by another account in the same tab. A full-page navigation (including
 * sign-out) does not run React effect cleanup, so the stored copy must not
 * outlive the read.
 */
export function consumeNoWorkspaceSavedMedia(): NoWorkspaceSavedMediaNotice | null {
  const notice = readNoWorkspaceSavedMedia();
  clearNoWorkspaceSavedMedia();
  return notice;
}
