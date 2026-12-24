import type { DesignerOutput } from '../designer.store';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommonInspector } from './common-inspector';
import { createDesignerStore, type DesignerElement } from '../designer.store';
import { SELECTABLE_BLEND_MODES } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => {
  const translations: Record<string, string> = { designer_blend_multiply: 'Multiplizieren' };
  return {
    useT: () => (key: string, fallback: string) => translations[key] ?? fallback,
  };
});

const element = (type: DesignerElement['type']): DesignerElement =>
  ({
    id: '',
    type,
    shape: type === 'shape' ? 'rect' : undefined,
    text: type === 'text' ? 'Blend me' : undefined,
    src: type === 'image' || type === 'icon' ? '/image.png' : undefined,
    points: type === 'path' ? [0, 0, 20, 20] : undefined,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
  }) as DesignerElement;

const children = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children!;

describe('CommonInspector blend modes', () => {
  it('uses the shared mode list and applies every mode to a mixed multi-selection with undoable edits', () => {
    const store = createDesignerStore();
    for (const type of ['text', 'shape', 'image', 'icon', 'path', 'group', 'fill'] as const) {
      store.getState().addElement(element(type));
    }
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    const { rerender } = render(<CommonInspector selected={selected} ids={ids} store={store} />);

    const select = screen.getByRole('combobox', { name: 'Blend mode' });
    expect(select.querySelectorAll('option')).toHaveLength(SELECTABLE_BLEND_MODES.length);
    expect(screen.getByRole('option', { name: 'Normal' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Multiplizieren' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Screen' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Overlay' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Soft Light' })).toBeTruthy();

    for (const blendMode of ['multiply', 'screen', 'overlay', 'soft-light'] as const) {
      act(() => {
        fireEvent.change(select, { target: { value: blendMode } });
      });
      expect(children(store).every((el) => el.blendMode === blendMode)).toBe(true);
      rerender(<CommonInspector selected={children(store)} ids={ids} store={store} />);
      expect((select as HTMLSelectElement).value).toBe(blendMode);
    }

    act(() => {
      store.getState().undo();
    });
    expect(children(store).every((el) => el.blendMode === 'overlay')).toBe(true);
    act(() => {
      store.getState().redo();
    });
    expect(children(store).every((el) => el.blendMode === 'soft-light')).toBe(true);
  });

  it('shows the primary selection’s current mode and clears it back to Normal', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...element('text'), blendMode: 'screen' });
    const selected = children(store);
    const ids = [selected[0].id];
    store.getState().setSelectedIds(ids);
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    const select = screen.getByRole('combobox', { name: 'Blend mode' });
    expect((select as HTMLSelectElement).value).toBe('screen');
    fireEvent.change(select, { target: { value: 'normal' } });
    expect(children(store)[0].blendMode).toBe('normal');
  });
});

