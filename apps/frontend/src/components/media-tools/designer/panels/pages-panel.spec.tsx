import type { DesignerOutput } from '../designer.store';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { PagesPanel } from './pages-panel';
import { createDesignerStore } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(vars[key])) : fallback,
}));

vi.mock('../format-thumbnail', () => ({
  FormatThumbnail: (): null => null,
}));

describe('PagesPanel Carousel', () => {
  it('adds after the selected slide and deletes slide 1 with one Undo', () => {
    const store = createDesignerStore();
    const onContentAdded = vi.fn();
    render(<PagesPanel store={store} visible onContentAdded={onContentAdded} />);

    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add slide after 1' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toHaveLength(1);
    expect(store.getState().currentPage).toBe(1);
    expect(onContentAdded).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Page 1 actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate page' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toHaveLength(2);
    expect(onContentAdded).toHaveBeenCalledTimes(2);

    const historyLength = store.getState().history.length;
    fireEvent.click(screen.getByRole('button', { name: 'Page 1 actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toHaveLength(1);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(store.getState().currentPage).toBe(0);

    act(() => store.getState().undo());
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toHaveLength(2);
  });

  it('duplicates from right-click, reopens the strip, and explains both views', () => {
    const store = createDesignerStore();
    const onContentAdded = vi.fn();
    render(<PagesPanel store={store} visible onContentAdded={onContentAdded} />);
    const historyLength = store.getState().history.length;

    expect(screen.getByRole('button', { name: 'Pages' }).getAttribute('data-tooltip-content'))
      .toBe('Manage pages in this format');
    expect(screen.getByRole('button', { name: 'Carousel' }).getAttribute('data-tooltip-content'))
      .toBe('Arrange slides; insert or delete at any position');
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Page 1' }), {
      clientX: 40, clientY: 50,
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate page' }));

    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toHaveLength(1);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(onContentAdded).toHaveBeenCalledTimes(1);
    act(() => store.getState().undo());
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages).toBeUndefined();
  });

  it('bounds the inline page rename input to the document name limit', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    render(<PagesPanel store={store} visible />);

    fireEvent.doubleClick(screen.getByRole('button', { name: 'Page 2' }));

    expect(screen.getByRole('textbox', { name: 'Rename page' })).toHaveProperty('maxLength', 200);
  });

  it('moves a slide from the actions menu with drag parity for order, undo and selection', () => {
    const store = createDesignerStore();
    store.getState().addPage('Slide B');
    store.getState().addPage('Slide C');
    store.getState().setCurrentPage(1);
    store.getState().setSelectedIds(['el-1']);
    const historyLength = store.getState().history.length;
    render(<PagesPanel store={store} visible />);

    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Page 2 actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move later' }));

    const pages = (store.getState().doc.outputs[0] as DesignerOutput).pages!;
    expect(pages.map((page) => page.name)).toEqual(['Slide C', 'Slide B']);
    expect(store.getState().currentPage).toBe(2);
    expect(store.getState().selectedIds).toEqual([]);
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(store.getState().historyLabels[store.getState().historyLabels.length - 1])
      .toBe('reorder_pages');

    act(() => store.getState().undo());
    expect((store.getState().doc.outputs[0] as DesignerOutput).pages!.map((page) => page.name))
      .toEqual(['Slide B', 'Slide C']);
  });

  it('disables move commands at the strip edges and while the format is frozen', () => {
    const store = createDesignerStore();
    store.getState().addPage('Page two');
    render(<PagesPanel store={store} visible />);

    fireEvent.click(screen.getByRole('button', { name: 'Page 1 actions' }));
    expect(screen.getByRole('menuitem', { name: 'Move earlier' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Move later' })).toHaveProperty('disabled', false);
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Page 2 actions' }));
    expect(screen.getByRole('menuitem', { name: 'Move earlier' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('menuitem', { name: 'Move later' })).toHaveProperty('disabled', true);
    fireEvent.keyDown(document, { key: 'Escape' });

    act(() => store.getState().setOutputFrozen(0, true));
    fireEvent.click(screen.getByRole('button', { name: 'Page 2 actions' }));
    expect(screen.getByRole('menuitem', { name: 'Move earlier' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Move later' })).toHaveProperty('disabled', true);
  });

  it('disables every page mutation while the format is frozen', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().setOutputFrozen(0, true);
    render(<PagesPanel store={store} visible />);

    fireEvent.click(screen.getByRole('button', { name: 'Page 2 actions' }));
    expect(screen.getByRole('menuitem', { name: 'Move earlier' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Move later' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Duplicate page' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Rename page' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('menuitem', { name: 'Delete page' })).toHaveProperty('disabled', true);
  });
});
