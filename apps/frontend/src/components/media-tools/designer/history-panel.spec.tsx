import type { DesignerOutput } from './designer.store';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import React from 'react';
import { HistoryPanel } from './panels/history-panel';
import { Stepper } from './controls';
import { createDesignerStore, type DesignerElement } from './designer.store';

/**
 * The History panel exposes snapshots the store was already keeping. What is
 * worth pinning is that the labels stay in step with the snapshots — an
 * off-by-one there sends a click to the wrong document state.
 */

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

afterEach(cleanup);

const shape = (name: string): DesignerElement =>
  ({
    id: '',
    type: 'shape',
    shape: 'rect',
    x: 0, y: 0, width: 10, height: 10,
    rotation: 0, opacity: 1, locked: false, hidden: false,
    name,
  }) as DesignerElement;

// A history entry is a changed document, so every fixture edit writes first.
const edit = (store: ReturnType<typeof createDesignerStore>, x: number) =>
  store.getState().updateElement((store.getState().doc.outputs[0] as DesignerOutput).children[0].id, { x });

describe('history labels', () => {
  it('starts with the document being opened', () => {
    const store = createDesignerStore();
    expect(store.getState().historyLabels).toEqual(['open']);
  });

  it('stays exactly as long as the snapshot list', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    edit(store, 10);
    store.getState().pushHistory('Move');
    expect(store.getState().historyLabels).toHaveLength(store.getState().history.length);
  });

  it('falls back to a generic label — no caller is forced to name its edit', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    edit(store, 12);
    store.getState().pushHistory();
    expect(store.getState().historyLabels[2]).toBe('edit');
  });

  it('truncates the redo tail with the snapshots, not separately', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    edit(store, 10);
    store.getState().pushHistory('One');
    edit(store, 20);
    store.getState().pushHistory('Two');
    store.getState().undo();
    edit(store, 30);
    store.getState().pushHistory('Three');

    expect(store.getState().historyLabels).toEqual(['open', 'add_shape', 'One', 'Three']);
    expect(store.getState().history).toHaveLength(4);
  });

  it('resets to a single entry on a new document', () => {
    const store = createDesignerStore();
    store.getState().pushHistory('One');
    store.getState().reset();
    expect(store.getState().historyLabels).toEqual(['new']);
  });
});

describe('jumpToHistory', () => {
  it('restores the document at that entry', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    const afterFirst = store.getState().historyIndex;
    store.getState().addElement(shape('second'));

    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(2);
    store.getState().jumpToHistory(afterFirst);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(1);
  });

  it('goes forwards as readily as backwards', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('a'));
    store.getState().addElement(shape('b'));
    const end = store.getState().historyIndex;

    store.getState().jumpToHistory(0);
    store.getState().jumpToHistory(end);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(2);
  });

  it('ignores an index that is not there', () => {
    const store = createDesignerStore();
    const before = store.getState().historyIndex;
    store.getState().jumpToHistory(99);
    store.getState().jumpToHistory(-1);
    expect(store.getState().historyIndex).toBe(before);
  });

  it('clears the selection, since the selected layer may not exist there', () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('a'));
    const id = (store.getState().doc.outputs[0] as DesignerOutput).children[0].id;
    store.getState().setSelectedIds([id]);

    store.getState().jumpToHistory(0);
    expect(store.getState().selectedIds).toEqual([]);
  });
});

describe('HistoryPanel', () => {
  const withHistory = () => {
    const store = createDesignerStore();
    store.getState().addElement(shape('first'));
    store.getState().updateElement((store.getState().doc.outputs[0] as DesignerOutput).children[0].id, { x: 40 });
    store.getState().pushHistory('Move');
    return store;
  };

  it('lists every state, oldest first', () => {
    const store = withHistory();
    render(<HistoryPanel store={store} />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options[0]).toContain('Open');
    expect(options[2]).toContain('Move');
  });

  it('marks the current state', () => {
    const store = withHistory();
    render(<HistoryPanel store={store} />);
    const options = screen.getAllByRole('option');
    expect(options[2].getAttribute('aria-selected')).toBe('true');
  });

  it('jumps when a state is clicked', () => {
    const store = withHistory();
    render(<HistoryPanel store={store} />);

    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(store.getState().historyIndex).toBe(0);
  });

  it('keeps the undone states listed rather than hiding them', () => {
    // Seeing what you are about to lose is the difference between a history
    // panel and an undo button.
    const store = withHistory();
    store.getState().undo();
    render(<HistoryPanel store={store} />);
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('labels Current without calling a never-persisted draft Saved', () => {
    const store = createDesignerStore();
    render(<HistoryPanel store={store} />);
    const option = screen.getByRole('option');
    expect(option.textContent).toContain('Current');
    expect(option.textContent).not.toContain('Saved');
  });

  it('shows Current and Saved independently when they are on different entries', () => {
    const store = withHistory();
    store.setState({ designId: 'design-1' });
    store.getState().markSaved();
    store.getState().undo();
    render(<HistoryPanel store={store} />);
    const options = screen.getAllByRole('option');
    expect(options[1].textContent).toContain('Current');
    expect(options[1].textContent).not.toContain('Saved');
    expect(options[2].textContent).toContain('Saved');
    expect(options[2].textContent).not.toContain('Current');
  });

  it('shows both badges on the saved current entry and removes Saved after branching', () => {
    const store = withHistory();
    store.setState({ designId: 'design-1' });
    store.getState().markSaved();
    const { rerender } = render(<HistoryPanel store={store} />);
    const current = screen.getAllByRole('option')[2];
    expect(current.textContent).toContain('Current');
    expect(current.textContent).toContain('Saved');

    act(() => {
      store.getState().undo();
      store.getState().addElement(shape('branch'));
    });
    rerender(<HistoryPanel store={store} />);
    expect(screen.queryByText('Saved')).toBeNull();
    expect(screen.getByText('Current')).not.toBeNull();
  });
});


describe('Stepper history commits', () => {
  it('commits once when focus leaves through a sibling step button', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(<Stepper label="X" value={40} onChange={onChange} onCommit={onCommit} />);
    const input = screen.getByRole('spinbutton', { name: 'X' });
    const increase = screen.getByRole('button', { name: 'Increase' });

    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.focusOut(input, { relatedTarget: increase });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.focusOut(increase, { relatedTarget: null });

    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
