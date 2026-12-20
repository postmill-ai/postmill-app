import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput } from './designer.store';
import { usePixelOps } from './use-pixel-ops';

const getBufferMock = vi.hoisted(() => vi.fn());
const commitBufferMock = vi.hoisted(() => vi.fn());
const reconcileMock = vi.hoisted(() => vi.fn());
const toasterShowMock = vi.hoisted(() => vi.fn());

vi.mock('./raster-layers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./raster-layers')>();
  return {
    ...actual,
    getBuffer: getBufferMock,
    commitBuffer: commitBufferMock,
    reconcileBuffersWithDoc: reconcileMock,
  };
});

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShowMock }),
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

const canvas = {
  width: 100,
  height: 100,
  getContext: () => ({
    getImageData: () => ({
      data: new Uint8ClampedArray(100 * 100 * 4),
      width: 100,
      height: 100,
    }),
    putImageData: vi.fn(),
  }),
} as unknown as HTMLCanvasElement;

const addRasterLayer = (store: ReturnType<typeof createDesignerStore>, id = 'raster-layer') => {
  store.getState().addElement({
    id,
    type: 'raster',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
  });
  store.getState().setSelectedIds([id]);
};

describe('applyToLayer late commits', () => {
  beforeEach(() => {
    getBufferMock.mockReset();
    getBufferMock.mockReturnValue(canvas);
    commitBufferMock.mockReset();
    reconcileMock.mockReset();
    toasterShowMock.mockClear();
  });

  it('saves a fill/stroke/filter result on the page it was started on after a page switch', async () => {
    const store = createDesignerStore(400, 400);
    store.getState().addPage();
    addRasterLayer(store);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn().mockResolvedValue({ ok: true }) }));

    const commit = deferred<{ src: string; fileId: string }>();
    commitBufferMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.applyToLayer(() => {});
    });
    await waitFor(() => expect(commitBufferMock).toHaveBeenCalled());

    act(() => store.getState().setCurrentPage(0));
    const historyBefore = store.getState().history.length;

    let applied = false;
    await act(async () => {
      commit.resolve({ src: '/edited.png', fileId: 'edited-file' });
      applied = await pending;
    });

    const output = store.getState().doc.outputs[0] as DesignerOutput;
    expect(applied).toBe(true);
    expect(output.children).toHaveLength(0);
    expect(output.pages![0].children[0]).toMatchObject({
      id: 'raster-layer',
      src: '/edited.png',
      fileId: 'edited-file',
    });
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('saves a fill/stroke/filter result on the format it was started on after an output switch', async () => {
    const store = createDesignerStore(400, 400);
    addRasterLayer(store);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn().mockResolvedValue({ ok: true }) }));

    const commit = deferred<{ src: string; fileId: string }>();
    commitBufferMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.applyToLayer(() => {});
    });
    await waitFor(() => expect(commitBufferMock).toHaveBeenCalled());

    act(() => {
      expect(store.getState().addOutput(
        { formatId: 'custom', name: 'Format 2', width: 400, height: 400 },
        { linkContent: false }
      )).toBe(true);
    });
    const historyBefore = store.getState().history.length;

    let applied = false;
    await act(async () => {
      commit.resolve({ src: '/edited.png', fileId: 'edited-file' });
      applied = await pending;
    });

    const first = store.getState().doc.outputs[0] as DesignerOutput;
    const second = store.getState().doc.outputs[1] as DesignerOutput;
    expect(applied).toBe(true);
    expect(first.children[0]).toMatchObject({
      id: 'raster-layer',
      src: '/edited.png',
      fileId: 'edited-file',
    });
    expect(second.children[0].src).toBeUndefined();
    expect(store.getState().currentOutput).toBe(1);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('propagates a page-1 fill result to linked formats after an output switch', async () => {
    const store = createDesignerStore(400, 400);
    addRasterLayer(store, 'raster-layer');
    expect(store.getState().addOutput(
      { formatId: 'custom', name: 'Format 2', width: 400, height: 400 }
    )).toBe(true);
    store.getState().setCurrentOutput(0);
    store.getState().setSelectedIds(['raster-layer']);
    const linkedId = (store.getState().doc.outputs[1] as DesignerOutput).children[0].id;
    expect((store.getState().doc.outputs[1] as DesignerOutput).children[0].originId)
      .toBe((store.getState().doc.outputs[0] as DesignerOutput).children[0].originId);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn().mockResolvedValue({ ok: true }) }));

    const commit = deferred<{ src: string; fileId: string }>();
    commitBufferMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.applyToLayer(() => {});
    });
    await waitFor(() => expect(commitBufferMock).toHaveBeenCalled());

    act(() => store.getState().setCurrentOutput(1));
    const historyBefore = store.getState().history.length;

    let applied = false;
    await act(async () => {
      commit.resolve({ src: '/edited.png', fileId: 'edited-file' });
      applied = await pending;
    });

    const source = store.getState().doc.outputs[0] as DesignerOutput;
    const linked = store.getState().doc.outputs[1] as DesignerOutput;
    expect(applied).toBe(true);
    expect(source.children[0]).toMatchObject({
      id: 'raster-layer',
      src: '/edited.png',
      fileId: 'edited-file',
    });
    expect(linked.children[0]).toMatchObject({
      id: linkedId,
      src: '/edited.png',
      fileId: 'edited-file',
    });
    expect(store.getState().currentOutput).toBe(1);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('keeps a later-page fill result local to its captured output and page', async () => {
    const store = createDesignerStore(400, 400);
    store.getState().addPage();
    addRasterLayer(store, 'page-2-layer');
    expect(store.getState().addOutput(
      { formatId: 'custom', name: 'Format 2', width: 400, height: 400 }
    )).toBe(true);
    store.getState().setCurrentOutput(0);
    store.getState().setCurrentPage(1);
    store.getState().setSelectedIds(['page-2-layer']);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn().mockResolvedValue({ ok: true }) }));

    const commit = deferred<{ src: string; fileId: string }>();
    commitBufferMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.applyToLayer(() => {});
    });
    await waitFor(() => expect(commitBufferMock).toHaveBeenCalled());

    act(() => store.getState().setCurrentOutput(1));
    const historyBefore = store.getState().history.length;

    let applied = false;
    await act(async () => {
      commit.resolve({ src: '/edited.png', fileId: 'edited-file' });
      applied = await pending;
    });

    const source = store.getState().doc.outputs[0] as DesignerOutput;
    const linked = store.getState().doc.outputs[1] as DesignerOutput;
    expect(applied).toBe(true);
    expect(source.pages![0].children[0]).toMatchObject({
      id: 'page-2-layer',
      src: '/edited.png',
      fileId: 'edited-file',
    });
    expect(source.children).toHaveLength(0);
    expect(linked.pages![0].children[0].src).toBeUndefined();
    expect(linked.children).toHaveLength(0);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    expect(toasterShowMock).not.toHaveBeenCalled();
  });

  it('refuses a frozen target without history and shows a warning', async () => {
    const store = createDesignerStore(400, 400);
    addRasterLayer(store);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn().mockResolvedValue({ ok: true }) }));

    const commit = deferred<{ src: string; fileId: string }>();
    commitBufferMock.mockReturnValueOnce(commit.promise);
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.applyToLayer(() => {});
    });
    await waitFor(() => expect(commitBufferMock).toHaveBeenCalled());

    const doc = store.getState().doc;
    const output = doc.outputs[0] as DesignerOutput;
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [{ ...output, frozen: true }],
    });
    const historyBefore = store.getState().history.length;

    let applied = true;
    await act(async () => {
      commit.resolve({ src: '/edited.png', fileId: 'edited-file' });
      applied = await pending;
    });

    const frozen = store.getState().doc.outputs[0] as DesignerOutput;
    expect(applied).toBe(false);
    expect(frozen.children[0].src).toBeUndefined();
    expect(store.getState().history).toHaveLength(historyBefore);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
    expect(toasterShowMock).toHaveBeenCalledWith(
      "Couldn't save that layer. It may be missing, locked, or frozen.",
      'warning'
    );
  });
});
