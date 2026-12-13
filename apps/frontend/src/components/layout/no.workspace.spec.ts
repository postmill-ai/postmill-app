import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  beginNoWorkspaceBatch,
  clearNoWorkspaceSavedMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  extendNoWorkspaceBatchDeferral,
  flushExpiredNoWorkspaceBatchNotices,
  isNoWorkspaceBatchActive,
  isNoWorkspaceRedirectPending,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  readNoWorkspaceSavedMedia,
  shouldDeferNoWorkspaceRedirect,
  stashNoWorkspaceSavedMedia,
} from './no.workspace';

describe('NO_WORKSPACE redirect opt-out', () => {
  it('only defers when the request asks for it', () => {
    expect(shouldDeferNoWorkspaceRedirect()).toBe(false);
    expect(shouldDeferNoWorkspaceRedirect({ method: 'POST' })).toBe(false);
    expect(
      shouldDeferNoWorkspaceRedirect({
        method: 'POST',
        deferNoWorkspaceRedirect: true,
      } as RequestInit),
    ).toBe(true);
  });

  it('does not defer an explicit false', () => {
    expect(
      shouldDeferNoWorkspaceRedirect({
        deferNoWorkspaceRedirect: false,
      } as RequestInit),
    ).toBe(false);
  });
});

describe('NO_WORKSPACE batch', () => {
  afterEach(() => {
    vi.useRealTimers();
    flushExpiredNoWorkspaceBatchNotices();
    while (isNoWorkspaceBatchActive()) {
      endNoWorkspaceBatch();
    }
    consumeNoWorkspaceRedirectPending();
  });

  it('stays active until every overlapping batch settles', () => {
    expect(isNoWorkspaceBatchActive()).toBe(false);

    const first = beginNoWorkspaceBatch();
    const second = beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);

    endNoWorkspaceBatch(undefined, first);
    expect(isNoWorkspaceBatchActive()).toBe(true);

    endNoWorkspaceBatch(undefined, second);
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('never goes below zero on an unbalanced end', () => {
    endNoWorkspaceBatch();
    endNoWorkspaceBatch();

    expect(isNoWorkspaceBatchActive()).toBe(false);
    const batch = beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);
    endNoWorkspaceBatch(undefined, batch);
  });

  it('holds a deferred redirect until the last batch settles', () => {
    const first = beginNoWorkspaceBatch();
    const second = beginNoWorkspaceBatch();
    markNoWorkspaceRedirectPending();

    endNoWorkspaceBatch(undefined, first);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
    // Still saved for the batch that is in flight.
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    endNoWorkspaceBatch(undefined, second);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
  });

  it('reads the deferred redirect without clearing it', () => {
    const batch = beginNoWorkspaceBatch();
    try {
      markNoWorkspaceRedirectPending();

      // A settling batch can tell the workspace is gone without stealing the
      // redirect from the batch that must still perform it.
      expect(isNoWorkspaceRedirectPending()).toBe(true);
      expect(isNoWorkspaceRedirectPending()).toBe(true);
    } finally {
      endNoWorkspaceBatch(undefined, batch);
    }
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('keeps a newer batch deferred when an expired batch settles late', () => {
    vi.useFakeTimers();
    const expiredFlushNotice = vi.fn();

    // Batch A starts and outlives its own (short) bound, so a status read
    // retires it before B starts.
    const expired = beginNoWorkspaceBatch(
      NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
      expiredFlushNotice,
    );
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    // Batch B starts later with a longer export bound.
    const newer = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
    );
    markNoWorkspaceRedirectPending();

    // A finally settles. It must only retire A, not B, and must drop A's
    // stale notice instead of letting it report on a later redirect.
    endNoWorkspaceBatch(expiredFlushNotice, expired);
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
    flushExpiredNoWorkspaceBatchNotices();
    expect(expiredFlushNotice).not.toHaveBeenCalled();

    // B keeps its own bound; A's late settlement did not cut it short.
    vi.advanceTimersByTime(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1_000,
    );
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    endNoWorkspaceBatch(undefined, newer);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('expires only the batch that overran its own deadline', () => {
    vi.useFakeTimers();
    const saveBatch = beginNoWorkspaceBatch(
      NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
    );
    vi.advanceTimersByTime(1_000);
    const exportBatch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
    );

    // The save batch's deadline lapses while the export batch is healthy.
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS);
    expect(isNoWorkspaceBatchActive()).toBe(true);

    endNoWorkspaceBatch(undefined, exportBatch);
    // The expired save batch must not keep the redirect deferred.
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(undefined, saveBatch);
  });
});

describe('NO_WORKSPACE batch deferral deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    flushExpiredNoWorkspaceBatchNotices();
    while (isNoWorkspaceBatchActive()) {
      endNoWorkspaceBatch();
    }
    consumeNoWorkspaceRedirectPending();
  });

  it('stops deferring once a batch overruns the deadline', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceBatch();
    markNoWorkspaceRedirectPending();

    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS - 1);
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    vi.advanceTimersByTime(2);
    // The save never settled; the redirect must not stay deferred forever.
    expect(isNoWorkspaceBatchActive()).toBe(false);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    endNoWorkspaceBatch(undefined, batch);
  });

  it('honors a longer per-batch deadline for a multi-output export', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
    );

    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    // A save batch would have expired here; the export batch is still fine.
    expect(isNoWorkspaceBatchActive()).toBe(true);

    vi.advanceTimersByTime(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS -
        NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
    );
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(undefined, batch);
  });

  it('re-arms the deadline for every settled output of an export', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
    );

    // Spend most of the first window, then settle one output.
    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1_000);
    extendNoWorkspaceBatchDeferral(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
      batch,
    );

    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1_000);
    expect(isNoWorkspaceBatchActive()).toBe(true);

    vi.advanceTimersByTime(1_001);
    // The hung task after the last settlement still hits the bound.
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(undefined, batch);
  });

  it('does not revive an expired batch when a late task settles', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    extendNoWorkspaceBatchDeferral(undefined, batch);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(undefined, batch);
  });

  it('does not re-arm an expired batch by its id', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);

    extendNoWorkspaceBatchDeferral(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS, batch);
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('re-arms the deadline for a later batch', () => {
    vi.useFakeTimers();
    const first = beginNoWorkspaceBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    const second = beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(undefined, first);
    endNoWorkspaceBatch(undefined, second);
  });

  it('flushes the notice of an expired batch only when the redirect happens', () => {
    vi.useFakeTimers();
    const flushNotice = vi.fn();
    const batch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
      flushNotice,
    );

    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1);
    expect(isNoWorkspaceBatchActive()).toBe(true);
    flushExpiredNoWorkspaceBatchNotices();
    expect(flushNotice).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    // Expiry alone does not report anything: a slow task that recovers must
    // not leave a stale saved-files notice behind.
    expect(flushNotice).not.toHaveBeenCalled();

    flushExpiredNoWorkspaceBatchNotices();
    expect(flushNotice).toHaveBeenCalledTimes(1);
    // The flusher runs once; a second redirect has nothing left to report.
    flushExpiredNoWorkspaceBatchNotices();
    expect(flushNotice).toHaveBeenCalledTimes(1);
    endNoWorkspaceBatch(flushNotice, batch);
  });

  it('drops the notice of a batch that settles after its deadline', () => {
    vi.useFakeTimers();
    const flushNotice = vi.fn();
    const batch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
      flushNotice,
    );

    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(flushNotice, batch);

    flushExpiredNoWorkspaceBatchNotices();
    expect(flushNotice).not.toHaveBeenCalled();
  });

  it('reports an expired batch when a settling batch performs the redirect', () => {
    vi.useFakeTimers();
    window.sessionStorage.clear();

    // The export registers a notice flusher and outlives its own five-minute
    // bound while the save batch is still live.
    const exportFlushNotice = vi.fn(() => stashNoWorkspaceSavedMedia(2));
    beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
      exportFlushNotice,
    );
    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 50_000);
    const saveBatch = beginNoWorkspaceBatch(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS);
    vi.advanceTimersByTime(50_001);

    // A status read retires the export and parks its flusher; the save batch
    // still has its own bound left.
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(exportFlushNotice).not.toHaveBeenCalled();

    // The save batch loses the workspace, records its own row, and settles
    // last, so it owns the redirect.
    markNoWorkspaceRedirectPending();
    stashNoWorkspaceSavedMedia(1);
    endNoWorkspaceBatch(undefined, saveBatch);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);

    // The tab is about to unload. The parked export notice must run before the
    // redirect, otherwise its already-uploaded outputs stay passive Files rows.
    const location = { pathname: '/files', href: '' };
    vi.stubGlobal('window', {
      location,
      sessionStorage: window.sessionStorage,
    });
    try {
      navigateToNoWorkspace();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(location.href).toBe('/no-workspace');
    expect(exportFlushNotice).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(3);

    window.sessionStorage.clear();
  });

  it('reports an expired save batch when a live save batch performs the redirect', () => {
    vi.useFakeTimers();
    window.sessionStorage.clear();

    // KAN-1881: two overlapping save batches. The first registers a notice
    // flusher and starts first, so it outlives its bound while the second is
    // still live. A status read retires and parks the first batch's flusher.
    const expiredFlushNotice = vi.fn(() => stashNoWorkspaceSavedMedia(2));
    beginNoWorkspaceBatch(
      NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
      expiredFlushNotice,
    );
    vi.advanceTimersByTime(1_000);
    const liveBatch = beginNoWorkspaceBatch(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS);
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS - 1_000);

    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(expiredFlushNotice).not.toHaveBeenCalled();

    // The live save batch loses the workspace, records its own row, settles
    // last, and owns the deferred redirect.
    markNoWorkspaceRedirectPending();
    stashNoWorkspaceSavedMedia(1);
    endNoWorkspaceBatch(undefined, liveBatch);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);

    // The settling batch's redirect must run the expired batch's parked
    // notice first, otherwise its already-saved rows are never reported.
    const location = { pathname: '/files', href: '' };
    vi.stubGlobal('window', {
      location,
      sessionStorage: window.sessionStorage,
    });
    try {
      navigateToNoWorkspace();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(location.href).toBe('/no-workspace');
    expect(expiredFlushNotice).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(3);

    window.sessionStorage.clear();
  });

  it('does not report an expired batch when the tab is already on /no-workspace', () => {
    vi.useFakeTimers();
    window.history.pushState({}, '', '/no-workspace');
    const flushNotice = vi.fn();
    const batch = beginNoWorkspaceBatch(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
      flushNotice,
    );
    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    try {
      // The page has already read the notice; stashing after that would only
      // leave a stale count behind.
      navigateToNoWorkspace();
      expect(flushNotice).not.toHaveBeenCalled();
    } finally {
      window.history.pushState({}, '', '/');
      endNoWorkspaceBatch(flushNotice, batch);
    }
  });

});

