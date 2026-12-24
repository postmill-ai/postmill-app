import type { DesignerOutput } from './designer.store';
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
  (store.getState().doc.outputs[0] as DesignerOutput).children;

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

  it('skips locked layers when aligning the remaining selection', () => {
    const store = createDesignerStore(1000, 500);
    store.getState().addElement(shape('locked', 0));
    store.getState().addElement(shape('free-a', 100));
    store.getState().addElement(shape('free-b', 300));
    store.getState().updateElement('locked', { locked: true });
    store.getState().setSelectedIds(['locked', 'free-a', 'free-b']);
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    result.current.find((action) => action.id === 'align-right')!.run();

    expect(children(store).find((element) => element.id === 'locked')).toMatchObject({ x: 0 });
    expect(children(store).find((element) => element.id === 'free-a')).toMatchObject({ x: 300 });
    expect(children(store).find((element) => element.id === 'free-b')).toMatchObject({ x: 300 });
  });

  it('skips locked layers when distributing the remaining selection', () => {
    const store = createDesignerStore(1000, 500);
    store.getState().addElement(shape('first', 0));
    store.getState().addElement(shape('locked', 300));
    store.getState().addElement(shape('last', 800));
    store.getState().updateElement('locked', { locked: true });
    store.getState().setSelectedIds(['first', 'locked', 'last']);
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    result.current.find((action) => action.id === 'distribute-h-centers')!.run();

    expect(children(store).find((element) => element.id === 'first')).toMatchObject({ x: 0 });
    expect(children(store).find((element) => element.id === 'locked')).toMatchObject({ x: 300 });
    expect(children(store).find((element) => element.id === 'last')).toMatchObject({ x: 800 });
  });

  it('skips locked group members and every member of a locked group', () => {
    const store = createDesignerStore(1000, 500);
    store.getState().addElement(shape('free', 0));
    store.getState().addElement(shape('locked-member', 100));
    store.getState().groupSelection(['free', 'locked-member']);
    const group = children(store).find((element) => element.type === 'group')!;
    store.getState().updateElement('locked-member', { locked: true });
    store.getState().setSelectedIds([group.id]);
    const { result } = renderHook(() => useDesignerActions(store, stubCtx()));

    result.current.find((action) => action.id === 'align-right')!.run();

    expect(children(store).find((element) => element.id === 'free')).toMatchObject({ x: 800 });
    expect(children(store).find((element) => element.id === 'locked-member')).toMatchObject({ x: 100 });

    store.getState().updateElement(group.id, { locked: true });
    result.current.find((action) => action.id === 'align-left')!.run();

    expect(children(store).find((element) => element.id === 'free')).toMatchObject({ x: 800 });
    expect(children(store).find((element) => element.id === 'locked-member')).toMatchObject({ x: 100 });
  });
});
