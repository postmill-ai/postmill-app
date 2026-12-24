import { describe, expect, it, vi } from 'vitest';
import { combineElements, layerActions } from './layer-actions';
import { createDesignerStore, type DesignerElement, type DesignerOutput } from './designer.store';

const shape = (id: string, x = 0, width = 100): DesignerElement => ({
  id,
  type: 'shape',
  shape: 'rect',
  x,
  y: 0,
  width,
  height: 100,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  fill: '#ff0000',
});

const storeWith = (...elements: DesignerElement[]) => {
  const store = createDesignerStore();
  for (const element of elements) store.getState().addElement(element);
  return store;
};

const group = (id: string): DesignerElement => ({
  ...shape(id),
  type: 'group',
  width: 0,
  height: 0,
  originId: `${id}-origin`,
});

const runArtboardFromGroup = (store: ReturnType<typeof createDesignerStore>) => {
  const actions = layerActions(store, () => {
    const state = store.getState();
    const output = state.doc.outputs[state.currentOutput] as DesignerOutput;
    const children = state.currentPage === 0
      ? output.children
      : output.pages![state.currentPage - 1].children;
    const selectedEls = children.filter((element) => state.selectedIds.includes(element.id));
    return { selectedEls, hasSelection: selectedEls.length > 0, children };
  });
  actions.find((action) => action.id === 'layer-new-artboard-group')!.run();
};

describe('multi-shape Pathfinder document edits', () => {
  it('unites three shapes in one history entry and restores all inputs with one Undo', () => {
    const store = storeWith(shape('a', 0), shape('b', 50), shape('c', 100));
    const before = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const historyBefore = store.getState().history.length;

    combineElements(store, before, 'unite');

    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(1);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].id).toBe('a');
    expect(store.getState().selectedIds).toEqual(['a']);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((element) => element.id)).toEqual(['a', 'b', 'c']);
  });

  it('preserves disjoint results and selects every resulting layer', () => {
    const store = storeWith(shape('a', 0), shape('b', 200));
    const historyBefore = store.getState().history.length;

    combineElements(store, (store.getState().doc.outputs[0] as DesignerOutput).children, 'unite');

    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(2);
    expect(store.getState().selectedIds).toHaveLength(2);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
  });

  it('stores a contained subtraction as one compound path and restores inputs with one Undo', () => {
    const store = storeWith(shape('a', 0, 200), { ...shape('inner', 50, 100), y: 20, height: 60 });
    const before = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const historyBefore = store.getState().history.length;

    expect(combineElements(store, before, 'subtract')).toBe(true);

    const result = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(result).toHaveLength(1);
    expect(result[0].fillRule).toBe('evenodd');
    expect(result[0].subpaths).toHaveLength(2);
    expect(store.getState().history).toHaveLength(historyBefore + 1);
    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(before);
  });

  it('rejects frozen output writes without selection or history changes', () => {
    const store = storeWith(shape('a', 0), shape('b', 50));
    const elements = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setOutputFrozen(0, true);
    const before = store.getState().doc;
    const selection = store.getState().selectedIds;
    const historyLength = store.getState().history.length;

    expect(combineElements(store, elements, 'unite')).toBe(false);

    expect(store.getState().doc).toBe(before);
    expect(store.getState().selectedIds).toBe(selection);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('reports an empty operation through the action failure callback', () => {
    const store = storeWith(shape('a', 0), { ...shape('inner', 200, 20), y: 200, height: 20 });
    const before = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const onFailure = vi.fn();
    const actions = layerActions(store, () => ({
      selectedEls: before,
      hasSelection: true,
      children: before,
    }), onFailure);

    actions.find((action) => action.id === 'pathfinder-intersect')!.run();

    expect(onFailure).toHaveBeenCalledTimes(1);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(before);
  });

  it('does not expose a Blending Options command that resets the selected blend mode', () => {
    const selected = { ...shape('selected'), blendMode: 'multiply' as const };
    const store = storeWith(selected);
    store.getState().setSelectedIds([selected.id]);
    const actions = layerActions(store, () => ({
      selectedEls: [selected],
      hasSelection: true,
      children: [selected],
    }));

    actions.find((action) => action.id === 'layer-style-blending')?.run();

    expect(actions.some((action) => action.id === 'layer-style-blending')).toBe(false);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].blendMode).toBe('multiply');
  });
});

