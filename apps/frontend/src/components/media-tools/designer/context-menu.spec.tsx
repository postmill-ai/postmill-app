import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ContextMenu } from './context-menu';
import { createDesignerStore, type DesignerElement } from './designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

const shape = (id: string, hidden = false): DesignerElement => ({
  id,
  type: 'shape',
  shape: 'rect',
  x: 0,
  y: 0,
  width: 20,
  height: 20,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden,
});

const renderMenu = (
  store: ReturnType<typeof createDesignerStore>,
  targetType: 'element' | 'canvas',
  elementId?: string,
) => render(
  <ContextMenu
    x={20}
    y={20}
    targetType={targetType}
    elementId={elementId}
    store={store}
    onClose={vi.fn()}
  />,
);

describe('ContextMenu format linking', () => {
  it('offers Unlink on the first page for a linked layer', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...shape('linked'), originId: 'origin-1' });
    renderMenu(store, 'element', 'linked');

    expect(screen.getByRole('button', { name: 'Unlink' })).toBeTruthy();
  });

  it('offers Apply to All Formats on the first page for an unlinked layer', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('unlinked'));
    store.getState().unlinkElement('unlinked');
    renderMenu(store, 'element', 'unlinked');

    expect(screen.getByRole('button', { name: 'Apply to All Formats' })).toBeTruthy();
  });

  it('does not offer Unlink or Apply to All Formats for a linked layer on a later page', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement({ ...shape('page-2-linked'), originId: 'page-2-origin' });
    renderMenu(store, 'element', 'page-2-linked');

    expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply to All Formats' })).toBeNull();
  });

  it('does not offer Apply to All Formats for an unlinked layer on a later page', () => {
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement(shape('page-2-unlinked'));
    store.getState().unlinkElement('page-2-unlinked');
    renderMenu(store, 'element', 'page-2-unlinked');

    expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply to All Formats' })).toBeNull();
  });
});

describe('ContextMenu layer selection', () => {
  it('selects every visible layer on the current page and deselects layers from the canvas menu', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('visible'));
    store.getState().addElement(shape('hidden', true));
    renderMenu(store, 'canvas');

    fireEvent.click(screen.getByRole('button', { name: 'Select All Layers' }));
    expect(store.getState().selectedIds).toEqual(['visible']);

    fireEvent.click(screen.getByRole('button', { name: 'Deselect Layers' }));
    expect(store.getState().selectedIds).toEqual([]);
  });

  it('does not collapse an existing multi-selection before Deselect is chosen', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    store.getState().addElement(shape('second'));
    store.getState().setSelectedIds(['first', 'second']);
    renderMenu(store, 'element', 'first');

    expect(store.getState().selectedIds).toEqual(['first', 'second']);
    fireEvent.click(screen.getByRole('button', { name: 'Deselect Layers' }));
    expect(store.getState().selectedIds).toEqual([]);
  });
});
