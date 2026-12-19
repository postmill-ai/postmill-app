import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput, type VideoOutput } from './designer.store';
import { usePixelOps } from './use-pixel-ops';

const rebakeMock = vi.hoisted(() => vi.fn(async () => ({ src: '/baked.png', fileId: 'baked-file' })));
const reconcileMock = vi.hoisted(() => vi.fn());

vi.mock('./smart-filters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./smart-filters')>();
  return { ...actual, rebakeSmartFilters: rebakeMock };
});

vi.mock('./raster-layers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./raster-layers')>();
  return { ...actual, reconcileBuffersWithDoc: reconcileMock };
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

const qr = {
  value: 'https://postmill.ai/qa',
  foreground: '#000000',
  background: '#FFFFFF',
  errorCorrection: 'M' as const,
  margin: 4,
};

describe('QR settings through smart-filter rebakes', () => {
  beforeEach(() => {
    rebakeMock.mockClear();
    reconcileMock.mockReset();
  });

  it('preserves editable settings on a static QR layer', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: '', type: 'image', x: 0, y: 0, width: 256, height: 256,
      rotation: 0, opacity: 1, locked: false, hidden: false,
      src: '/qr.png', qr,
    });
    const id = store.getState().doc.outputs[0].children[0].id;
    store.getState().setSelectedIds([id]);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));
    await waitFor(() => expect(store.getState().doc.outputs[0].children[0].src).toBe('/baked.png'));

    expect(rebakeMock).toHaveBeenCalled();
    expect(store.getState().doc.outputs[0].children[0].qr).toEqual(qr);
    expect(store.getState().doc.outputs[0].children[0].smartFilters).toEqual([
      { id: 'blur', params: {} },
    ]);
  });

  it('skips history and reconciles buffers when a rebake write is refused', async () => {
    const pendingBakes: Array<(value: { src: string; fileId: string }) => void> = [];
    const pending = () => new Promise<{ src: string; fileId: string }>((resolve) => {
      pendingBakes.push(resolve);
    });
    rebakeMock.mockImplementationOnce(pending).mockImplementationOnce(pending);
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'filter-layer', type: 'image', x: 0, y: 0, width: 256, height: 256,
      rotation: 0, opacity: 1, locked: false, hidden: false,
      src: '/filter.png', qr,
    });
    store.getState().setSelectedIds(['filter-layer']);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    act(() => result.current.onFilter('blur'));
    await waitFor(() => expect(rebakeMock).toHaveBeenCalled());

    const doc = store.getState().doc;
    const source = doc.outputs[0] as { frozen?: boolean };
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [{ ...source, frozen: true }],
    });
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      pendingBakes.forEach((resolve) => resolve({ src: '/baked.png', fileId: 'baked-file' }));
    });
    await waitFor(() => expect(reconcileMock).toHaveBeenCalled());

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(store.getState().doc.outputs[0].children[0].src).toBe('/filter.png');
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
  });

  it('skips history and reconciles buffers when a rebake target is peer-deleted mid-bake', async () => {
    const pendingBakes: Array<(value: { src: string; fileId: string }) => void> = [];
    const pending = () => new Promise<{ src: string; fileId: string }>((resolve) => {
      pendingBakes.push(resolve);
    });
    rebakeMock.mockImplementationOnce(pending).mockImplementationOnce(pending);
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'filter-layer', type: 'image', x: 0, y: 0, width: 256, height: 256,
      rotation: 0, opacity: 1, locked: false, hidden: false,
      src: '/filter.png', qr,
    });
    store.getState().setSelectedIds(['filter-layer']);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    act(() => result.current.onFilter('blur'));
    await waitFor(() => expect(rebakeMock).toHaveBeenCalled());

    const doc = store.getState().doc;
    const source = doc.outputs[0] as DesignerOutput;
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [{
        ...source,
        children: source.children.filter((element) => element.id !== 'filter-layer'),
      }],
    });
    reconcileMock.mockClear();
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      pendingBakes.forEach((resolve) => resolve({ src: '/baked.png', fileId: 'baked-file' }));
    });
    await waitFor(() => expect(reconcileMock).toHaveBeenCalled());

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(store.getState().doc.outputs[0].children).toHaveLength(0);
    expect(reconcileMock).toHaveBeenCalledWith(store.getState().doc);
  });

  it('preserves editable settings on a still-image video clip', async () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'image');
    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks.find((item) => item.type === 'image')!;
    store.getState().addClip(0, track.id, {
      id: 'qr-clip', startMs: 0, endMs: 4000,
      x: 0, y: 0, width: 256, height: 256,
      src: '/qr.png', qr,
    });
    store.getState().setSelectedClip({ outputIndex: 0, trackId: track.id, clipId: 'qr-clip' });
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));
    const clip = () => (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((item) => item.id === track.id)!.clips[0];
    await waitFor(() => expect(clip().src).toBe('/baked.png'));

    expect(rebakeMock).toHaveBeenCalled();
    expect(clip().qr).toEqual(qr);
    expect(clip().smartFilters).toEqual([{ id: 'blur', params: {} }]);
  });
});


describe('Pixel operations on later pages', () => {
  beforeEach(() => rebakeMock.mockClear());

  it('applies and rebakes a smart filter on the active page only', async () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement({
      id: 'page-2-image', type: 'image', x: 0, y: 0, width: 256, height: 256,
      rotation: 0, opacity: 1, locked: false, hidden: false, src: '/page-2.png',
    });
    store.getState().setSelectedIds(['page-2-image']);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));

    const output = store.getState().doc.outputs[0];
    expect(output.children).toHaveLength(0);
    expect(output.pages![0].children[0]).toMatchObject({
      id: 'page-2-image',
      src: '/baked.png',
      smartFilters: [{ id: 'blur', params: {} }],
    });
    expect(rebakeMock).toHaveBeenCalled();
  });
});
