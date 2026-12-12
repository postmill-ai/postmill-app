import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ToolOptionsBar } from './tool-options-bar';
import { createDesignerStore } from './designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name])) : fallback,
}));

describe('Gradient tool options', () => {
  it('configures stops before drawing without changing document or history', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'shape', type: 'shape', shape: 'rect', x: 0, y: 0, width: 100, height: 100,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setActiveTool('gradient');
    const doc = store.getState().doc;
    const history = store.getState().history;
    render(
      <ToolOptionsBar
        activeTool="gradient"
        options={store.getState().toolOptions.gradient || {}}
        onChange={(key, value) => store.getState().setToolOption('gradient', key, value)}
      />
    );

    expect(screen.getByText('Choose colors and stops, then drag across a supported layer.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add stop', exact: true }));
    expect((store.getState().toolOptions.gradient as any).gradient.stops).toHaveLength(3);
    expect(store.getState().doc).toBe(doc);
    expect(store.getState().history).toBe(history);

    fireEvent.click(screen.getByRole('button', { name: 'Colors and stops', exact: true }));
    expect(screen.queryByTestId('gradient-editor')).toBeNull();
  });
});
