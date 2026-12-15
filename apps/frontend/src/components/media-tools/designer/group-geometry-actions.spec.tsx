import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDesignerActions, type DesignerActionCtx } from './actions';
import { createDesignerStore, type DesignerElement } from './designer.store';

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

const shape = (id: string, x: number, width = 100): DesignerElement => ({
  id, type: 'shape', shape: 'rect', x, y: 0, width, height: 100,
  rotation: 0, opacity: 1, locked: false, hidden: false,
} as DesignerElement);

const children = (store: ReturnType<typeof createDesignerStore>) =>
  store.getState().doc.outputs[0].children;

describe('Layer Arrange group geometry', () => {
  it('aligns a selected group by moving its visible members', () => {
    const store = createDesignerStore(1000, 500);
    store.getState().addElement(shape('a', 0));
    store.getState().addElement(shape('b', 100));
    store.getState().groupSelection(['a', 'b']);
    const group = children(store).find((element) => element.type === 'group')!;
    store.getState().setSelectedIds([group.id]);
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    result.current.find((action) => action.id === 'align-right')!.run();

    expect(children(store).find((element) => element.id === 'a')).toMatchObject({ x: 800 });
    expect(children(store).find((element) => element.id === 'b')).toMatchObject({ x: 900 });
    expect(children(store).find((element) => element.id === group.id)).toMatchObject({ x: 0, width: 0 });
  });

  it('distributes groups as member-derived selection units', () => {
    const store = createDesignerStore(1000, 500);
    store.getState().addElement(shape('a1', 0));
    store.getState().addElement(shape('a2', 100));
    store.getState().groupSelection(['a1', 'a2']);
    store.getState().addElement(shape('b1', 300, 50));
    store.getState().addElement(shape('b2', 350, 50));
    store.getState().groupSelection(['b1', 'b2']);
    store.getState().addElement(shape('solo', 800));
    const groups = children(store).filter((element) => element.type === 'group');
    store.getState().setSelectedIds([...groups.map((group) => group.id), 'solo']);
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    result.current.find((action) => action.id === 'distribute-h-centers')!.run();

    expect(children(store).find((element) => element.id === 'b1')).toMatchObject({ x: 425 });
    expect(children(store).find((element) => element.id === 'b2')).toMatchObject({ x: 475 });
    expect(children(store).find((element) => element.id === 'a1')).toMatchObject({ x: 0 });
    expect(children(store).find((element) => element.id === 'solo')).toMatchObject({ x: 800 });
  });
});
