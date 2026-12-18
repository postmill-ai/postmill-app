import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './command-palette';
import type { DesignerAction } from './actions';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => {
  const translations: Record<string, string> = { designer_submenu_shapes: 'Formen' };
  return {
    useT: () => (key: string, fallback: string) => translations[key] ?? fallback,
  };
});

afterEach(() => vi.restoreAllMocks());

const actions = (run = vi.fn()): DesignerAction[] => [
  {
    id: 'select-all-layers',
    label: 'Select All Layers',
    menu: 'edit',
    shortcut: '⌥⌘A',
    keywords: ['select all layers'],
    run,
  },
  { id: 'save', label: 'Save', menu: 'file', shortcut: '⌘S', run: vi.fn() },
];

describe('CommandPalette', () => {
  it('opens with Ctrl+K, finds moved commands, shows Ctrl labels, and executes them', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    const run = vi.fn();
    render(<CommandPalette actions={actions(run)} />);

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByPlaceholderText('Type a command...');
    fireEvent.change(input, { target: { value: 'select all layers' } });

    const command = screen.getByRole('button', { name: /Select All Layers/ });
    expect(command.textContent).toContain('Alt + Ctrl + A');
    expect(command.textContent).toContain('Edit');
    expect(command.textContent).not.toContain('⌘');
    fireEvent.click(command);

    expect(run).toHaveBeenCalledOnce();
    expect(screen.queryByPlaceholderText('Type a command...')).toBeNull();
  });

  it('shows Command shortcuts on macOS and retains Meta+K handling', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    render(<CommandPalette actions={actions()} />);

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByPlaceholderText('Type a command...'), {
      target: { value: 'save' },
    });

    expect(await screen.findByText('⌘S')).toBeDefined();
    expect(screen.queryByText('Ctrl + S')).toBeNull();
  });

  it('translates the submenu breadcrumb', () => {
    render(
      <CommandPalette
        actions={[
          {
            id: 'insert-shape',
            label: 'Rectangle',
            menu: 'insert',
            submenuPath: ['Shapes'],
            run: vi.fn(),
          },
        ]}
      />,
    );

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.change(screen.getByPlaceholderText('Type a command...'), {
      target: { value: 'rectangle' },
    });

    expect(screen.getByText(/Formen/)).toBeDefined();
    expect(screen.queryByText(/Shapes/)).toBeNull();
  });

  it('renders all selected-row text white on the accent and leaves other rows muted', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    render(<CommandPalette actions={actions()} />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });

    const [selected, other] = screen.getAllByRole('button', { name: /Select All Layers|Save/ });
    expect(selected.className).toContain('bg-designerAccent');
    expect(selected.className).toContain('text-white');
    for (const span of Array.from(selected.querySelectorAll('span'))) {
      expect(span.className).not.toMatch(/text-newTableText|text-textColor\//);
    }
    expect(screen.getAllByText('Alt + Ctrl + A')[0].className).toContain('text-white');

    expect(other.className).not.toContain('bg-designerAccent');
    expect(other.querySelector('span.text-xs')?.className).toContain('text-newTableText');
  });
});
