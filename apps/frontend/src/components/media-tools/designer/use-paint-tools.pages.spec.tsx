import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput } from './designer.store';
import { usePaintTools } from './use-paint-tools';

const stampMock = vi.hoisted(() => vi.fn());
const context = {} as CanvasRenderingContext2D;
const canvas = { getContext: () => context } as unknown as HTMLCanvasElement;

vi.mock('./raster-layers', () => ({
  ensureBuffer: () => canvas,
  getBuffer: () => canvas,
  commitBuffer: vi.fn(),
  buildRasterElement: vi.fn(),
  captureLayerPixels: vi.fn(),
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

describe('usePaintTools active-page painting', () => {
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
});
