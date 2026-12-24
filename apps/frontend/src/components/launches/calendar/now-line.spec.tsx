import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';

let startDate = '2026-11-16';
let userTimezone = 'America/New_York';
let calendarTimezone = 'America/New_York';

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const { default: dayjs } = await import('dayjs');
  const { default: utc } = await import('dayjs/plugin/utc');
  const { default: timezone } = await import('dayjs/plugin/timezone');
  dayjs.extend(utc);
  dayjs.extend(timezone);
  return {
    getTimezone: () => userTimezone,
    newDayjs: (value?: string, timezoneName: string = userTimezone) => {
      return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? dayjs.tz(value, timezoneName)
        : dayjs(value).tz(timezoneName);
    },
  };
});

vi.mock('./context', () => ({
  CalendarContext: { Provider: ({ children }: any) => children },
  useCalendar: () => ({
    startDate,
    endDate: dayjs(startDate).add(6, 'day').format('YYYY-MM-DD'),
    integrations: [] as never[],
    posts: [] as never[],
    timezone: calendarTimezone,
  }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => (
    <div
      data-testid="calendar-cell"
      data-hour={getDate.hour()}
      data-minute={getDate.minute()}
    />
  ),
}));

vi.mock('./helpers', () => ({
  hours: Array.from({ length: 24 }, (_, hour) => hour),
  convertTimeFormatBasedOnLocality: (hour: number) => `${hour}:00`,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils', () => ({
  isUSCitizen: () => true,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

import { DayView } from './day.view';
import { getNowLinePercentage, NowLine } from './now-line';
import { WeekView } from './week.view';

describe('calendar now line', () => {
  beforeEach(() => {
    startDate = '2026-11-16';
    userTimezone = 'America/New_York';
    calendarTimezone = 'America/New_York';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-16T16:30:00.000Z'));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['2026-01-01T11:00:00', 0],
    ['2026-01-01T11:30:00', 50],
    ['2026-01-01T11:45:00', 75],
  ])('positions %s at %i%% of its hour', (value, expected) => {
    expect(getNowLinePercentage(dayjs(value))).toBe(expected);
  });

  it('uses the current hour in the stored timezone and advances across hours', () => {
    render(<WeekView />);

    let line = screen.getByTestId('now-line');
    expect(line.style.top).toBe('50%');
    expect(
      line.parentElement
        ?.querySelector('[data-testid="calendar-cell"]')
        ?.getAttribute('data-hour')
    ).toBe('11');

    act(() => vi.advanceTimersByTime(30 * 60_000));

    line = screen.getByTestId('now-line');
    expect(line.style.top).toBe('0%');
    expect(
      line.parentElement
        ?.querySelector('[data-testid="calendar-cell"]')
        ?.getAttribute('data-hour')
    ).toBe('12');
  });

  it('uses the brand timezone when its date and hour differ from the user timezone', () => {
    userTimezone = 'America/Los_Angeles';
    calendarTimezone = 'America/New_York';
    vi.setSystemTime(new Date('2026-11-17T07:30:00.000Z'));
    render(<WeekView />);

    const line = screen.getByTestId('now-line');
    expect(
      line.parentElement
        ?.querySelector('[data-testid="calendar-cell"]')
        ?.getAttribute('data-hour')
    ).toBe('2');
    expect(line.style.top).toBe('50%');
  });

  it('adds a current-hour row to the sparse day view and moves with the clock', () => {
    render(<DayView />);

    expect(screen.getAllByTestId('calendar-cell')).toHaveLength(1);
    let line = screen.getByTestId('now-line');
    expect(line.style.top).toBe('50%');
    // The synthetic row is a wall time in the calendar zone (New York), so the
    // cell reads 11:00 there even though the runtime clock is 16:00 UTC.
    expect(screen.getByTestId('calendar-cell').getAttribute('data-hour')).toBe(
      '11'
    );
    expect(screen.getByTestId('calendar-cell').getAttribute('data-minute')).toBe('0');

    act(() => vi.advanceTimersByTime(30 * 60_000));

    line = screen.getByTestId('now-line');
    expect(line.style.top).toBe('0%');
    expect(screen.getByTestId('calendar-cell').getAttribute('data-hour')).toBe(
      '12'
    );
  });

  it('shows the now line when the local date differs from the UTC date', () => {
    // New York: 21:30 on the 16th — already the 17th in UTC.
    vi.setSystemTime(new Date('2026-11-17T02:30:00.000Z'));
    startDate = '2026-11-16';
    render(<DayView />);

    const line = screen.getByTestId('now-line');
    const cell = line.parentElement?.querySelector(
      '[data-testid="calendar-cell"]'
    );
    // 02:00 UTC on the 17th is 21:00 on the 16th in the calendar zone.
    expect(cell?.getAttribute('data-hour')).toBe('21');
    expect(cell?.getAttribute('data-minute')).toBe('0');
    expect(line.style.top).toBe('50%');
  });

  it('does not render on a different visible week', () => {
    startDate = '2026-11-17';
    render(<WeekView />);
    expect(screen.queryByTestId('now-line')).toBeNull();
  });

  it('cleans up its minute timer', () => {
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
    const { unmount } = render(<NowLine now={dayjs()} />);
    unmount();
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    const view = render(<WeekView />);
    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
  });
});
