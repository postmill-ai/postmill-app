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
