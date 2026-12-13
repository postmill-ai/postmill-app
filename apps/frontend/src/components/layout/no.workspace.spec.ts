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
    while (isNoWorkspaceBatchActive()) {
      endNoWorkspaceBatch();
    }
    consumeNoWorkspaceRedirectPending();
  });

  it('stays active until every overlapping batch settles', () => {
    expect(isNoWorkspaceBatchActive()).toBe(false);

    beginNoWorkspaceBatch();
    beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);

    endNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);

    endNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('never goes below zero on an unbalanced end', () => {
    endNoWorkspaceBatch();
    endNoWorkspaceBatch();

    expect(isNoWorkspaceBatchActive()).toBe(false);
    beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);
  });

  it('holds a deferred redirect until the last batch settles', () => {
    beginNoWorkspaceBatch();
    beginNoWorkspaceBatch();
    markNoWorkspaceRedirectPending();

    endNoWorkspaceBatch();
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
    // Still saved for the batch that is in flight.
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    endNoWorkspaceBatch();
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
  });

  it('reads the deferred redirect without clearing it', () => {
    beginNoWorkspaceBatch();
    try {
      markNoWorkspaceRedirectPending();

      // A settling batch can tell the workspace is gone without stealing the
      // redirect from the batch that must still perform it.
      expect(isNoWorkspaceRedirectPending()).toBe(true);
      expect(isNoWorkspaceRedirectPending()).toBe(true);
    } finally {
      endNoWorkspaceBatch();
    }
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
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
    beginNoWorkspaceBatch();
    markNoWorkspaceRedirectPending();

    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS - 1);
    expect(isNoWorkspaceBatchActive()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    vi.advanceTimersByTime(2);
    // The save never settled; the redirect must not stay deferred forever.
    expect(isNoWorkspaceBatchActive()).toBe(false);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('honors a longer per-batch deadline for a multi-output export', () => {
    vi.useFakeTimers();
    beginNoWorkspaceBatch(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS);

    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    // A save batch would have expired here; the export batch is still fine.
    expect(isNoWorkspaceBatchActive()).toBe(true);

    vi.advanceTimersByTime(
      NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS -
        NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
    );
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('re-arms the deadline for every settled output of an export', () => {
    vi.useFakeTimers();
    beginNoWorkspaceBatch(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS);

    // Spend most of the first window, then settle one output.
    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1_000);
    extendNoWorkspaceBatchDeferral(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS);

    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS - 1_000);
    expect(isNoWorkspaceBatchActive()).toBe(true);

    vi.advanceTimersByTime(1_001);
    // The hung task after the last settlement still hits the bound.
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('does not revive an expired batch when a late task settles', () => {
    vi.useFakeTimers();
    beginNoWorkspaceBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    extendNoWorkspaceBatchDeferral();
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('re-arms the deadline for a later batch', () => {
    vi.useFakeTimers();
    beginNoWorkspaceBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);

    beginNoWorkspaceBatch();
    expect(isNoWorkspaceBatchActive()).toBe(true);
    vi.advanceTimersByTime(NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
  });

  it('flushes the notice of an expired batch only when the redirect happens', () => {
    vi.useFakeTimers();
    const flushNotice = vi.fn();
    beginNoWorkspaceBatch(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS, flushNotice);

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
  });

  it('drops the notice of a batch that settles after its deadline', () => {
    vi.useFakeTimers();
    const flushNotice = vi.fn();
    beginNoWorkspaceBatch(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS, flushNotice);

    vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceBatchActive()).toBe(false);
    endNoWorkspaceBatch(flushNotice);

    flushExpiredNoWorkspaceBatchNotices();
    expect(flushNotice).not.toHaveBeenCalled();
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