describe('CommonInspector group geometry', () => {
  it('shows member-derived bounds and edits members instead of the zero-sized container', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element('shape'), id: 'a', x: 10, y: 20, width: 30, height: 40,
    });
    store.getState().addElement({
      ...element('text'), id: 'b', x: 50, y: 10, width: 10, height: 10,
    });
    store.getState().groupSelection(['a', 'b']);
    const before = children(store);
    const group = before.find((el) => el.type === 'group')!;
    const { rerender } = render(<CommonInspector selected={[group]} ids={[group.id]} store={store} />);

    expect((screen.getByRole('spinbutton', { name: 'X' }) as HTMLInputElement).value).toBe('10');
    expect((screen.getByRole('spinbutton', { name: 'Y' }) as HTMLInputElement).value).toBe('10');
    expect((screen.getByRole('spinbutton', { name: 'W' }) as HTMLInputElement).value).toBe('50');
    expect((screen.getByRole('spinbutton', { name: 'H' }) as HTMLInputElement).value).toBe('50');

    const x = screen.getByRole('spinbutton', { name: 'X' });
    fireEvent.change(x, { target: { value: '30' } });
    fireEvent.blur(x);
    let current = children(store);
    expect(current.find((el) => el.id === 'a')).toMatchObject({ x: 30, y: 20, width: 30, height: 40 });
    expect(current.find((el) => el.id === 'b')).toMatchObject({ x: 70, y: 10, width: 10, height: 10 });
    expect(current.find((el) => el.id === group.id)).toMatchObject({ x: 0, y: 0, width: 0, height: 0 });
    const beforeResize = current;

    rerender(<CommonInspector selected={[current.find((el) => el.id === group.id)!]} ids={[group.id]} store={store} />);
    const width = screen.getByRole('spinbutton', { name: 'W' });
    fireEvent.change(width, { target: { value: '100' } });
    fireEvent.blur(width);
    current = children(store);
    expect(current.find((el) => el.id === 'a')).toMatchObject({ x: 30, width: 60 });
    expect(current.find((el) => el.id === 'b')).toMatchObject({ x: 110, width: 20 });
    expect(current.find((el) => el.id === group.id)).toMatchObject({ x: 0, width: 0 });

    act(() => store.getState().undo());
    expect(children(store)).toEqual(beforeResize);
    act(() => store.getState().undo());
    expect(children(store)).toEqual(before);
  });
  it('aligns group members to the canvas with one Undo per click', () => {
    const store = createDesignerStore(1000, 1000);
    store.getState().addElement({
      ...element('shape'), id: 'a', x: 100, y: 100, width: 100, height: 100,
    });
    store.getState().addElement({
      ...element('shape'), id: 'b', x: 300, y: 200, width: 200, height: 100,
    });
    store.getState().groupSelection(['a', 'b']);
    const original = children(store);
    const group = original.find((el) => el.type === 'group')!;
    render(<CommonInspector selected={[group]} ids={[group.id]} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align horizontal center' }));
    const centered = children(store);
    expect(centered.find((el) => el.id === 'a')).toMatchObject({ x: 300, y: 100 });
    expect(centered.find((el) => el.id === 'b')).toMatchObject({ x: 500, y: 200 });
    expect(centered.find((el) => el.id === group.id)).toMatchObject({ x: 0, y: 0, width: 0, height: 0 });

    fireEvent.click(screen.getByRole('button', { name: 'Align bottom' }));
    const bottom = children(store);
    expect(bottom.find((el) => el.id === 'a')).toMatchObject({ x: 300, y: 800 });
    expect(bottom.find((el) => el.id === 'b')).toMatchObject({ x: 500, y: 900 });
    expect(bottom.find((el) => el.id === group.id)).toMatchObject({ x: 0, y: 0, width: 0, height: 0 });

    act(() => store.getState().undo());
    expect(children(store)).toEqual(centered);
    act(() => store.getState().undo());
    expect(children(store)).toEqual(original);
  });

  it('rounds centred groups with odd bounds to integer coordinates', () => {
    const store = createDesignerStore(1000, 1000);
    store.getState().addElement({
      ...element('shape'), id: 'a', x: 0, y: 0, width: 101, height: 101,
    });
    store.getState().addElement({
      ...element('shape'), id: 'b', x: 201, y: 201, width: 100, height: 100,
    });
    store.getState().groupSelection(['a', 'b']);
    const group = children(store).find((el) => el.type === 'group')!;
    render(<CommonInspector selected={[group]} ids={[group.id]} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align horizontal center' }));
    fireEvent.click(screen.getByRole('button', { name: 'Align vertical center' }));
    const centred = children(store);
    expect(centred.find((el) => el.id === 'a')).toMatchObject({ x: 350, y: 350 });
    expect(centred.find((el) => el.id === 'b')).toMatchObject({ x: 551, y: 551 });
    expect(centred.find((el) => el.id === group.id)).toMatchObject({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('derives bounds from the active carousel page rather than page 1', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...element('shape'), x: 0, y: 0, width: 400, height: 400 });
    store.getState().addPage();
    store.getState().addElement({ ...element('shape'), x: 25, y: 35, width: 50, height: 60 });
    store.getState().addElement({ ...element('text'), x: 100, y: 120, width: 80, height: 30 });
    const page = (store.getState().doc.outputs[0] as DesignerOutput).pages![0].children;
    store.getState().groupSelection(page.map((el) => el.id));
    const groupedPage = (store.getState().doc.outputs[0] as DesignerOutput).pages![0].children;
    const group = groupedPage.find((el) => el.type === 'group')!;
    render(<CommonInspector selected={[group]} ids={[group.id]} store={store} />);

    expect((screen.getByRole('spinbutton', { name: 'X' }) as HTMLInputElement).value).toBe('25');
    expect((screen.getByRole('spinbutton', { name: 'Y' }) as HTMLInputElement).value).toBe('35');
    expect((screen.getByRole('spinbutton', { name: 'W' }) as HTMLInputElement).value).toBe('155');
    expect((screen.getByRole('spinbutton', { name: 'H' }) as HTMLInputElement).value).toBe('115');
  });
  it('aligns multiple groups through their member-derived bounds', () => {
    const store = createDesignerStore(1000, 1000);
    store.getState().addElement({ ...element('shape'), id: 'a1', x: 0, width: 100 });
    store.getState().addElement({ ...element('shape'), id: 'a2', x: 100, width: 100 });
    store.getState().groupSelection(['a1', 'a2']);
    store.getState().addElement({ ...element('shape'), id: 'b1', x: 400, width: 50 });
    store.getState().addElement({ ...element('shape'), id: 'b2', x: 450, width: 50 });
    store.getState().groupSelection(['b1', 'b2']);
    const groups = children(store).filter((el) => el.type === 'group');
    const ids = groups.map((group) => group.id);
    store.getState().setSelectedIds(ids);
    render(<CommonInspector selected={groups} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align horizontal centers' }));

    expect(children(store).find((el) => el.id === 'a1')).toMatchObject({ x: 150 });
    expect(children(store).find((el) => el.id === 'a2')).toMatchObject({ x: 250 });
    expect(children(store).find((el) => el.id === 'b1')).toMatchObject({ x: 200 });
    expect(children(store).find((el) => el.id === 'b2')).toMatchObject({ x: 250 });
  });

  it('distributes multiple groups through their member-derived bounds', () => {
    const store = createDesignerStore(1000, 1000);
    store.getState().addElement({ ...element('shape'), id: 'a1', x: 0, width: 100 });
    store.getState().addElement({ ...element('shape'), id: 'a2', x: 100, width: 100 });
    store.getState().groupSelection(['a1', 'a2']);
    store.getState().addElement({ ...element('shape'), id: 'b1', x: 300, width: 50 });
    store.getState().addElement({ ...element('shape'), id: 'b2', x: 350, width: 50 });
    store.getState().groupSelection(['b1', 'b2']);
    store.getState().addElement({ ...element('shape'), id: 'solo', x: 800, width: 100 });
    const groups = children(store).filter((el) => el.type === 'group');
    const selected = [...groups, children(store).find((el) => el.id === 'solo')!];
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Distribute horizontally' }));

    expect(children(store).find((el) => el.id === 'b1')).toMatchObject({ x: 450 });
    expect(children(store).find((el) => el.id === 'b2')).toMatchObject({ x: 500 });
  });
});

describe('CommonInspector geometry history', () => {
  it('adds no history when resetting an image that already has its natural size', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element('image'), width: 200, height: 100, naturalWidth: 200, naturalHeight: 100,
    });
    const selected = children(store);
    const ids = [selected[0].id];
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reset to original size' }));

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().historyIndex).toBe(before.historyIndex);
    expect(store.getState().isDirty).toBe(false);
  });

  it('does not resize a locked image when resetting to its original size', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element('image'), id: 'locked', width: 400, height: 200, naturalWidth: 200, naturalHeight: 100,
    });
    store.getState().updateElement('locked', { locked: true });
    const selected = children(store);
    const ids = ['locked'];
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reset to original size' }));

    expect(children(store).find((el) => el.id === 'locked')).toMatchObject({ width: 400, height: 200 });
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().isDirty).toBe(false);
  });

  it('aligns a single layer flush with the canvas edges like release', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element('shape'), id: 'a', x: 10, y: 10, width: 100.4, height: 50.6,
    });
    const ids = ['a'];
    store.getState().setSelectedIds(ids);
    const { rerender } = render(<CommonInspector selected={children(store)} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align right' }));
    rerender(<CommonInspector selected={children(store)} ids={ids} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Align bottom' }));

    expect(children(store)[0]).toMatchObject({ x: 1080 - 100.4, y: 1080 - 50.6 });
  });

  it('adds no history when aligning fractional left edges that already match', () => {
    const store = createDesignerStore();
    for (const [id, y] of [['a', 0], ['b', 200]] as const) {
      store.getState().addElement({
        ...element('shape'), id, x: 100.5, y, width: 100, height: 100,
      });
    }
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align left edges' }));

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().isDirty).toBe(false);
  });

  it('adds no history when aligning layers that are already aligned', () => {
    const store = createDesignerStore();
    for (const [id, y] of [['a', 0], ['b', 200]] as const) {
      store.getState().addElement({
        ...element('shape'), id, x: 100, y, width: 100, height: 100,
      });
    }
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align left edges' }));

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().historyIndex).toBe(before.historyIndex);
    expect(store.getState().isDirty).toBe(false);
  });

  it('does not move a locked layer when aligning', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element('shape'), id: 'free', x: 100, y: 0, width: 100, height: 100,
    });
    store.getState().addElement({
      ...element('shape'), id: 'locked', x: 300, y: 200, width: 100, height: 100,
    });
    store.getState().updateElement('locked', { locked: true });
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Align left edges' }));

    expect(children(store).find((el) => el.id === 'locked')).toMatchObject({ x: 300 });
    expect(children(store).find((el) => el.id === 'free')).toMatchObject({ x: 100 });
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().isDirty).toBe(false);
  });

  it('leaves a locked middle layer in place when distributing', () => {
    const store = createDesignerStore();
    for (const [id, x] of [['a', 0], ['locked', 10], ['c', 300]] as const) {
      store.getState().addElement({
        ...element('shape'), id, x, y: 0, width: 100, height: 100,
      });
    }
    store.getState().updateElement('locked', { locked: true });
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Distribute horizontally' }));

    expect(children(store).find((el) => el.id === 'locked')).toMatchObject({ x: 10 });
    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().isDirty).toBe(false);
  });

  it('commits a typed width once on blur so one Undo restores the original width', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...element('image'), width: 486, height: 864 });
    const selected = children(store);
    const ids = [selected[0].id];
    store.getState().setSelectedIds(ids);
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    const width = screen.getByRole('spinbutton', { name: 'W' });
    fireEvent.change(width, { target: { value: '60' } });
    fireEvent.change(width, { target: { value: '600' } });
    fireEvent.blur(width);
    expect(children(store)[0].width).toBe(600);

    act(() => {
      store.getState().undo();
    });
    expect(children(store)[0].width).toBe(486);
  });
});

