import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { createDesignerStore } from './designer.store';
import { SelectionToolbar } from './selection-toolbar';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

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
    expect(store.getState().doc.outputs[0].children).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});
