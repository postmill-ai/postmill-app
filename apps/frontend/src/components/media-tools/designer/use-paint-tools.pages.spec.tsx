import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput, type VideoOutput } from './designer.store';
import { usePaintTools } from './use-paint-tools';

const stampMock = vi.hoisted(() => vi.fn());
const commitMock = vi.hoisted(() => vi.fn());
const reconcileMock = vi.hoisted(() => vi.fn());
const toasterShowMock = vi.hoisted(() => vi.fn());
const tMock = vi.hoisted(() => vi.fn((_key: string, fallback: string) => fallback));
const context = {} as CanvasRenderingContext2D;
const canvas = { getContext: () => context } as unknown as HTMLCanvasElement;

vi.mock('./raster-layers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./raster-layers')>();
  return {
    ...actual,
    ensureBuffer: () => canvas,
    getBuffer: () => canvas,
    commitBuffer: commitMock,
    buildRasterElement: vi.fn(),
    captureLayerPixels: vi.fn(),
    reconcileBuffersWithDoc: reconcileMock,
  };
});

vi.mock('./paint-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paint-engine')>();
  return {
    ...actual,
    stamp: stampMock,
    stampPositions: () => [{ x: 15, y: 15 }],
  };
});

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShowMock }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => tMock,
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('usePaintTools active-page painting', () => {
  beforeEach(() => {
    stampMock.mockClear();
    commitMock.mockReset();
    reconcileMock.mockReset();
    toasterShowMock.mockReset();
    tMock.mockClear();
  });

  it('continues a raster stroke on a later page', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement({
      id: 'paint-2', type: 'raster', x: 10, y: 20, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['paint-2']);
    const output = store.getState().doc.outputs[0] as DesignerOutput;
    const { result } = renderHook(() => usePaintTools({
      store,
      output,
      stageRef: { current: null },
      fetchFn: vi.fn(),
    }));

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    act(() => result.current.movePaint('brush', { x: 25, y: 35 }));

    expect(stampMock).toHaveBeenCalledTimes(2);
    expect(store.getState().doc.outputs[0].children).toHaveLength(0);
  });

  const mountPaintHook = (
    store: ReturnType<typeof createDesignerStore>,
    fetchFn = vi.fn()
  ) => ({
    ...renderHook(() => usePaintTools({
      store,
      output: store.getState().doc.outputs[0] as DesignerOutput,
      stageRef: { current: null },
      fetchFn,
    })),
    fetchFn,
  });

  const freezeActiveOutput = (store: ReturnType<typeof createDesignerStore>) => {
    const doc = store.getState().doc;
    const source = doc.outputs[0] as DesignerOutput;
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [{ ...source, frozen: true }],
    });
  };

  const removeLayerFromDoc = (store: ReturnType<typeof createDesignerStore>, layerId: string) => {
    const doc = store.getState().doc;
    const source = doc.outputs[0] as DesignerOutput;
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [{
        ...source,
        children: source.children.filter((element) => element.id !== layerId),
      }],
    });
  };

  it('skips history and reconciles buffers when a paint flush is refused', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'paint-1', type: 'raster', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['paint-1']);
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => freezeActiveOutput(store));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      commit.resolve({ src: '/painted.png', fileId: 'painted-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/painted-file', { method: 'DELETE' });
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('skips history and reconciles buffers when a mask paint flush is refused', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'mask-owner', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/owner.png',
    });
    store.getState().setSelectedIds(['mask-owner']);
    store.getState().setMaskTarget('mask-owner');
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => freezeActiveOutput(store));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      commit.resolve({ src: '/mask.png', fileId: 'mask-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/mask-file', { method: 'DELETE' });
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('warns that the upload remains stored when refused paint cleanup is refused', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'paint-1', type: 'raster', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['paint-1']);
    const fetchFn = vi.fn().mockResolvedValue({ ok: false });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => freezeActiveOutput(store));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;

    await act(async () => {
      commit.resolve({ src: '/painted.png', fileId: 'painted-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/painted-file', { method: 'DELETE' });
    expect(tMock).toHaveBeenCalledWith('designer_layer_cleanup_failed', expect.any(String));
    expect(toasterShowMock).toHaveBeenCalledWith(expect.any(String), 'warning');
  });

  it('cleans up a refused raster-clip paint upload', async () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'raster');
    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((candidate) => candidate.type === 'raster')!;
    store.getState().addClip(0, track.id, {
      id: 'paint-clip', startMs: 0, endMs: 4000, x: 0, y: 0, width: 100, height: 100, opacity: 1,
    });
    store.getState().setPlayhead(1000);
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => store.getState().setTrackLocked(0, track.id, true));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;

    await act(async () => {
      commit.resolve({ src: '/painted.png', fileId: 'clip-painted-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/clip-painted-file', { method: 'DELETE' });
    const clip = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((candidate) => candidate.id === track.id)!
      .clips.find((candidate) => candidate.id === 'paint-clip')!;
    expect(clip.src).toBeUndefined();
  });

  it('skips history and reconciles buffers when a paint target is peer-deleted mid-upload', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'paint-1', type: 'raster', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['paint-1']);
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => removeLayerFromDoc(store, 'paint-1'));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      commit.resolve({ src: '/painted.png', fileId: 'painted-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(store.getState().doc.outputs[0].children).toHaveLength(0);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/painted-file', { method: 'DELETE' });
  });

  it('skips history and reconciles buffers when a mask owner is peer-deleted mid-upload', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'mask-owner', type: 'image', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/owner.png',
    });
    store.getState().setSelectedIds(['mask-owner']);
    store.getState().setMaskTarget('mask-owner');
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const { result } = mountPaintHook(store, fetchFn);

    act(() => result.current.beginPaint('brush', { x: 20, y: 30 }, new MouseEvent('mousedown')));
    const commit = deferred<{ src: string; fileId: string } | null>();
    commitMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endPaint();
    });

    act(() => removeLayerFromDoc(store, 'mask-owner'));
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      commit.resolve({ src: '/mask.png', fileId: 'mask-file' });
      await pending;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(store.getState().doc.outputs[0].children).toHaveLength(0);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(fetchFn).toHaveBeenCalledWith('/files/mask-file', { method: 'DELETE' });
  });
});
