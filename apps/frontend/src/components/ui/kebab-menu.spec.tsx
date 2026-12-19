import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { useHotkeys } from 'react-hotkeys-hook';
import { KebabMenu } from './kebab-menu';

afterEach(cleanup);

const open = (name = 'Actions') => fireEvent.click(screen.getByRole('button', { name }));

const ModalWithKebab = () => {
  const [modalOpen, setModalOpen] = useState(true);
  useHotkeys('Escape', (event) => {
    if (!event.defaultPrevented) setModalOpen(false);
  });

  if (!modalOpen) return <div>Modal closed</div>;
  return (
    <div role="dialog">
      <KebabMenu ariaLabel="Actions" items={[{ label: 'Edit' }]} />
    </div>
  );
};

describe('KebabMenu', () => {
  it('stays closed until asked', () => {
    render(<KebabMenu ariaLabel="Actions" items={[{ label: 'Edit', onClick: vi.fn() }]} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('runs an item and closes', () => {
    const onClick = vi.fn();
    render(<KebabMenu ariaLabel="Actions" items={[{ label: 'Edit', onClick }]} />);

    open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));

    expect(onClick).toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape and on an outside click', () => {
    render(<KebabMenu ariaLabel="Actions" items={[{ label: 'Edit' }]} />);

    open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    open();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('consumes the first Escape inside a modal and lets the next close the modal', () => {
    render(<ModalWithKebab />);

    open();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Edit' }), {
      key: 'Escape',
      code: 'Escape',
    });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), {
      key: 'Escape',
      code: 'Escape',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders section headers as non-interactive labels', () => {
    // The grouped overflow menu (/media, /settings) leans on this: a flat list
    // of 40+ studios is unscannable.
    render(
      <KebabMenu
        ariaLabel="More tools"
        items={[
          { header: 'AI Media' },
          { label: 'OpenAI', onClick: vi.fn() },
          { header: 'Content Pack' },
          { label: 'Icons', onClick: vi.fn() },
        ]}
      />
    );

    open('More tools');
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('AI Media')).toBeTruthy();
    expect(within(menu).getByText('Content Pack')).toBeTruthy();
    // Headers are labels, not choices.
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(2);
  });

  it('gives same-label items distinct keys', () => {
    // Grouped menus can repeat an entry name under two headers; content-derived
    // keys would collide and React would warn about duplicate children.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <KebabMenu
        ariaLabel="More tools"
        items={[
          { header: 'AI Media' },
          { label: 'OpenAI', onClick: vi.fn() },
          { header: 'Content Pack' },
          { label: 'OpenAI', onClick: vi.fn() },
        ]}
      />
    );

    open('More tools');
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem')).toHaveLength(2);
    const duplicateKeyWarnings = error.mock.calls.filter((args) =>
      String(args[0]).includes('same key')
    );
    error.mockRestore();
    expect(duplicateKeyWarnings).toHaveLength(0);
  });

  it('caps its height so a long grouped menu cannot run off a phone', () => {
    render(
      <KebabMenu
        ariaLabel="More tools"
        items={Array.from({ length: 44 }, (_, i) => ({ label: `Item ${i}` }))}
      />
    );

    open('More tools');
    const menu = screen.getByRole('menu');
    expect(menu.className).toContain('max-h-[70vh]');
    expect(menu.className).toContain('overflow-y-auto');
  });

  it('renders dividers and link items', () => {
    render(
      <KebabMenu
        ariaLabel="Actions"
        items={[
          { label: 'Open', href: '/somewhere' },
          { divider: true },
          { label: 'Delete', danger: true, onClick: vi.fn() },
        ]}
      />
    );

    open();
    expect(screen.getByRole('menuitem', { name: 'Open' }).getAttribute('href')).toBe('/somewhere');
    expect(screen.getByRole('menuitem', { name: 'Delete' }).className).toContain('text-red-700');
  });

  it('supports keyboard opening, roving navigation, and Escape focus restoration', () => {
    render(
      <KebabMenu
        ariaLabel="Actions"
        items={[
          { header: 'Brand' },
          { label: 'Edit', onClick: vi.fn() },
          { divider: true },
          { label: 'Delete', onClick: vi.fn() },
        ]}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Actions' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    const edit = within(menu).getByRole('menuitem', { name: 'Edit' });
    const remove = within(menu).getByRole('menuitem', { name: 'Delete' });
    expect(document.activeElement).toBe(edit);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(remove);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Tab so focus can move on', () => {
    render(
      <KebabMenu
        ariaLabel="Actions"
        items={[{ label: 'Edit', onClick: vi.fn() }, { label: 'Delete', onClick: vi.fn() }]}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Actions' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });

    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens at the last item with ArrowUp and restores focus after selection', () => {
    const onClick = vi.fn();
    render(
      <KebabMenu
        ariaLabel="Actions"
        items={[{ label: 'Edit' }, { label: 'Delete', onClick }]}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Actions' });
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    const remove = screen.getByRole('menuitem', { name: 'Delete' });
    expect(document.activeElement).toBe(remove);
    fireEvent.click(remove);

    expect(onClick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('accepts a labelled trigger in place of the dots', () => {
    render(<KebabMenu ariaLabel="New design" trigger={<span>+ New Design</span>} items={[{ label: 'Designer' }]} />);
    expect(screen.getByRole('button', { name: 'New design' }).textContent).toBe('+ New Design');
  });

  it('opens above the trigger when pinned to the bottom', () => {
    render(<KebabMenu ariaLabel="More" openDirection="up" items={[{ label: 'Tags' }]} />);
    open('More');
    expect(screen.getByRole('menu').className).toContain('bottom-[calc(100%+4px)]');
    expect(screen.getByRole('menu').className).not.toContain('top-[calc(100%+4px)]');
  });
});
