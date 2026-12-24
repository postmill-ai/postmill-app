import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerElement, type DesignerOutput, type VideoOutput } from './designer.store';
import { usePaintTools } from './use-paint-tools';

const stampMock = vi.hoisted(() => vi.fn());
const commitMock = vi.hoisted(() => vi.fn());
const reconcileMock = vi.hoisted(() => vi.fn());
const context = {} as CanvasRenderingContext2D;
const canvas = { getContext: () => context } as unknown as HTMLCanvasElement;

vi.mock('./raster-layers', () => ({
  ensureBuffer: () => canvas,
  getBuffer: () => canvas,
  commitBuffer: commitMock,
  buildRasterElement: vi.fn(),
  captureLayerPixels: vi.fn(),
  reconcileBuffersWithDoc: reconcileMock,
}));

vi.mock('./paint-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paint-engine')>();
  return {
    ...actual,
    stamp: stampMock,
    stampPositions: () => [{ x: 15, y: 15 }],
  };
});

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const elementOf = (
  store: ReturnType<typeof createDesignerStore>,
  id: string
): DesignerElement =>
  (store.getState().doc.outputs[0] as DesignerOutput).children.find(
    (element) => element.id === id
  )!;

const clipOf = (
  store: ReturnType<typeof createDesignerStore>,
  trackId: string,
  clipId: string
) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.id === trackId)!
    .clips.find((clip) => clip.id === clipId)!;

const mountPaintHook = (store: ReturnType<typeof createDesignerStore>) =>
  renderHook(() =>
    usePaintTools({
      store,
      output: store.getState().doc.outputs[0] as DesignerOutput,
      stageRef: { current: null },
      fetchFn: vi.fn(),
    })
  );

const beginStroke = (
  result: ReturnType<typeof mountPaintHook>['result'],
  x = 20,
  y = 30
) => {
  act(() => {
    result.current.beginPaint('brush', { x, y }, new MouseEvent('mousedown') as never);
  });
};

const startPendingCommit = (
  result: ReturnType<typeof mountPaintHook>['result'],
  pending: ReturnType<typeof deferred<{ src: string; fileId: string } | null>>
): Promise<void> => {
  commitMock.mockReturnValueOnce(pending.promise);
  let promise!: Promise<void>;
  act(() => {
    promise = result.current.endPaint();
  });
  return promise;
};

