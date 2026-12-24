import type { DesignerOutput } from './designer.store';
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
    const original = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const historyLength = store.getState().history.length;
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'align-right')!.run());
    const alignedRight = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(alignedRight[0]).toMatchObject({ x: 400, y: 30 });
    expect(store.getState().history).toHaveLength(historyLength + 1);

    act(() => result.current.find((action) => action.id === 'align-bottom')!.run());
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0]).toMatchObject({ x: 400, y: 320 });
    expect(store.getState().history).toHaveLength(historyLength + 2);

    act(() => store.getState().undo());
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(alignedRight);
    act(() => store.getState().undo());
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(original);
  });

  it('does not add history for an empty selection', () => {
    const store = createDesignerStore();
    const historyLength = store.getState().history.length;
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'align-left')!.run());

    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('does not dirty or add history when distribution leaves a group and its members in place', () => {
    const store = createDesignerStore();
    for (const [id, position] of [['a', 100], ['b', 300]] as const) {
      store.getState().addElement({
        id, type: 'shape', shape: 'rect', x: position, y: position, width: 100, height: 100,
        rotation: 0, opacity: 1, locked: false, hidden: false,
      });
    }
    store.getState().groupSelection(['a', 'b']);
    store.getState().setSelectedIds((store.getState().doc.outputs[0] as DesignerOutput).children.map((el) => el.id));
    store.getState().markSaved();
    const before = store.getState();
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'distribute-h-gaps')!.run());
    act(() => result.current.find((action) => action.id === 'distribute-v-gaps')!.run());

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().historyIndex).toBe(before.historyIndex);
    expect(store.getState().isDirty).toBe(false);
  });

  it('commits one Undo entry when distribution moves a layer', () => {
    const store = createDesignerStore();
    for (const [id, position] of [['a', 0], ['b', 10], ['c', 300]] as const) {
      store.getState().addElement({
        id, type: 'shape', shape: 'rect', x: position, y: 0, width: 100, height: 100,
        rotation: 0, opacity: 1, locked: false, hidden: false,
      });
    }
    store.getState().setSelectedIds(['a', 'b', 'c']);
    store.getState().markSaved();
    const before = store.getState();
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    act(() => result.current.find((action) => action.id === 'distribute-h-gaps')!.run());

    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((el) => el.x)).toEqual([0, 150, 300]);
    expect(store.getState().history).toHaveLength(before.history.length + 1);
    expect(store.getState().isDirty).toBe(true);
    act(() => store.getState().undo());
    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().isDirty).toBe(false);
  });
});
