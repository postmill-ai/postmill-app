import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (_key: string, fallback: string, params?: Record<string, string>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, value),
        fallback
      ),
}));

vi.mock('@mantine/hooks', () => ({
  useClickOutside: () => ({ current: null as null }),
}));

vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  RepeatIcon: (): null => null,
  DropdownArrowIcon: (): null => null,
}));

import { RepeatComponent } from './repeat.component';

describe('RepeatComponent copy', () => {
  it('shows a label and current value without trailing dots', () => {
    const { rerender } = render(
      <RepeatComponent repeat={null} onChange={vi.fn()} />
    );

    expect(screen.getByText('Repeat: Never')).toBeTruthy();

    rerender(<RepeatComponent repeat={7} onChange={vi.fn()} />);
    expect(screen.getByText('Repeat: Week')).toBeTruthy();
    expect(screen.queryByText(/\.\.\./)).toBeNull();
  });

  it('preserves interval selection behavior', () => {
    const onChange = vi.fn();
    render(<RepeatComponent repeat={null} onChange={onChange} />);

    fireEvent.click(screen.getByText('Repeat: Never'));
    fireEvent.click(screen.getByText('Week'));

    expect(onChange).toHaveBeenCalledWith(7);
  });
});

describe('RepeatComponent keyboard operation (KAN-1263)', () => {
  it('renders the trigger as a menu button with its expanded state', () => {
    render(<RepeatComponent repeat={null} onChange={vi.fn()} />);

    const trigger = screen.getByRole('button', {
      name: 'Repeat: Never',
    });

    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens with a click, focuses the current interval and exposes selection', () => {
    render(<RepeatComponent repeat={null} onChange={vi.fn()} />);

    const trigger = screen.getByRole('button', {
      name: 'Repeat: Never',
    });
    fireEvent.click(trigger);

    const menu = screen.getByRole('menu', { name: 'Repeat interval' });
    const options = within(menu).getAllByRole('menuitemradio');

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(options).toHaveLength(10);
    // `null` is the "Cancel" / never option, which is selected by default.
    expect(options[9].textContent).toBe('Cancel');
    expect(options[9].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(options[9]);
  });

  it('opens from the keyboard with ArrowDown', () => {
    render(<RepeatComponent repeat={7} onChange={vi.fn()} />);

    const trigger = screen.getByRole('button', {
      name: 'Repeat: Week',
    });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    const options = screen.getAllByRole('menuitemradio');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(options[6].textContent).toBe('Week');
    expect(options[6].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(options[6]);
  });

  it('moves through options with the arrow, Home and End keys', () => {
    render(<RepeatComponent repeat={null} onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Repeat: Never' }));
    const menu = screen.getByRole('menu');
    const options = within(menu).getAllByRole('menuitemradio');

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(options[0]);

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(options[9]);

    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(options[0]);

    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(options[9]);
  });

  it('selects an interval and returns focus to the trigger', () => {
    const onChange = vi.fn();
    render(<RepeatComponent repeat={null} onChange={onChange} />);

    const trigger = screen.getByRole('button', {
      name: 'Repeat: Never',
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }));

    expect(onChange).toHaveBeenCalledWith(7);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes with Escape without changing the interval and restores focus', () => {
    const onChange = vi.fn();
    render(<RepeatComponent repeat={7} onChange={onChange} />);

    const trigger = screen.getByRole('button', {
      name: 'Repeat: Week',
    });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('treats a stored zero as Never after choosing Cancel', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <RepeatComponent repeat={7} onChange={onChange} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Repeat: Week' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Cancel' }));

    expect(onChange).toHaveBeenCalledWith(0);

    rerender(<RepeatComponent repeat={0} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Repeat: Never' }));

    const cancel = screen.getByRole('menuitemradio', { name: 'Cancel' });
    expect(cancel.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(cancel);
  });
});
