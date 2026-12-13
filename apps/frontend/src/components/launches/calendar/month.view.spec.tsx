import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { MonthView } from './month.view';

dayjs.extend(isoWeek);

const state = { start: '2026-06-01', timezone: 'America/Los_Angeles' };
const capturedDates: dayjs.Dayjs[] = [];

vi.mock('./context', () => ({
  useCalendar: () => ({ startDate: state.start, timezone: state.timezone }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => {
    capturedDates.push(getDate);
    return <div data-testid="calendar-day" data-date={getDate.format('YYYY-MM-DD')} />;
  },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

describe('MonthView', () => {
  beforeEach(() => {
    capturedDates.length = 0;
    state.start = '2026-06-01';
    state.timezone = 'America/Los_Angeles';
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds the 42-day grid in the configured zone instead of the browser zone', () => {
    render(<MonthView />);

    const days = screen.getAllByTestId('calendar-day');
    expect(days).toHaveLength(42);
    expect(days[0].getAttribute('data-date')).toBe('2026-06-01');
    expect(days[41].getAttribute('data-date')).toBe('2026-07-12');
  });

  it('starts June 2026 on June 1 when the user zone is behind the browser', () => {
    state.start = '2026-06-01';
    state.timezone = 'Pacific/Pago_Pago';
    vi.stubGlobal('localStorage', {
      getItem: () => 'Pacific/Pago_Pago',
    });

    render(<MonthView />);

    const days = screen.getAllByTestId('calendar-day');
    expect(days).toHaveLength(42);
    expect(days[0].getAttribute('data-date')).toBe('2026-06-01');
    expect(days[41].getAttribute('data-date')).toBe('2026-07-12');
  });

  it('starts August 2026 on the Monday before the 1st', () => {
    state.start = '2026-08-01';
    state.timezone = 'America/Los_Angeles';
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });

    render(<MonthView />);

    const dates = screen
      .getAllByTestId('calendar-day')
      .map((day) => day.getAttribute('data-date'))
      .filter((date): date is string => date !== null);
    expect(dates).toHaveLength(42);
    expect(dates[0]).toBe('2026-07-27');
    expect(dates[41]).toBe('2026-09-06');

    // Every cell is the next calendar day, with no repeats or gaps.
    for (let i = 1; i < dates.length; i++) {
      expect(dayjs(dates[i - 1]).add(1, 'day').format('YYYY-MM-DD')).toBe(
        dates[i]
      );
    }
  });

  it.each([
    ['America/Los_Angeles', '2026-11-01', '2026-10-26', '2026-12-06'],
    ['Europe/Berlin', '2026-10-01', '2026-09-28', '2026-11-08'],
    ['Europe/Berlin', '2026-03-01', '2026-02-23', '2026-04-05'],
  ])(
    '%s %s shows 42 distinct days across the DST change',
    (zone, start, first, last) => {
      state.start = start;
      state.timezone = zone;
      vi.stubGlobal('localStorage', {
        getItem: () => zone,
      });

      render(<MonthView />);

      const days = screen.getAllByTestId('calendar-day');
      const dates = days.map((day) => day.getAttribute('data-date'));
      expect(new Set(dates).size).toBe(42);
      expect(dates[0]).toBe(first);
      expect(dates[41]).toBe(last);
    }
  );

  it('saves month-view drops in the calendar zone, not the user zone', () => {
    state.start = '2026-12-01';
    state.timezone = 'Australia/Sydney';
    vi.stubGlobal('localStorage', {
      getItem: () => 'Asia/Manila',
    });

    render(<MonthView />);

    const days = screen.getAllByTestId('calendar-day');
    const index = days.findIndex(
      (day) => day.getAttribute('data-date') === '2026-12-15'
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect(
      capturedDates[index]
        .startOf('day')
        .hour(9)
        .minute(0)
        .toISOString()
    ).toBe('2026-12-14T22:00:00.000Z');
  });
});
