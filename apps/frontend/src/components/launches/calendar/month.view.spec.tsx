import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { MonthView } from './month.view';

dayjs.extend(isoWeek);

const state = { start: '2026-06-01' };

vi.mock('./context', () => ({
  useCalendar: () => ({ startDate: state.start }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => (
    <div data-testid="calendar-day" data-date={getDate.format('YYYY-MM-DD')} />
  ),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

describe('MonthView', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    state.start = '2026-06-01';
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
    vi.stubGlobal('localStorage', {
      getItem: () => 'Pacific/Pago_Pago',
    });

    render(<MonthView />);

    const days = screen.getAllByTestId('calendar-day');
    expect(days).toHaveLength(42);
    expect(days[0].getAttribute('data-date')).toBe('2026-06-01');
    expect(days[41].getAttribute('data-date')).toBe('2026-07-12');
  });

  it.each([
    ['America/Los_Angeles', '2026-11-01', '2026-10-26', '2026-12-06'],
    ['Europe/Berlin', '2026-10-01', '2026-09-28', '2026-11-08'],
    ['Europe/Berlin', '2026-03-01', '2026-02-23', '2026-04-05'],
  ])(
    '%s %s shows 42 distinct days across the DST change',
    (zone, start, first, last) => {
      state.start = start;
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
});
