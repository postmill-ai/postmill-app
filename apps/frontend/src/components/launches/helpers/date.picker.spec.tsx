import React from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, fallback?: string) => fallback || _k,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, secondary, ...p }: any) => (
    <button data-secondary={secondary ? 'true' : 'false'} {...p}>
      {children}
    </button>
  ),
}));

// jsdom has no matchMedia; Mantine's use-color-scheme media queries need it.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

import { DatePicker } from './date.picker';

describe('DatePicker (composer/calendar date editor)', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn().mockImplementation((key: string) => key === 'isUS' ? 'US' : 'UTC'),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Mantine 9 throws "MantineProvider was not found in component tree" when its
  // components render outside a provider — the app tree has none, so the picker
  // popover carries its own. Opening the editor must not crash the page.
  it('opens the Mantine date/time popover without a provider crash', () => {
    const onChange = vi.fn();
    const view = render(
      <DatePicker date={dayjs('2026-08-28T15:36:00')} onChange={onChange} />,
    );

    const trigger = view.container.querySelector('.cursor-pointer')!;
    expect(() => fireEvent.click(trigger)).not.toThrow();

    // The popover actually mounted: calendar grid + time input + close button.
    expect(view.container.querySelector('table')).toBeTruthy();
    expect(view.container.querySelector('input[type="time"]')).toBeTruthy();
    expect(view.getByText('Close')).toBeTruthy();
  });

  it('uses the shared month-first date and US time display by default', () => {
    const view = render(
      <DatePicker date={dayjs('2026-08-28T15:36:00')} onChange={vi.fn()} />,
    );

    expect(view.getByText('Aug 28, 2026 03:36 PM')).toBeTruthy();
  });

  it('supports date-only clearing without a time input', () => {
    const onClear = vi.fn();
    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00')}
        onChange={vi.fn()}
        onClear={onClear}
        showTime={false}
        allowPast
        showTimezone={false}
      />,
    );

    expect(view.getByText('Aug 28, 2026')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledOnce();

    fireEvent.click(view.container.querySelector('.cursor-pointer')!);
    expect(view.container.querySelector('table')).toBeTruthy();
    expect(view.container.querySelector('input[type="time"]')).toBeNull();
  });

  it('can keep the popover Close action secondary below the trigger', () => {
    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00')}
        onChange={vi.fn()}
        secondaryClose
        popoverBelow
      />,
    );
    fireEvent.click(view.container.querySelector('.cursor-pointer')!);
    expect(view.getByText('Close').getAttribute('data-secondary')).toBe('true');
    expect(view.container.querySelector('.top-full')).toBeTruthy();
  });
});
