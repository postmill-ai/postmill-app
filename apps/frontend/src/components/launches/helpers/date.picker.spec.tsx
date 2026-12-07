import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, fallback?: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback || _k
    ),
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, ...p }: any) => <button {...p}>{children}</button>,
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
  afterEach(() => {
    window.localStorage.clear();
  });

  it('shows the named user time zone without hovering', () => {
    window.localStorage.setItem('timezone', 'Asia/Manila');
    const view = render(
      <DatePicker date={dayjs('2026-08-28T15:36:00Z')} onChange={vi.fn()} />
    );

    expect(view.getByText('GMT+8 Manila')).toBeTruthy();
  });

  it('shows the client time with the user time beside it', () => {
    window.localStorage.setItem('timezone', 'Asia/Manila');
    window.localStorage.setItem('isUS', 'US');
    const view = render(
      <DatePicker
        date={dayjs('2026-12-06T22:00:00Z')}
        onChange={vi.fn()}
        timezone="Australia/Sydney"
      />
    );

    expect(view.getByText('12/07/2026 09:00 AM')).toBeTruthy();
    expect(view.getByText('GMT+11 Sydney')).toBeTruthy();
    expect(view.getByText('12/07/2026 06:00 AM your time')).toBeTruthy();
  });

  it('converts an edited client wall time to the correct UTC instant', () => {
    window.localStorage.setItem('timezone', 'Asia/Manila');
    const onChange = vi.fn();
    const view = render(
      <DatePicker
        date={dayjs('2026-12-06T22:00:00Z')}
        onChange={onChange}
        timezone="Australia/Sydney"
      />
    );

    fireEvent.click(view.container.querySelector('.cursor-pointer')!);
    fireEvent.input(view.container.querySelector('input[type="time"]')!, {
      target: { value: '10:00' },
    });

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0][0].utc().toISOString()).toBe(
      '2026-12-06T23:00:00.000Z'
    );
  });

  it('hides the secondary label when client and user zones match', () => {
    window.localStorage.setItem('timezone', 'Australia/Sydney');
    const view = render(
      <DatePicker
        date={dayjs('2026-12-06T22:00:00Z')}
        onChange={vi.fn()}
        timezone="Australia/Sydney"
      />
    );

    expect(view.queryByText(/your time/)).toBeNull();
  });

  // Mantine 9 throws "MantineProvider was not found in component tree" when its
  // components render outside a provider — the app tree has none, so the picker
  // popover carries its own. Opening the editor must not crash the page.
  it('opens the Mantine date/time popover without a provider crash', () => {
    const onChange = vi.fn();
    const view = render(
      <DatePicker date={dayjs('2026-08-28T15:36:00Z')} onChange={onChange} />
    );

    const trigger = view.container.querySelector('.cursor-pointer')!;
    expect(() => fireEvent.click(trigger)).not.toThrow();

    // The popover actually mounted: calendar grid + time input + close button.
    expect(view.container.querySelector('table')).toBeTruthy();
    expect(view.container.querySelector('input[type="time"]')).toBeTruthy();
    expect(view.getByText('Close')).toBeTruthy();
  });
});