describe('usePaintTools overlapping strokes', () => {
  beforeEach(() => {
    stampMock.mockClear();
    commitMock.mockReset();
    reconcileMock.mockReset();
  });

  it('keeps an in-flight layer commit on its layer when a mask stroke starts elsewhere', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'layer-a', type: 'raster', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().addElement({
      id: 'mask-owner', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/owner.png',
    });
    store.getState().setSelectedIds(['layer-a']);
    const { result } = mountPaintHook(store);

    beginStroke(result);
    const first = deferred<{ src: string; fileId: string } | null>();
    const firstPending = startPendingCommit(result, first);

    store.getState().setMaskTarget('mask-owner');
    beginStroke(result, 5, 5);
    const second = deferred<{ src: string; fileId: string } | null>();
    const secondPending = startPendingCommit(result, second);

    await act(async () => {
      first.resolve({ src: '/layer-a.png', fileId: 'layer-a-file' });
      await firstPending;
    });
    expect(elementOf(store, 'layer-a').src).toBe('/layer-a.png');
    expect(elementOf(store, 'layer-a').fileId).toBe('layer-a-file');
    expect(elementOf(store, 'mask-owner').maskSrc).toBeUndefined();

    await act(async () => {
      second.resolve({ src: '/mask-owner.png', fileId: 'mask-owner-file' });
      await secondPending;
    });
    expect(elementOf(store, 'mask-owner').maskSrc).toBe('/mask-owner.png');
    expect(elementOf(store, 'mask-owner').maskFileId).toBe('mask-owner-file');
  });

  it('keeps in-flight mask strokes on their own owners when mask targeting changes', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'mask-a', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/a.png',
    });
    store.getState().addElement({
      id: 'mask-b', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/b.png',
    });
    store.getState().setMaskTarget('mask-a');
    const { result } = mountPaintHook(store);

    beginStroke(result);
    const first = deferred<{ src: string; fileId: string } | null>();
    const firstPending = startPendingCommit(result, first);

    store.getState().setMaskTarget('mask-b');
    beginStroke(result, 5, 5);
    const second = deferred<{ src: string; fileId: string } | null>();
    const secondPending = startPendingCommit(result, second);

    await act(async () => {
      first.resolve({ src: '/mask-a.png', fileId: 'mask-a-file' });
      await firstPending;
    });
    expect(elementOf(store, 'mask-a').maskSrc).toBe('/mask-a.png');
    expect(elementOf(store, 'mask-b').maskSrc).toBeUndefined();

    await act(async () => {
      second.resolve({ src: '/mask-b.png', fileId: 'mask-b-file' });
      await secondPending;
    });
    expect(elementOf(store, 'mask-a').maskSrc).toBe('/mask-a.png');
    expect(elementOf(store, 'mask-b').maskSrc).toBe('/mask-b.png');
  });

  it('commits a pending clip paint to its clip after a mask stroke starts on another clip', async () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'raster');
    store.getState().addTrack(0, 'image');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const rasterTrack = output.tracks.find((track) => track.type === 'raster')!;
    const imageTrack = output.tracks.find((track) => track.type === 'image')!;
    store.getState().addClip(0, rasterTrack.id, {
      id: 'paint-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().addClip(0, imageTrack.id, {
      id: 'mask-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setPlayhead(1000);
    const { result } = mountPaintHook(store);

    beginStroke(result);
    const first = deferred<{ src: string; fileId: string } | null>();
    const firstPending = startPendingCommit(result, first);

    store.getState().setMaskTarget('mask-clip');
    beginStroke(result, 5, 5);
    const second = deferred<{ src: string; fileId: string } | null>();
    const secondPending = startPendingCommit(result, second);

    await act(async () => {
      first.resolve({ src: '/paint-clip.png', fileId: 'paint-clip-file' });
      await firstPending;
    });
    expect(clipOf(store, rasterTrack.id, 'paint-clip').src).toBe('/paint-clip.png');
    expect(clipOf(store, rasterTrack.id, 'paint-clip').fileId).toBe('paint-clip-file');
    expect(clipOf(store, imageTrack.id, 'mask-clip').maskSrc).toBeUndefined();

    await act(async () => {
      second.resolve({ src: '/mask-clip.png', fileId: 'mask-clip-file' });
      await secondPending;
    });
    expect(clipOf(store, imageTrack.id, 'mask-clip').maskSrc).toBe('/mask-clip.png');
    expect(clipOf(store, imageTrack.id, 'mask-clip').maskFileId).toBe('mask-clip-file');
  });

  it('commits a pending clip paint to its original track when a newer stroke uses another track', async () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'raster');
    store.getState().addTrack(0, 'raster');
    const [firstTrack, secondTrack] = (store.getState().doc.outputs[0] as VideoOutput)
      .tracks.filter((track) => track.type === 'raster');
    store.getState().addClip(0, firstTrack.id, {
      id: 'clip-one', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().addClip(0, secondTrack.id, {
      id: 'clip-two', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setTrackLocked(0, firstTrack.id, true);
    store.getState().setPlayhead(1000);
    const { result } = mountPaintHook(store);

    beginStroke(result);
    const first = deferred<{ src: string; fileId: string } | null>();
    const firstPending = startPendingCommit(result, first);

    store.getState().setTrackLocked(0, firstTrack.id, false);
    beginStroke(result, 5, 5);
    const second = deferred<{ src: string; fileId: string } | null>();
    const secondPending = startPendingCommit(result, second);

    await act(async () => {
      first.resolve({ src: '/clip-two.png', fileId: 'clip-two-file' });
      await firstPending;
    });
    expect(clipOf(store, secondTrack.id, 'clip-two').src).toBe('/clip-two.png');
    expect(clipOf(store, firstTrack.id, 'clip-one').src).toBeUndefined();

    await act(async () => {
      second.resolve({ src: '/clip-one.png', fileId: 'clip-one-file' });
      await secondPending;
    });
    expect(clipOf(store, firstTrack.id, 'clip-one').src).toBe('/clip-one.png');
    expect(clipOf(store, secondTrack.id, 'clip-two').src).toBe('/clip-two.png');
  });
});
