import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import { WeekView } from './week.view';

const capturedDates: dayjs.Dayjs[] = [];
const state = { startDate: '2026-03-08' };

vi.mock('./context', () => ({
  useCalendar: () => ({
    startDate: state.startDate,
    endDate: state.startDate,
  }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => {
    capturedDates.push(getDate);
    return <div data-testid="calendar-cell" data-iso={getDate.toISOString()} />;
  },
}));

// Importing the real helpers pulls in the composer and its UI kit, which cannot
// load in this unit test. Only the two exports WeekView uses matter here.
vi.mock('./helpers', () => ({
  convertTimeFormatBasedOnLocality: (hour: number) => `${hour}:00`,
  hours: Array.from({ length: 24 }, (_, i) => i),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

const hoursForDay = (dayIndex: number) =>
  Array.from({ length: 24 }, (_, hour) =>
    capturedDates[hour * 7 + dayIndex].toISOString()
  );

describe('WeekView hours', () => {
  beforeEach(() => {
    capturedDates.length = 0;
    state.startDate = '2026-03-08';
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves each hour in the offset for that hour on a spring-forward day', () => {
    render(<WeekView />);

    const hours = hoursForDay(0);

    // America/Los_Angeles springs forward at 02:00 on 8 March 2026.
    // 02:00 does not exist; 03:00 PDT is 10:00 UTC and 04:00 PDT is 11:00 UTC.
    // Adding hours to midnight kept the PST offset and gave 03:00 PST (11:00 UTC).
    expect(hours[2]).toBe('2026-03-08T10:00:00.000Z');
    expect(hours[3]).toBe('2026-03-08T10:00:00.000Z');
    expect(hours[4]).toBe('2026-03-08T11:00:00.000Z');
  });

  it('resolves each hour in the offset for that hour on a fall-back day', () => {
    state.startDate = '2026-11-01';
    render(<WeekView />);

    const hours = hoursForDay(0);

    // America/Los_Angeles falls back at 02:00 on 1 November 2026.
    // 02:00 PST is 10:00 UTC; adding hours to midnight kept the PDT offset and
    // gave 02:00 PDT (09:00 UTC).
    expect(hours[2]).toBe('2026-11-01T10:00:00.000Z');
    expect(hours[3]).toBe('2026-11-01T11:00:00.000Z');
  });
});
