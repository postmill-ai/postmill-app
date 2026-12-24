import type { DesignerOutput } from '../designer.store';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { LayersPanel } from './layers-panel';
import { createDesignerStore, type DesignerElement } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    _key: string,
    fallback: string,
    vars?: Record<string, unknown> & { interpolation?: { escapeValue?: boolean } },
  ) => {
    if (!vars) return fallback;
    const escapeValue = vars.interpolation?.escapeValue !== false;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
      const value = String(vars[key]);
      return escapeValue
        ? value.replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
        : value;
    });
  },
}));
vi.mock('./layer-thumbnail', () => ({ layerThumbnail: (): null => null }));

const element = (id: string, patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id,
  type: 'shape',
  shape: 'rect',
  x: 0,
  y: 0,
  width: 40,
  height: 40,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  ...patch,
} as DesignerElement);

const row = (id: string) => document.querySelector(`[data-element-id="${id}"]`) as HTMLElement;

describe('LayersPanel', () => {
  it('shows useful names, real image fallbacks, group counts, and tooltips', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('image', {
      type: 'image', shape: undefined, src: '/uploads/background.jpg', name: 'Background photo',
    }));
    store.getState().addElement(element('text', { type: 'text', shape: undefined, text: 'Headline' }));
    store.getState().groupSelection(['image', 'text']);
    render(<LayersPanel store={store} />);

    expect(screen.getByText('Background photo')).toBeTruthy();
    expect(screen.getByText('2 items')).toBeTruthy();
    expect(document.querySelector('img[src="/uploads/background.jpg"]')).toBeTruthy();
    expect(screen.getByText('Background photo').getAttribute('data-tooltip-content')).toBe('Background photo');
    const group = (store.getState().doc.outputs[0] as DesignerOutput).children.find((child) => child.type === 'group')!;
    expect(group.name).toBe('Group 1');
    expect(row(group.id).className).toContain('border-dashed');
  });

  it('marks linked layers on the first page', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('page-1-link'));
    render(<LayersPanel store={store} />);

    expect(document.querySelector('[data-tooltip-content="Linked"]')).toBeTruthy();
  });

  it('does not mark layers on a later page as linked', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement(element('page-2-link'));
    render(<LayersPanel store={store} />);

    expect(document.querySelector('[data-tooltip-content="Linked"]')).toBeNull();
  });

  it('replaces a broken real thumbnail with an SVG type fallback', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('image', {
      type: 'image', shape: undefined, src: '/broken.jpg', name: 'Broken image',
    }));
    const { container } = render(<LayersPanel store={store} />);
    const image = container.querySelector('img[src="/broken.jpg"]')!;
    fireEvent.error(image);

    expect(container.querySelector('img[src="/broken.jpg"]')).toBeNull();
    expect(container.querySelector('svg')).toBeTruthy();
  });

  it('makes direct and inherited locks obvious and blocks row mutations', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('group', { type: 'group', shape: undefined, locked: true }));
    store.getState().addElement(element('child', { parentId: 'group', name: 'Child' }));
    render(<LayersPanel store={store} />);

    expect(row('group').getAttribute('data-locked')).toBe('true');
    expect(row('child').getAttribute('data-locked')).toBe('true');
    expect(screen.getAllByText('Locked')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Unlock layer' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Locked by parent group' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Delete Child' }).getAttribute('aria-disabled')).toBe('true');
    expect(row('child').getAttribute('draggable')).toBe('false');
    fireEvent.doubleClick(row('child'));
    expect(row('child').querySelector('input')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Child' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.some((child) => child.id === 'child')).toBe(true);
  });

  it('keeps visibility available on a locked layer but not a frozen output', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('locked', { locked: true, name: 'Locked layer' }));
    render(<LayersPanel store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide layer' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].hidden).toBe(true);

    act(() => store.getState().setOutputFrozen(0, true));
    const hide = screen.getByRole('button', { name: 'Show layer' });
    expect(hide.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(hide);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].hidden).toBe(true);
  });

  it('deletes a complete eligible group from its row with one history entry', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('one'));
    store.getState().addElement(element('two'));
    store.getState().groupSelection(['one', 'two']);
    const group = (store.getState().doc.outputs[0] as DesignerOutput).children.find((child) => child.type === 'group')!;
    const historyLength = store.getState().history.length;
    render(<LayersPanel store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete Group 1' }));

    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual([]);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(screen.getByText('No layers on this output')).toBeTruthy();
  });

  it('preserves additive selection, rename, and mask targeting', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('one', { name: 'One' }));
    store.getState().addElement(element('two', {
      name: 'Two', maskSrc: '/mask.png', maskEnabled: true,
    }));
    render(<LayersPanel store={store} />);

    fireEvent.click(row('one'));
    fireEvent.click(row('two'), { ctrlKey: true });
    expect(row('one').getAttribute('aria-selected')).toBe('true');
    expect(row('two').getAttribute('aria-selected')).toBe('true');

    fireEvent.doubleClick(row('one'));
    const rename = row('one').querySelector('input')!;
    fireEvent.change(rename, { target: { value: 'Renamed one' } });
    fireEvent.keyDown(rename, { key: 'Enter' });
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.find((child) => child.id === 'one')?.name).toBe('Renamed one');

    const mask = screen.getByRole('button', { name: 'Two mask' });
    expect(mask.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mask);
    expect(store.getState().maskTargetId).toBe('two');
    expect(mask.getAttribute('aria-pressed')).toBe('true');
  });

  it('does not dirty or add history when committing an unchanged layer name', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('one', { name: 'One' }));
    store.getState().markSaved();
    const before = store.getState();
    render(<LayersPanel store={store} />);

    fireEvent.doubleClick(row('one'));
    const rename = row('one').querySelector('input')!;
    fireEvent.change(rename, { target: { value: '  One  ' } });
    fireEvent.keyDown(rename, { key: 'Enter' });

    expect(store.getState().doc).toBe(before.doc);
    expect(store.getState().history).toBe(before.history);
    expect(store.getState().historyIndex).toBe(before.historyIndex);
    expect(store.getState().isDirty).toBe(false);
  });

  it('preserves drag/drop reordering for unlocked rows', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('one'));
    store.getState().addElement(element('two'));
    store.getState().addElement(element('three'));
    const historyLength = store.getState().history.length;
    render(<LayersPanel store={store} />);

    fireEvent.dragStart(row('one'));
    fireEvent.dragOver(row('three'));
    fireEvent.drop(row('three'));

    expect((store.getState().doc.outputs[0] as DesignerOutput).children.map((child) => child.id))
      .toEqual(['two', 'three', 'one']);
    expect(store.getState().history).toHaveLength(historyLength + 1);
  });

  it('keeps apostrophes literal in interpolated layer names', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('logo', {
      type: 'image', shape: undefined, src: '/uploads/logo.png', name: "Rick's logo", maskSrc: '/mask.png',
    }));
    render(<LayersPanel store={store} />);

    const deleteButton = screen.getByRole('button', { name: "Delete Rick's logo" });
    expect(deleteButton.getAttribute('data-tooltip-content')).toBe("Delete Rick's logo");
    expect(deleteButton.getAttribute('data-tooltip-content')).not.toContain('&#39;');
    expect(screen.getByRole('button', { name: "Rick's logo mask" })).toBeTruthy();
  });

  it('disables every row mutation while the output is frozen', () => {
    const store = createDesignerStore();
    store.getState().addElement(element('one', { name: 'One', maskSrc: '/mask.png' }));
    act(() => store.getState().setOutputFrozen(0, true));
    render(<LayersPanel store={store} />);

    expect(screen.getByRole('button', { name: 'Delete One' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Lock layer' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'One mask' }).getAttribute('aria-disabled')).toBe('true');
    expect(row('one').getAttribute('draggable')).toBe('false');
  });
});
