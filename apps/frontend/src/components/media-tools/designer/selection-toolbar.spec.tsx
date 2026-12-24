import type { DesignerOutput } from './designer.store';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SelectionToolbar } from './selection-toolbar';
import { createDesignerStore, type DesignerElement } from './designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const image = (patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id: 'selected-image',
  type: 'image',
  src: '/selected.png',
  naturalWidth: 400,
  naturalHeight: 300,
  x: 0,
  y: 0,
  width: 200,
  height: 150,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  ...patch,
}) as DesignerElement;

describe('SelectionToolbar Crop', () => {
  it('activates Crop for the selected image without changing the selection', () => {
    const store = createDesignerStore();
    store.getState().addElement(image());
    render(<SelectionToolbar store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'Crop' }));

    expect(store.getState().activeTool).toBe('crop');
    expect(store.getState().selectedIds).toEqual(['selected-image']);
    expect(store.getState().doc.outputs[0]).toMatchObject({
      children: [expect.objectContaining({ id: 'selected-image' })],
    });
  });

  it('does not offer Crop for a multi-layer selection', () => {
    const store = createDesignerStore();
    store.getState().addElement(image());
    store.getState().addElement(image({ id: 'other-image' }));
    store.getState().setSelectedIds(['selected-image', 'other-image']);
    render(<SelectionToolbar store={store} />);

    expect(screen.queryByRole('button', { name: 'Crop' })).toBeNull();
  });

  it('offers guided Object Selection only for an eligible AI-enabled image', () => {
    const store = createDesignerStore();
    store.getState().addElement(image());
    const { unmount } = render(<SelectionToolbar store={store} aiActive={false} />);
    expect(screen.queryByRole('button', { name: 'Object Selection' })).toBeNull();
    unmount();

    render(<SelectionToolbar store={store} aiActive />);
    const button = screen.getByRole('button', { name: 'Object Selection' });
    expect(button.getAttribute('data-tooltip-content')).toContain('Click an image');
    fireEvent.click(button);
    expect(store.getState().activeTool).toBe('object-select');
  });

  it('respects locked, hidden, and frozen-output guards', () => {
    for (const scenario of ['locked', 'hidden', 'frozen'] as const) {
      const store = createDesignerStore();
      store.getState().addElement(image({
        locked: scenario === 'locked',
        hidden: scenario === 'hidden',
      }));
      if (scenario === 'frozen') store.getState().setOutputFrozen(0, true);
      const { unmount } = render(<SelectionToolbar store={store} />);

      expect(screen.queryByRole('button', { name: 'Crop' })).toBeNull();
      unmount();
    }
  });
});

describe('SelectionToolbar layout', () => {
  it('wraps within the available canvas area and keeps Delete actionable', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'body', type: 'text', text: 'Hello', x: 20, y: 20, width: 200, height: 40,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds(['body']);
    render(<SelectionToolbar store={store} />);

    const toolbar = document.querySelector('[data-selection-toolbar]')!;
    expect(toolbar.className).toContain('flex-wrap');
    expect(toolbar.className).toContain('max-w-');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});
