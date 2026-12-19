import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type VideoOutput } from './designer.store';
import { usePixelOps } from './use-pixel-ops';

/**
 * Filter-menu smart filters write the clip's recipe and then re-bake its
 * pixels. On a locked track both writes are refused up front, so the clip is
 * untouched, no bake runs, and no empty undo entry is committed.
 */

const rebakeMock = vi.hoisted(() => vi.fn(async () => ({ src: '/baked.png', fileId: 'baked-file' })));

vi.mock('./smart-filters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./smart-filters')>();
  return { ...actual, rebakeSmartFilters: rebakeMock };
});

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const storeWithClip = (locked: boolean) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  store.getState().addTrack(0, 'image');
  const track = (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((candidate) => candidate.type === 'image')!;
  store.getState().addClip(0, track.id, {
    id: 'filter-clip',
    startMs: 0,
    endMs: 4000,
    x: 0,
    y: 0,
    width: 256,
    height: 256,
    opacity: 1,
    src: '/source.png',
  });
  if (locked) store.getState().setTrackLocked(0, track.id, true);
  store.getState().setSelectedClip({ outputIndex: 0, trackId: track.id, clipId: 'filter-clip' });
  const clip = () =>
    (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((candidate) => candidate.id === track.id)!
      .clips.find((candidate) => candidate.id === 'filter-clip')!;
  return { store, clip };
};

describe('smart filters on a locked track', () => {
  beforeEach(() => rebakeMock.mockClear());

  it('makes no change and leaves no history entry', async () => {
    const { store, clip } = storeWithClip(true);
    const before = clip();
    const depth = store.getState().history.length;
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));

    expect(clip()).toBe(before);
    expect(clip().smartFilters).toBeUndefined();
    expect(clip().src).toBe('/source.png');
    expect(store.getState().history.length).toBe(depth);
    expect(rebakeMock).not.toHaveBeenCalled();
  });

  it('still applies the filter once the track is unlocked', async () => {
    const { store, clip } = storeWithClip(false);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));

    expect(clip().smartFilters).toEqual([{ id: 'blur', params: {} }]);
    expect(clip().src).toBe('/baked.png');
  });
});
