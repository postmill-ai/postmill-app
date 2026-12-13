import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NO_WORKSPACE_SAVED_MEDIA_KEY,
  beginNoWorkspaceMediaSaveBatch,
  clearNoWorkspaceSavedMedia,
  flushNoWorkspaceSavedMedia,
  navigateToNoWorkspace,
  readNoWorkspaceSavedMedia,
  stashNoWorkspaceSavedMedia,
} from './no.workspace';

const originalLocation = window.location;

let fakeLocation: { pathname: string; href: string };

const stubLocation = (pathname = '/posts/post') => {
  fakeLocation = { pathname, href: '' };
  Object.defineProperty(window, 'location', {
    value: fakeLocation,
    writable: true,
    configurable: true,
  });
};

beforeEach(() => {
  window.sessionStorage.clear();
  stubLocation();
});

afterEach(() => {
  window.sessionStorage.clear();
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
    configurable: true,
  });
});

describe('saved-media handoff storage', () => {
  it('merges overlapping handoffs instead of hiding the earlier rows', () => {
    stashNoWorkspaceSavedMedia({ count: 2, names: ['a.png', 'b.png'] });
    stashNoWorkspaceSavedMedia({ count: 1, names: ['b.png', 'c.png'] });

    expect(readNoWorkspaceSavedMedia()).toEqual({
      count: 3,
      names: ['a.png', 'b.png', 'c.png'],
    });
  });

  it('ignores empty and non-positive handoffs', () => {
    stashNoWorkspaceSavedMedia({ count: 0, names: ['a.png'] });
    stashNoWorkspaceSavedMedia({ count: -1 });
    stashNoWorkspaceSavedMedia({ count: Number.NaN });

    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('treats corrupt or empty storage as no handoff', () => {
    window.sessionStorage.setItem(NO_WORKSPACE_SAVED_MEDIA_KEY, 'not json');
    expect(readNoWorkspaceSavedMedia()).toBeNull();

    window.sessionStorage.setItem(
      NO_WORKSPACE_SAVED_MEDIA_KEY,
      JSON.stringify({ count: 0, names: [] })
    );
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('drops file names it cannot render', () => {
    window.sessionStorage.setItem(
      NO_WORKSPACE_SAVED_MEDIA_KEY,
      JSON.stringify({ count: 2, names: ['a.png', 4, '', null] })
    );

    expect(readNoWorkspaceSavedMedia()).toEqual({ count: 2, names: ['a.png'] });
  });

  it('clears the handoff on request', () => {
    stashNoWorkspaceSavedMedia({ count: 1, names: ['a.png'] });
    clearNoWorkspaceSavedMedia();

    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });
});

describe('unfinished media-save batches', () => {
  it('counts each persisted row', () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');
    batch.recordSaved('b.png');

    expect(flushNoWorkspaceSavedMedia()).toBe(2);
    expect(readNoWorkspaceSavedMedia()).toEqual({
      count: 2,
      names: ['a.png', 'b.png'],
    });
  });

  it('never reports rows from a batch that finished normally', () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');
    batch.settle();

    expect(flushNoWorkspaceSavedMedia()).toBe(0);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });

  it('flushes a batch only once', () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');

    expect(flushNoWorkspaceSavedMedia()).toBe(1);
    expect(flushNoWorkspaceSavedMedia()).toBe(0);
    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
  });

  it('ignores a late record from a batch that was already flushed', () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');
    flushNoWorkspaceSavedMedia();
    batch.recordSaved('b.png');
    batch.settle();

    expect(readNoWorkspaceSavedMedia()).toEqual({ count: 1, names: ['a.png'] });
  });
});

describe('navigateToNoWorkspace', () => {
  it('flushes saved rows before leaving the workspace', () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');

    navigateToNoWorkspace();

    expect(readNoWorkspaceSavedMedia()?.count).toBe(1);
    expect(fakeLocation.href).toBe('/no-workspace');
  });

  it('does not navigate when the tab is already on the no-workspace screen', () => {
    stubLocation('/no-workspace');

    navigateToNoWorkspace();

    expect(fakeLocation.href).toBe('');
  });
});
