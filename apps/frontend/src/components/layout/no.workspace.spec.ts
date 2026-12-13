import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceSaveBatch,
  clearNoWorkspaceSavedMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  flushNoWorkspaceSavedMedia,
  isNoWorkspaceRedirectPending,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  readNoWorkspaceSavedMedia,
  recordNoWorkspaceSavedRows,
  shouldDeferNoWorkspaceRedirect,
  stashNoWorkspaceSavedMedia,
  stashNoWorkspaceSavedRows,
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

describe('NO_WORKSPACE save batch', () => {
  afterEach(() => {
    while (isNoWorkspaceSaveBatchActive()) {
      endNoWorkspaceSaveBatch();
    }
    consumeNoWorkspaceRedirectPending();
  });

  it('stays active until every overlapping batch settles', () => {
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);

    beginNoWorkspaceSaveBatch();
    beginNoWorkspaceSaveBatch();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    endNoWorkspaceSaveBatch();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);

    endNoWorkspaceSaveBatch();
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('never goes below zero on an unbalanced end', () => {
    endNoWorkspaceSaveBatch();
    endNoWorkspaceSaveBatch();

    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    beginNoWorkspaceSaveBatch();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
  });

  it('holds a deferred redirect until the last batch settles', () => {
    beginNoWorkspaceSaveBatch();
    beginNoWorkspaceSaveBatch();
    markNoWorkspaceRedirectPending();

    endNoWorkspaceSaveBatch();
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
    // Still saved for the batch that is in flight.
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    endNoWorkspaceSaveBatch();
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);
  });

  it('reads the deferred redirect without clearing it', () => {
    beginNoWorkspaceSaveBatch();
    try {
      markNoWorkspaceRedirectPending();

      // A settling batch can tell the workspace is gone without stealing the
      // redirect from the batch that must still perform it.
      expect(isNoWorkspaceRedirectPending()).toBe(true);
      expect(isNoWorkspaceRedirectPending()).toBe(true);
    } finally {
      endNoWorkspaceSaveBatch();
    }
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });
});

describe('NO_WORKSPACE save batch deferral deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    while (isNoWorkspaceSaveBatchActive()) {
      endNoWorkspaceSaveBatch();
    }
    consumeNoWorkspaceRedirectPending();
  });

  it('stops deferring once a batch overruns the deadline', () => {
    vi.useFakeTimers();
    beginNoWorkspaceSaveBatch();
    markNoWorkspaceRedirectPending();

    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    vi.advanceTimersByTime(2);
    // The save never settled; the redirect must not stay deferred forever.
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('re-arms the deadline for a later batch', () => {
    vi.useFakeTimers();
    beginNoWorkspaceSaveBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);

    beginNoWorkspaceSaveBatch();
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('keeps a younger batch deferred after an older batch crosses its cap', () => {
    vi.useFakeTimers();
    const older = beginNoWorkspaceSaveBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2);
    const younger = beginNoWorkspaceSaveBatch();
    try {
      // The older batch is past its own cap; the younger one has only been
      // saving for half a window and must still hold the redirect.
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2 + 1);
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);
      markNoWorkspaceRedirectPending();
      expect(consumeNoWorkspaceRedirectPending()).toBe(false);

      // Once the younger batch's own window closes, the redirect is released.
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2 + 1);
      expect(isNoWorkspaceSaveBatchActive()).toBe(false);
      expect(consumeNoWorkspaceRedirectPending()).toBe(true);
    } finally {
      endNoWorkspaceSaveBatch(younger);
      endNoWorkspaceSaveBatch(older);
    }
  });

  it('gives a batch that starts after an older cap its own window', () => {
    vi.useFakeTimers();
    const older = beginNoWorkspaceSaveBatch();
    // Nothing checked the deadline while the first batch hung, so it is still
    // tracked when the second batch starts.
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);
    const younger = beginNoWorkspaceSaveBatch();
    try {
      // The younger batch's window starts now, not at the older batch's start.
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1);
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);
      vi.advanceTimersByTime(2);
      expect(isNoWorkspaceSaveBatchActive()).toBe(false);
    } finally {
      endNoWorkspaceSaveBatch(younger);
      endNoWorkspaceSaveBatch(older);
    }
  });

  it('ending an expired batch does not release a younger batch', () => {
    vi.useFakeTimers();
    const older = beginNoWorkspaceSaveBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2);
    const younger = beginNoWorkspaceSaveBatch();
    try {
      // The older batch settles late, after its cap. The younger batch is
      // still saving and keeps its own window.
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2 + 1);
      endNoWorkspaceSaveBatch(older);
      expect(isNoWorkspaceSaveBatchActive()).toBe(true);
    } finally {
      endNoWorkspaceSaveBatch(younger);
      endNoWorkspaceSaveBatch(older);
    }
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });
});

describe('NO_WORKSPACE saved-media notice', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    while (isNoWorkspaceSaveBatchActive()) {
      endNoWorkspaceSaveBatch();
    }
    consumeNoWorkspaceRedirectPending();
    window.sessionStorage.clear();
  });

  it('flushes recorded rows before leaving for the no-workspace screen', () => {
    const stalled = beginNoWorkspaceSaveBatch();
    recordNoWorkspaceSavedRows(stalled, 1);

    // Already on the screen: `navigate` skips the location change but still
    // makes every unfinished batch's rows available to the page.
    window.history.pushState({}, '', '/no-workspace');
    try {
      navigateToNoWorkspace();
    } finally {
      window.history.pushState({}, '', '/');
    }

    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
  });

  it('carries rows recorded by a batch that never settles into the notice', () => {
    const stalled = beginNoWorkspaceSaveBatch();
    // The first save calls settled; one more is still hanging and the batch
    // continuation (which would stash them) never runs.
    recordNoWorkspaceSavedRows(stalled, 2);

    // Rows stay in memory while the tab is still on the workspace.
    expect(readNoWorkspaceSavedMedia()).toBeNull();

    // The deferral cap lets an unmarked poll route to /no-workspace; the
    // redirect flushes what already persisted.
    flushNoWorkspaceSavedMedia();
    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);

    // A later settle or redirect must not count the same rows twice.
    flushNoWorkspaceSavedMedia();
    stashNoWorkspaceSavedRows(stalled);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(2);
  });

  it('discards rows from a batch that finished without losing the workspace', () => {
    const batch = beginNoWorkspaceSaveBatch();
    recordNoWorkspaceSavedRows(batch, 2);
    endNoWorkspaceSaveBatch(batch);

    flushNoWorkspaceSavedMedia();
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('does not record a zero or negative row count', () => {
    const batch = beginNoWorkspaceSaveBatch();
    recordNoWorkspaceSavedRows(batch, 0);
    recordNoWorkspaceSavedRows(batch, -1);
    recordNoWorkspaceSavedRows(undefined, 1);

    flushNoWorkspaceSavedMedia();
    expect(readNoWorkspaceSavedMedia()).toBeNull();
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
