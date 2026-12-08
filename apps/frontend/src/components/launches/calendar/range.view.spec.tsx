import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { RangeView } from './range.view';

dayjs.extend(isoWeek);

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

describe('RangeView', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    state.start = '2026-11-01';
    state.end = '2026-11-07';
  });

  it('renders distinct day columns across the DST change', () => {
    state.start = '2026-11-01';
    state.end = '2026-11-07';

    render(<RangeView />);

    const cells = screen.getAllByTestId('calendar-day');
    // 7 days * 24 hours
    expect(cells).toHaveLength(168);

    const dates = cells.map((cell) => cell.getAttribute('data-date'));
    expect(new Set(dates).size).toBe(7);
    expect(dates[0]).toBe('2026-11-01');
    expect(dates[dates.length - 1]).toBe('2026-11-07');
  });

  it.each([
    ['America/Los_Angeles', '2026-11-01', '2026-11-07'],
    ['Europe/Berlin', '2026-10-25', '2026-10-31'],
    ['Europe/Berlin', '2026-03-29', '2026-04-04'],
  ])(
    '%s range %s..%s renders distinct days across the DST change',
    (zone, start, end) => {
      state.start = start;
      state.end = end;
      vi.stubGlobal('localStorage', {
        getItem: () => zone,
      });

      render(<RangeView />);

      const cells = screen.getAllByTestId('calendar-day');
      const dates = cells.map((cell) => cell.getAttribute('data-date'));
      const dayCount = dayjs.utc(end).diff(dayjs.utc(start), 'day') + 1;
      expect(cells).toHaveLength(dayCount * 24);
      expect(new Set(dates).size).toBe(dayCount);
      expect(dates[0]).toBe(start);
      expect(dates[dates.length - 1]).toBe(end);
    }
  );
});
