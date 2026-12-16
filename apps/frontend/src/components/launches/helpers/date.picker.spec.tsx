import React from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { useHotkeys } from 'react-hotkeys-hook';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, fallback?: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback || _k
    ),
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

const ModalEscapeHarness = () => {
  const [modalOpen, setModalOpen] = React.useState(true);
  useHotkeys(
    'Escape',
    (event) => {
      if (!event.defaultPrevented) setModalOpen(false);
    },
    { enableOnFormTags: true }
  );

  return modalOpen ? (
    <div role="dialog" aria-label="Scheduling">
      <DatePicker
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        showTime={false}
        showTimezone={false}
      />
    </div>
  ) : null;
};

describe('DatePicker (composer/calendar date editor)', () => {
  beforeEach(() => {
    const values: Record<string, string> = { isUS: 'US', timezone: 'UTC' };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values[key] ?? null,
      setItem: (key: string, value: string) => {
        values[key] = value;
      },
      removeItem: (key: string) => {
        delete values[key];
      },
      clear: () => {
        for (const key of Object.keys(values)) delete values[key];
      },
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
      <DatePicker date={dayjs('2026-08-28T15:36:00Z')} onChange={onChange} />
    );

    const trigger = view.container.querySelector('.cursor-pointer')!;
    expect(() => fireEvent.click(trigger)).not.toThrow();

    // The popover actually mounted: calendar grid + time input + close button.
    expect(view.container.querySelector('table')).toBeTruthy();
    expect(view.container.querySelector('input[type="time"]')).toBeTruthy();
    expect(view.getByText('Close')).toBeTruthy();
  });

  // Browsers block storage (cookies disabled, private mode, sandboxed embeds)
  // by throwing on the `window.localStorage` getter itself, not by returning
  // null. The picker reads the isUS preference and the timezone during render,
  // so an unguarded read crashes the whole composer/calendar view.
  it('renders and opens when web storage access throws', () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access is denied', 'SecurityError');
      },
    });

    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        timezone="UTC"
      />
    );

    expect(view.container.textContent).toContain('Aug 28, 2026');
    fireEvent.click(view.container.querySelector('.cursor-pointer')!);
    expect(view.container.querySelector('table')).toBeTruthy();
  });

  it('exposes a native trigger and restores focus after Escape', () => {
    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        showTime={false}
        showTimezone={false}
      />
    );

    const trigger = view.getByRole('button', { name: 'Aug 28, 2026' });
    expect(trigger.tabIndex).toBe(0);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    trigger.focus();
    fireEvent.click(trigger);
    const popover = document.getElementById(trigger.getAttribute('aria-controls')!);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(popover).toBeTruthy();
    expect(popover!.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(popover!, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('references the popover only while it is mounted', () => {
    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        showTime={false}
        showTimezone={false}
      />
    );

    const trigger = view.getByRole('button', { name: 'Aug 28, 2026' });
    const expectMountedReference = () => {
      const controls = trigger.getAttribute('aria-controls');
      expect(controls).toBeTruthy();
      expect(document.getElementById(controls!)).not.toBeNull();
    };
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);
    expectMountedReference();
    fireEvent.click(view.getByText('Close'));
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);
    expectMountedReference();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);
    expectMountedReference();
    fireEvent.mouseDown(document.body);
    expect(trigger.getAttribute('aria-controls')).toBeNull();
  });

  it('keeps Escape in the picker from closing the surrounding modal', () => {
    const view = render(<ModalEscapeHarness />);
    const trigger = view.getByRole('button', { name: 'Aug 28, 2026' });

    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' });

    expect(view.getByRole('dialog', { name: 'Scheduling' })).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });
    expect(view.queryByRole('dialog', { name: 'Scheduling' })).toBeNull();
  });

  it('uses the shared month-first date and US time display by default', () => {
    const view = render(
      <DatePicker date={dayjs('2026-08-28T15:36:00Z')} onChange={vi.fn()} />
    );

    expect(view.getByText('Aug 28, 2026 03:36 PM')).toBeTruthy();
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
    const view = render(
      <DatePicker
        date={dayjs('2026-12-06T22:00:00Z')}
        onChange={vi.fn()}
        timezone="Australia/Sydney"
      />
    );

    expect(view.getByText('Dec 7, 2026 09:00 AM')).toBeTruthy();
    expect(view.getByText('GMT+11 Sydney')).toBeTruthy();
    expect(view.getByText('Dec 7, 2026 06:00 AM your time')).toBeTruthy();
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

  it.each([
    // 2026-10-04 02:00 Sydney starts DST: 01:30 is GMT+10, 03:30 is GMT+11.
    ['01:30', '2026-10-03T15:30:00.000Z'],
    ['03:30', '2026-10-03T16:30:00.000Z'],
  ])(
    'converts an edited client wall time on the DST-change day (%s) to the correct instant',
    (value, expected) => {
      window.localStorage.setItem('timezone', 'Asia/Manila');
      const onChange = vi.fn();
      const view = render(
        <DatePicker
          date={dayjs('2026-10-03T16:00:00Z')}
          onChange={onChange}
          timezone="Australia/Sydney"
        />
      );

      fireEvent.click(view.container.querySelector('.cursor-pointer')!);
      fireEvent.input(view.container.querySelector('input[type="time"]')!, {
        target: { value },
      });

      expect(onChange).toHaveBeenCalledOnce();
      expect(onChange.mock.calls[0][0].utc().toISOString()).toBe(expected);
    }
  );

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

  it('supports date-only clearing without a time input', () => {
    const onClear = vi.fn();
    const view = render(
      <DatePicker
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        onClear={onClear}
        showTime={false}
        allowPast
        showTimezone={false}
      />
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
        date={dayjs('2026-08-28T15:36:00Z')}
        onChange={vi.fn()}
        secondaryClose
        popoverBelow
      />
    );
    fireEvent.click(view.container.querySelector('.cursor-pointer')!);
    expect(view.getByText('Close').getAttribute('data-secondary')).toBe('true');
    expect(view.container.querySelector('.top-full')).toBeTruthy();
  });
});
