import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceSaveBatch,
  clearNoWorkspaceSavedMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceRedirectPending,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  readNoWorkspaceSavedMedia,
  renewNoWorkspaceSaveBatchDeferral,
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

  it('extends the window while an active batch still progresses', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceSaveBatch();

    // A local upload can legitimately run for minutes; progress renews the
    // window instead of letting a poll route away mid-batch.
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1);
    renewNoWorkspaceSaveBatchDeferral(batch);
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(true);
    expect(isNoWorkspaceSaveBatchActive(batch)).toBe(true);
    expect(consumeNoWorkspaceRedirectPending()).toBe(false);

    // Once the progress stops, the renewed window still expires.
    vi.advanceTimersByTime(2);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);
  });

  it('renews a batch whose progress resumes after a stall', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceSaveBatch();
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);
    expect(isNoWorkspaceSaveBatchActive()).toBe(false);

    // The upload was still running and started moving bytes again; the window
    // restarts, because a batch is only abandoned once its progress stops.
    renewNoWorkspaceSaveBatchDeferral(batch);
    expect(isNoWorkspaceSaveBatchActive(batch)).toBe(true);
  });

  it('ignores renewal for a settled batch', () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceSaveBatch();
    endNoWorkspaceSaveBatch(batch);
    renewNoWorkspaceSaveBatchDeferral(batch);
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
