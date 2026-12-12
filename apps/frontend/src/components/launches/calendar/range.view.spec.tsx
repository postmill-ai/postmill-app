import React from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import { RangeView } from './range.view';

dayjs.extend(isoWeek);
dayjs.extend(utc);

const state = { start: '2026-11-01', end: '2026-11-07' };

vi.mock('./context', () => ({
  useCalendar: () => ({ startDate: state.start, endDate: state.end }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => (
    <div data-testid="calendar-day" data-date={getDate.format('YYYY-MM-DD')} />
  ),
}));

vi.mock('./helpers', () => ({
  convertTimeFormatBasedOnLocality: (time: number) => `${time}:00`,
  hours: Array.from({ length: 24 }, (_, i) => i),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

const renderedDates = () =>
  Array.from(
    new Set(
      screen
        .getAllByTestId('calendar-day')
        .map((cell) => cell.getAttribute('data-date') as string)
    )
  );

const expectedDates = (start: string, end: string) => {
  const from = dayjs.utc(start);
  const count = Math.min(92, dayjs.utc(end).diff(from, 'day') + 1);
  return Array.from({ length: count }, (_, i) =>
    from.add(i, 'day').format('YYYY-MM-DD')
  );
};

const renderRange = (start: string, end: string, calendarZone: string) => {
  state.start = start;
  state.end = end;
  vi.stubGlobal('localStorage', { getItem: () => calendarZone });
  render(<RangeView />);
  return renderedDates();
};

describe('RangeView', () => {
  // `newDayjs` resolves the calendar zone with the runtime zone's date fields,
  // so a user whose saved timezone differs from their browser's (Settings →
  // Current Timezone) is where the range grid drops days. Pin the runtime zone
  // so the cross-zone cases below reproduce on any machine.
  const runtimeZone = process.env.TZ;

  beforeAll(() => {
    process.env.TZ = 'UTC';
  });

  afterAll(() => {
    if (runtimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = runtimeZone;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    state.start = '2026-11-01';
    state.end = '2026-11-07';
  });

  it('renders distinct day columns across the DST change', () => {
    const dates = renderRange('2026-11-01', '2026-11-07', 'America/Los_Angeles');

    // 7 days * 24 hours
    expect(screen.getAllByTestId('calendar-day')).toHaveLength(168);
    expect(dates).toHaveLength(7);
    expect(dates[0]).toBe('2026-11-01');
    expect(dates[dates.length - 1]).toBe('2026-11-07');
  });

  it.each([
    ['America/Los_Angeles', '2026-11-01', '2026-11-07'],
    ['Europe/Berlin', '2026-10-25', '2026-10-31'],
    ['Europe/Berlin', '2026-03-29', '2026-04-04'],
  ])(
    '%s range %s..%s renders distinct days across the DST change',
    (calendarZone, start, end) => {
      const dates = renderRange(start, end, calendarZone);
      const expected = expectedDates(start, end);
      expect(dates).toEqual(expected);
      expect(screen.getAllByTestId('calendar-day')).toHaveLength(
        expected.length * 24
      );
    }
  );

  // A range that only touches the transition day is fine; the bug needs a range
  // whose endpoints sit on different offsets, i.e. it starts before the shift
  // and ends after it.
  it.each([
    ['Europe/London', '2026-03-28', '2026-03-30'],
    ['Europe/London', '2026-03-20', '2026-04-04'],
    ['Europe/Dublin', '2026-03-27', '2026-03-30'],
    ['Africa/Casablanca', '2026-03-21', '2026-03-23'],
    ['Antarctica/Troll', '2026-03-28', '2026-03-30'],
  ])(
    '%s range %s..%s keeps every date when the calendar zone differs from the runtime zone',
    (calendarZone, start, end) => {
      const dates = renderRange(start, end, calendarZone);
      const expected = expectedDates(start, end);
      expect(dates).toEqual(expected);
      expect(screen.getAllByTestId('calendar-day')).toHaveLength(
        expected.length * 24
      );
    }
  );
});
