import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  beginNoWorkspaceSaveBatch,
  clearNoWorkspaceSavedMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceSaveBatchActive,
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
