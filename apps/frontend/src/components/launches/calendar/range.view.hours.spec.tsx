import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import { RangeView } from './range.view';

const capturedDates: dayjs.Dayjs[] = [];
const state = { startDate: '2026-03-08', endDate: '2026-03-08' };

vi.mock('./context', () => ({
  useCalendar: () => ({ ...state }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => {
    capturedDates.push(getDate);
    return <div data-testid="calendar-cell" data-iso={getDate.toISOString()} />;
  },
}));

// Importing the real helpers pulls in the composer and its UI kit, which cannot
// load in this unit test. Only the two exports RangeView uses matter here.
vi.mock('./helpers', () => ({
  convertTimeFormatBasedOnLocality: (hour: number) => `${hour}:00`,
  hours: Array.from({ length: 24 }, (_, i) => i),
}));

describe('RangeView hours', () => {
  beforeEach(() => {
    capturedDates.length = 0;
    state.startDate = '2026-03-08';
    state.endDate = '2026-03-08';
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves each hour in the offset for that hour on a spring-forward day', () => {
    render(<RangeView />);

    const hours = capturedDates.map((date) => date.toISOString());

    // One-day range: 24 rows, one column.
    expect(hours).toHaveLength(24);
    expect(hours[2]).toBe('2026-03-08T10:00:00.000Z');
    expect(hours[3]).toBe('2026-03-08T10:00:00.000Z');
    expect(hours[4]).toBe('2026-03-08T11:00:00.000Z');
  });

  it('resolves each hour in the offset for that hour on a fall-back day', () => {
    state.startDate = '2026-11-01';
    state.endDate = '2026-11-01';
    render(<RangeView />);

    const hours = capturedDates.map((date) => date.toISOString());

    expect(hours[2]).toBe('2026-11-01T10:00:00.000Z');
    expect(hours[3]).toBe('2026-11-01T11:00:00.000Z');
  });
});