describe('NO_WORKSPACE saved-media notice', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('stores how many rows were saved', () => {
    stashNoWorkspaceSavedMedia(2);

    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);
    expect(
      JSON.parse(window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY)!),
    ).toMatchObject({
      count: 2,
    });
  });

  it('merges overlapping batches instead of hiding one', () => {
    stashNoWorkspaceSavedMedia(2);
    stashNoWorkspaceSavedMedia(1);

    expect(readNoWorkspaceSavedMedia()?.count).toBe(3);
  });

  it('ignores a zero or negative count', () => {
    stashNoWorkspaceSavedMedia(0);
    stashNoWorkspaceSavedMedia(-1);

    expect(readNoWorkspaceSavedMedia()).toBeNull();
    expect(
      window.sessionStorage.getItem(NO_WORKSPACE_SAVED_MEDIA_KEY),
    ).toBeNull();
  });

  it('ignores malformed storage', () => {
    window.sessionStorage.setItem(
      NO_WORKSPACE_SAVED_MEDIA_KEY,
      '{"count":"two"}',
    );
    expect(readNoWorkspaceSavedMedia()).toBeNull();

    window.sessionStorage.setItem(NO_WORKSPACE_SAVED_MEDIA_KEY, 'not json');
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('clears the notice once shown', () => {
    stashNoWorkspaceSavedMedia(1);
    clearNoWorkspaceSavedMedia();

    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });
});