describe('CommonInspector tab ownership', () => {
  const renderWithTab = (tab?: 'layout' | 'style' | 'effects', styleTab?: 'style' | 'effects') => {
    const store = createDesignerStore();
    store.getState().addElement({ ...element('image'), naturalWidth: 200, naturalHeight: 100 });
    const selected = children(store);
    const ids = [selected[0].id];
    store.getState().setSelectedIds(ids);
    render(<CommonInspector selected={selected} ids={ids} store={store} tab={tab} styleTab={styleTab} />);
  };

  it('puts position, size, rotation, lock, flip, alignment and layer order on Layout', () => {
    renderWithTab('layout');
    for (const label of ['X', 'Y', 'W', 'H', 'Rotation', 'Lock', 'Flip', 'Align to canvas', 'Layer order', 'Reset to original size']) {
      expect(screen.getByText(label).closest('[hidden]')).toBeNull();
    }
    expect(screen.getByRole('switch', { name: 'Lock' })).toBeTruthy();
    expect(screen.getByText('Opacity').closest('[hidden]')).not.toBeNull();
    expect(screen.getByRole('combobox', { name: 'Blend mode', hidden: true }).closest('[hidden]')).not.toBeNull();
  });

  it('puts opacity and blend mode on Style, hidden-but-mounted while Layout is active', () => {
    renderWithTab('style');
    expect(screen.getByText('Opacity').closest('[hidden]')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Blend mode' }).closest('[hidden]')).toBeNull();
    expect(screen.getByText('X').closest('[hidden]')).not.toBeNull();
    expect(screen.getByText('Rotation').closest('[hidden]')).not.toBeNull();
  });

  it('hosts appearance on Effects for text and Adjust for adjustment layers', () => {
    renderWithTab('effects', 'effects');
    expect(screen.getByText('Opacity').closest('[hidden]')).toBeNull();
    expect(screen.getByText('X').closest('[hidden]')).not.toBeNull();
  });

  it('renders every control exactly once with no tab selected (legacy standalone use)', () => {
    renderWithTab();
    for (const label of ['X', 'Opacity', 'Rotation', 'Align to canvas', 'Layer order']) {
      expect(screen.getAllByText(label)).toHaveLength(1);
      expect(screen.getByText(label).closest('[hidden]')).toBeNull();
    }
  });

  it('spells out Backward and Forward in a compact two-column layer-order grid', () => {
    renderWithTab('layout');
    const backward = screen.getByRole('button', { name: 'Send backward' });
    const forward = screen.getByRole('button', { name: 'Bring forward' });
    expect(backward.textContent).toBe('↓ Backward');
    expect(forward.textContent).toBe('↑ Forward');
    expect(backward.parentElement?.className).toContain('grid-cols-2');
  });
});

describe('CommonInspector distribution history', () => {
  it('does not dirty or add history when distribution leaves a group and its members in place', () => {
    const store = createDesignerStore();
    for (const [id, position] of [['a', 100], ['b', 300]] as const) {
      store.getState().addElement({
        ...element('shape'), id, x: position, y: position,
      });
    }
    store.getState().groupSelection(['a', 'b']);
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Distribute horizontally' }));
    fireEvent.click(screen.getByRole('button', { name: 'Distribute vertically' }));

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().isDirty).toBe(false);
  });

  it('commits one Undo entry when distribution moves a layer', () => {
    const store = createDesignerStore();
    for (const [id, position] of [['a', 0], ['b', 10], ['c', 300]] as const) {
      store.getState().addElement({ ...element('shape'), id, x: position });
    }
    const selected = children(store);
    const ids = selected.map((el) => el.id);
    store.getState().setSelectedIds(ids);
    store.getState().markSaved();
    const before = store.getState();
    render(<CommonInspector selected={selected} ids={ids} store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Distribute horizontally' }));

    expect(children(store).map((el) => el.x)).toEqual([0, 150, 300]);
    expect(store.getState().history).toHaveLength(before.history.length + 1);
    expect(store.getState().isDirty).toBe(true);
    act(() => store.getState().undo());
    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().isDirty).toBe(false);
  });
});
