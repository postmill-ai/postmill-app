import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDesignerActions, type DesignerActionCtx } from './actions';
import { createDesignerStore } from './designer.store';

const stubCtx = (): DesignerActionCtx => ({
  showSafeZones: false,
  showRulers: false,
  showPagesBar: false,
  aiActive: false,
  canShare: false,
  collabEnabled: false,
  inModal: false,
  canEditPixels: () => false,
  hasLastFilter: () => false,
  lastFilterLabel: () => '',
  hasSmartFilters: () => false,
} as unknown as DesignerActionCtx);

describe('Layer Arrange alignment history', () => {
  it('creates one independent Undo entry per alignment', () => {
    const store = createDesignerStore(500, 400);
    store.getState().addElement({
      id: 'layer', type: 'shape', shape: 'rect', x: 20, y: 30, width: 100, height: 80,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    const original = store.getState().doc.outputs[0].children;
    const historyLength = store.getState().history.length;
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'align-right')!.run());
    const alignedRight = store.getState().doc.outputs[0].children;
    expect(alignedRight[0]).toMatchObject({ x: 400, y: 30 });
    expect(store.getState().history).toHaveLength(historyLength + 1);

    act(() => result.current.find((action) => action.id === 'align-bottom')!.run());
    expect(store.getState().doc.outputs[0].children[0]).toMatchObject({ x: 400, y: 320 });
    expect(store.getState().history).toHaveLength(historyLength + 2);

    act(() => store.getState().undo());
    expect(store.getState().doc.outputs[0].children).toEqual(alignedRight);
    act(() => store.getState().undo());
    expect(store.getState().doc.outputs[0].children).toEqual(original);
  });

  it('does not add history for an empty selection', () => {
    const store = createDesignerStore();
    const historyLength = store.getState().history.length;
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'align-left')!.run());

    expect(store.getState().history).toHaveLength(historyLength);
  });
});