describe('Artboard from Group', () => {
  it('creates a bounded independent output from only the selected group with one Undo', () => {
    const store = storeWith(
      group('selected-group'),
      {
        ...shape('member', 100, 50),
        y: 200,
        height: 40,
        parentId: 'selected-group',
        groupId: 'move-unit',
        originId: 'member-origin',
      },
      shape('unrelated', 500)
    );
    store.getState().setSelectedIds(['selected-group']);
    const source = store.getState().doc.outputs[0];
    const historyLength = store.getState().history.length;

    runArtboardFromGroup(store);

    expect(store.getState().doc.outputs).toHaveLength(2);
    expect(store.getState().doc.outputs[0]).toBe(source);
    const output = store.getState().doc.outputs[1] as DesignerOutput;
    expect(output).toMatchObject({ width: 50, height: 40, formatId: 'custom' });
    expect(output.children).toHaveLength(2);
    expect(output.children.some((element) => element.id === 'unrelated')).toBe(false);
    expect(output.children.every((element) => element.originId === undefined)).toBe(true);
    const copiedGroup = output.children.find((element) => element.type === 'group')!;
    const copiedMember = output.children.find((element) => element.type === 'shape')!;
    expect(copiedGroup.id).not.toBe('selected-group');
    expect(copiedMember).toMatchObject({ x: 0, y: 0, parentId: copiedGroup.id });
    expect(copiedMember.groupId).not.toBe('move-unit');
    expect(output.contentLinkGroup).not.toBe((source as DesignerOutput).contentLinkGroup);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    store.getState().undo();
    expect(store.getState().doc.outputs).toHaveLength(1);
  });

  it('uses the selected later-page group without modifying its frozen source', () => {
    const store = storeWith(shape('page-one'));
    const pageGroup = group('page-group');
    const pageMember = {
      ...shape('page-member', 30, 80),
      y: 40,
      height: 60,
      parentId: pageGroup.id,
      originId: 'page-member-origin',
    };
    const state = store.getState();
    const source = state.doc.outputs[0] as DesignerOutput;
    store.setState({
      doc: {
        ...state.doc,
        outputs: [{ ...source, pages: [{ id: 'page-two', children: [pageGroup, pageMember] }] }],
      },
      currentPage: 1,
      selectedIds: [pageGroup.id],
    });
    store.getState().setOutputFrozen(0, true);
    const frozenSource = store.getState().doc.outputs[0];

    runArtboardFromGroup(store);

    expect(store.getState().doc.outputs).toHaveLength(2);
    expect(store.getState().doc.outputs[0]).toBe(frozenSource);
    const output = store.getState().doc.outputs[1] as DesignerOutput;
    expect(output).toMatchObject({ width: 80, height: 60 });
    expect(output.pages).toBeUndefined();
    expect(output.children.map((element) => element.type)).toEqual(['group', 'shape']);
  });

  it('does not create an output for an empty group', () => {
    const store = storeWith(group('empty'));
    store.getState().setSelectedIds(['empty']);
    const before = store.getState().doc;

    runArtboardFromGroup(store);

    expect(store.getState().doc).toBe(before);
  });

  it('does not create an output larger than the document dimension limit', () => {
    const store = storeWith(
      group('oversized'),
      { ...shape('left', -16000), parentId: 'oversized' },
      { ...shape('right', 16000), parentId: 'oversized' }
    );
    store.getState().setSelectedIds(['oversized']);
    const before = store.getState().doc;

    runArtboardFromGroup(store);

    expect(store.getState().doc).toBe(before);
  });
});
