import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FillLayerInspector } from './fill-layer-inspector';
import { createDesignerStore, type DesignerElement } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
        : fallback,
}));
vi.mock('./use-brand-colors', () => ({ useBrandColors: (): never[] => [] }));

afterEach(cleanup);

const fillLayer = (): DesignerElement => ({
  id: 'fill-1',
  type: 'fill',
  x: 0,
  y: 0,
  width: 400,
  height: 400,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  fillStyle: {
    type: 'gradient',
    gradient: {
      type: 'linear',
      angle: 0,
      stops: [
        { offset: 0, color: '#112233' },
        { offset: 1, color: '#FFFFFF' },
      ],
    },
  },
});

describe('FillLayerInspector gradient history', () => {
  it('writes a stop drag silently and commits one history entry on release', () => {
    const store = createDesignerStore(400, 400);
    const layer = fillLayer();
    act(() => {
      store.getState().addElement(layer);
    });
    const before = store.getState().doc;
    const historyBefore = store.getState().history.length;
    render(<FillLayerInspector element={layer} ids={[layer.id]} store={store} />);

    const stop = screen.getByRole('button', { name: 'Gradient stop 1' });
    act(() => {
      fireEvent.pointerDown(stop, { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 20 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 30 });
    });
    expect(store.getState().history.length).toBe(historyBefore);

    act(() => {
      fireEvent.pointerUp(stop, { pointerId: 1 });
    });
    expect(store.getState().history.length).toBe(historyBefore + 1);

    act(() => store.getState().undo());
    expect(store.getState().doc).toBe(before);
  });

  it('commits an added stop as one history entry', () => {
    const store = createDesignerStore(400, 400);
    const layer = fillLayer();
    act(() => {
      store.getState().addElement(layer);
    });
    const historyBefore = store.getState().history.length;
    render(<FillLayerInspector element={layer} ids={[layer.id]} store={store} />);

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));
    });

    expect(store.getState().history.length).toBe(historyBefore + 1);
  });
});
