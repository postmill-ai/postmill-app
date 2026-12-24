import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput, type VideoOutput } from './designer.store';
import { usePaintTools } from './use-paint-tools';

/**
 * Paint resolves its target in a video document through a raster CLIP. A
 * locked track refuses the stroke the same way every other clip-write surface
 * does: no document change and no history entry.
 */

const commitBufferMock = vi.hoisted(() =>
  vi.fn(async () => ({ src: '/painted.png', fileId: 'painted-file' }))
);

vi.mock('./raster-layers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./raster-layers')>();
  return { ...actual, commitBuffer: commitBufferMock };
});

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const videoStore = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  return store;
};

const rasterTracks = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks.filter((track) => track.type === 'raster');

const clipOf = (
  store: ReturnType<typeof createDesignerStore>,
  trackId: string,
  clipId: string
) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.id === trackId)!
    .clips.find((clip) => clip.id === clipId)!;

const hookFor = (store: ReturnType<typeof createDesignerStore>) =>
  renderHook(() =>
    usePaintTools({
      store,
      stageRef: { current: null },
      output: store.getState().doc.outputs[0] as DesignerOutput,
      fetchFn: vi.fn(),
    })
  );

const stroke = async (
  result: ReturnType<typeof hookFor>['result'],
  toolId = 'brush'
) => {
  await act(async () => {
    result.current.beginPaint(toolId, { x: 10, y: 10 }, new MouseEvent('mousedown') as never);
    await result.current.endPaint();
  });
};

describe('paint tools on locked tracks', () => {
  beforeEach(() => commitBufferMock.mockClear());

  it('refuses a stroke when every raster track is locked', async () => {
    const store = videoStore();
    store.getState().addTrack(0, 'raster');
    const [track] = rasterTracks(store);
    store.getState().addClip(0, track.id, {
      id: 'paint-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setTrackLocked(0, track.id, true);
    store.getState().setPlayhead(1000);
    const doc = store.getState().doc;
    const depth = store.getState().history.length;
    const { result } = hookFor(store);

    await stroke(result);

    expect(store.getState().doc).toBe(doc);
    expect(store.getState().history.length).toBe(depth);
    expect(commitBufferMock).not.toHaveBeenCalled();
  });

  it('paints into the first unlocked raster track instead of a locked one', async () => {
    const store = videoStore();
    store.getState().addTrack(0, 'raster');
    store.getState().addTrack(0, 'raster');
    const [lockedTrack, unlockedTrack] = rasterTracks(store);
    store.getState().addClip(0, unlockedTrack.id, {
      id: 'paint-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setTrackLocked(0, lockedTrack.id, true);
    store.getState().setPlayhead(1000);
    const depth = store.getState().history.length;
    const { result } = hookFor(store);

    await stroke(result);

    expect(clipOf(store, unlockedTrack.id, 'paint-clip').src).toBe('/painted.png');
    expect(store.getState().history.length).toBe(depth + 1);
  });

  it('refuses to paint a clip mask on a locked track', async () => {
    const store = videoStore();
    store.getState().addTrack(0, 'image');
    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((candidate) => candidate.type === 'image')!;
    store.getState().addClip(0, track.id, {
      id: 'mask-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setTrackLocked(0, track.id, true);
    store.getState().setMaskTarget('mask-clip');
    const doc = store.getState().doc;
    const depth = store.getState().history.length;
    const { result } = hookFor(store);

    await stroke(result);

    expect(store.getState().doc).toBe(doc);
    expect(store.getState().history.length).toBe(depth);
    expect(commitBufferMock).not.toHaveBeenCalled();
  });
});
