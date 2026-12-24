import type { DesignerOutput } from './designer.store';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { LayersActions } from './panels/layers-actions';
import { createDesignerStore, type DesignerElement } from './designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => {
  const translations: Record<string, string> = {
    designer_action_layer_adj_invert_invert: 'Invertieren',
    designer_action_layer_style_bevel_emboss_bevel_and_emboss: 'Abgeflachte Kante',
    designer_blend_screen: 'Bildschirm',
  };
  return {
    useT:
      () =>
      (key: string, fallback: string, vars?: Record<string, unknown>) =>
        vars
          ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
          : translations[key] ?? fallback,
  };
});

const shape = (id: string): DesignerElement =>
  ({
    id,
    type: 'shape',
    shape: 'rect',
    x: 0,
    y: 0,
    width: 50,
    height: 50,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
  }) as DesignerElement;

const withLayers = (count: number) => {
  const store = createDesignerStore();
  for (let index = 0; index < count; index++) store.getState().addElement(shape(''));
  return store;
};

const button = (label: string) => screen.getByRole('button', { name: label });
const expectDisabled = (label: string, disabled = true) => {
  expect(button(label).getAttribute('aria-disabled')).toBe(String(disabled));
};

describe('LayersActions', () => {
  it('renders labeled actions with global accessible tooltips', () => {
    render(<LayersActions store={withLayers(1)} />);
    const labels = screen.getAllByRole('button').map((control) => control.getAttribute('aria-label'));
    expect(labels).toEqual(['New', 'Group', 'Mask', 'Effects', 'Adjust', 'Clip', 'Unlink', 'Delete']);
    for (const control of screen.getAllByRole('button')) {
      expect(control.getAttribute('data-tooltip-id')).toBe('tooltip');
      expect(control.getAttribute('data-tooltip-content')).toBeTruthy();
      expect(control.textContent).toBeTruthy();
    }
    expect(screen.getByRole('toolbar', { name: 'Layer actions' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Blend mode' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Bildschirm' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Screen' })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Opacity' })).toBeTruthy();
  });

  it('adds a mask that reveals everything and arms it for painting', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([element.id]);
    render(<LayersActions store={store} />);

    fireEvent.click(button('Mask'));

    const after = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(after.maskSrc).toBeTruthy();
    expect(after.maskEnabled).toBe(true);
    expect(store.getState().maskTargetId).toBe(element.id);
  });

  it('does not replace a mask that already exists', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().updateElement(element.id, { maskSrc: 'https://x/mine.png' });
    store.getState().setSelectedIds([element.id]);
    render(<LayersActions store={store} />);

    fireEvent.click(button('Mask'));

    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].maskSrc).toBe('https://x/mine.png');
  });

  it('keeps creation available and explains selection-dependent disabled actions', () => {
    const store = withLayers(1);
    store.getState().setSelectedIds([]);
    render(<LayersActions store={store} />);

    for (const label of ['Delete', 'Clip', 'Group', 'Mask', 'Effects', 'Link']) {
      expectDisabled(label);
      expect(button(label).getAttribute('data-tooltip-content')).toBe('Select a layer first.');
    }
    expectDisabled('New', false);
    expectDisabled('Adjust', false);
    const before = (store.getState().doc.outputs[0] as DesignerOutput).children;
    fireEvent.click(button('Delete'));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(before);
  });

  it('enables group and delete once a layer is selected', () => {
    const store = withLayers(2);
    const [first] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([first.id]);
    render(<LayersActions store={store} />);

    expectDisabled('Group', false);
    expectDisabled('Delete', false);
  });

  it('deletes the whole selection in one edit', () => {
    const store = withLayers(3);
    const ids = (store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.id);
    store.getState().setSelectedIds([ids[0], ids[2]]);
    const historyLength = store.getState().history.length;
    render(<LayersActions store={store} />);

    fireEvent.click(button('Delete'));

    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.id)).toEqual([ids[1]]);
    expect(store.getState().history).toHaveLength(historyLength + 1);
  });

  it('groups the selection through the Layer menu action', () => {
    const store = withLayers(2);
    const ids = (store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.id);
    store.getState().setSelectedIds(ids);
    render(<LayersActions store={store} />);

    fireEvent.click(button('Group'));

    const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const group = children.find((child) => child.type === 'group');
    expect(group).toBeTruthy();
    expect(children.filter((child) => child.parentId === group?.id)).toHaveLength(2);
  });

  it('opens the adjustment menu and adds the chosen layer', () => {
    const store = withLayers(1);
    render(<LayersActions store={store} />);

    fireEvent.click(button('Adjust'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Invertieren' }));

    const adjustment = (store.getState().doc.outputs[0] as DesignerOutput).children.find((child) => child.type === 'adjustment');
    expect(adjustment?.adjustment?.type).toBe('invert');
  });

  it('translates Effects and Adjust menu items through their action-label keys', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([element.id]);
    render(<LayersActions store={store} />);

    fireEvent.click(button('Effects'));
    expect(screen.getByRole('menuitem', { name: 'Abgeflachte Kante' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Bevel and Emboss' })).toBeNull();
    fireEvent.click(button('Effects'));

    fireEvent.click(button('Adjust'));
    expect(screen.getByRole('menuitem', { name: 'Invertieren' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Invert' })).toBeNull();
  });

  it('toggles the cross-format link on the selection', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(element.originId).toBeTruthy();
    store.getState().setSelectedIds([element.id]);
    const view = render(<LayersActions store={store} />);

    fireEvent.click(button('Unlink'));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].originId).toBeFalsy();

    view.rerender(<LayersActions store={store} />);
    fireEvent.click(button('Link'));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].originId).toBeTruthy();
  });

  it('blocks selection-wide mutations when a selected layer is locked', () => {
    const store = withLayers(2);
    const [first, second] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().updateElement(first.id, { locked: true });
    store.getState().setSelectedIds([first.id, second.id]);
    render(<LayersActions store={store} />);

    for (const label of ['Delete', 'Clip', 'Group', 'Mask', 'Effects', 'Unlink']) {
      expectDisabled(label);
      expect(button(label).getAttribute('data-tooltip-content')).toContain('Unlock');
    }
    const before = (store.getState().doc.outputs[0] as DesignerOutput).children;
    fireEvent.click(button('Group'));
    fireEvent.click(button('Delete'));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(before);
  });

  it('blocks every mutation for a frozen output', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([element.id]);
    store.getState().setOutputFrozen(0, true);
    render(<LayersActions store={store} />);

    for (const label of ['New', 'Delete', 'Clip', 'Group', 'Mask', 'Effects', 'Adjust', 'Unlink']) {
      expectDisabled(label);
      expect(button(label).getAttribute('data-tooltip-content')).toContain('Unfreeze');
    }
    expect(screen.getByRole('combobox', { name: 'Blend mode' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('spinbutton', { name: 'Opacity' })).toHaveProperty('disabled', true);
  });

  it('does not expose page-1-only linking on a later page', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement({ ...shape('page-2-shape'), originId: undefined });
    store.getState().setSelectedIds(['page-2-shape']);
    render(<LayersActions store={store} />);

    expect(screen.queryByRole('button', { name: 'Link' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
  });

  it('normalizes a mixed-opacity selection even when the primary already matches', () => {
    const store = withLayers(2);
    const [first, second] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().updateElement(first.id, { opacity: 0.5 });
    store.getState().setSelectedIds([first.id, second.id]);
    const historyLength = store.getState().history.length;
    render(<LayersActions store={store} />);
    const opacity = screen.getByRole('spinbutton', { name: 'Opacity' });

    fireEvent.change(opacity, { target: { value: '5' } });
    fireEvent.change(opacity, { target: { value: '50' } });
    fireEvent.blur(opacity);

    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.opacity)).toEqual([0.5, 0.5]);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    fireEvent.blur(opacity);
    expect(store.getState().history).toHaveLength(historyLength + 1);
  });

  it('leaves a mixed-opacity selection unchanged when the field is focused and blurred without an edit', () => {
    const store = withLayers(2);
    const [first, second] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().updateElement(first.id, { opacity: 0.5 });
    store.getState().setSelectedIds([first.id, second.id]);
    const historyLength = store.getState().history.length;
    render(<LayersActions store={store} />);
    const opacity = screen.getByRole('spinbutton', { name: 'Opacity' });

    fireEvent.focus(opacity);
    fireEvent.blur(opacity);
    fireEvent.keyDown(opacity, { key: 'Enter' });

    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.opacity)).toEqual([0.5, 1]);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('commits opacity on blur without stacking no-op history', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([element.id]);
    render(<LayersActions store={store} />);
    const historyLength = store.getState().history.length;
    const opacity = screen.getByRole('spinbutton', { name: 'Opacity' });

    fireEvent.change(opacity, { target: { value: '45' } });
    fireEvent.blur(opacity);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].opacity).toBe(0.45);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    fireEvent.blur(opacity);
    expect(store.getState().history).toHaveLength(historyLength + 1);
  });

  it('synchronizes opacity after Inspector edits and Undo without recommitting stale values', () => {
    const store = withLayers(1);
    const [element] = (store.getState().doc.outputs[0] as DesignerOutput).children;
    store.getState().setSelectedIds([element.id]);
    render(<LayersActions store={store} />);
    const opacity = screen.getByRole('spinbutton', { name: 'Opacity' }) as HTMLInputElement;
    const historyLength = store.getState().history.length;

    act(() => {
      store.getState().updateElementsSilent([element.id], { opacity: 0.35 });
      store.getState().pushHistory('change_opacity');
    });
    expect(opacity.value).toBe('35');

    fireEvent.focus(opacity);
    fireEvent.blur(opacity);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].opacity).toBe(0.35);
    expect(store.getState().history).toHaveLength(historyLength + 1);

    act(() => store.getState().undo());
    const undoneOpacity = screen.getByRole('spinbutton', { name: 'Opacity' }) as HTMLInputElement;
    expect(undoneOpacity.value).toBe('100');

    act(() => store.getState().setSelectedIds([element.id]));
    const restoredOpacity = screen.getByRole('spinbutton', { name: 'Opacity' }) as HTMLInputElement;
    expect(restoredOpacity.value).toBe('100');
    fireEvent.focus(restoredOpacity);
    fireEvent.blur(restoredOpacity);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].opacity).toBe(1);
    expect(store.getState().history).toHaveLength(historyLength + 1);
  });
});
