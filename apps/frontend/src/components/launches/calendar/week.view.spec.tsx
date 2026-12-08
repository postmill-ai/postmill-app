import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { WeekView } from './week.view';

dayjs.extend(isoWeek);

const state = { start: '2026-11-02' };

vi.mock('./context', () => ({
  useCalendar: () => ({ startDate: state.start, endDate: state.start }),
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

describe('WeekView', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    state.start = '2026-11-02';
  });

  it('renders 7 distinct day columns across the DST change', () => {
    state.start = '2026-11-02';

    render(<WeekView />);

    const cells = screen.getAllByTestId('calendar-day');
    // 7 days * 24 hours
    expect(cells).toHaveLength(168);

    const dates = cells.map((cell) => cell.getAttribute('data-date'));
    expect(new Set(dates).size).toBe(7);
    expect(dates[0]).toBe('2026-11-02');
    expect(dates[dates.length - 1]).toBe('2026-11-08');
  });

  it.each([
    ['America/Los_Angeles', '2026-11-02'],
    ['Europe/Berlin', '2026-03-30'],
    ['Europe/Berlin', '2026-10-26'],
  ])(
    '%s week starting %s renders distinct days across the DST change',
    (zone, start) => {
      state.start = start;
      vi.stubGlobal('localStorage', {
        getItem: () => zone,
      });

      render(<WeekView />);

      const cells = screen.getAllByTestId('calendar-day');
      const dates = cells.map((cell) => cell.getAttribute('data-date'));
      expect(cells).toHaveLength(168);
      expect(new Set(dates).size).toBe(7);
      expect(dates[0]).toBe(start);
    }
  );
});
