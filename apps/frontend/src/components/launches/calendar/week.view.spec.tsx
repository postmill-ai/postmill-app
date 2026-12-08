import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import { WeekView } from './week.view';

const capturedDates: dayjs.Dayjs[] = [];

vi.mock('./context', () => ({
  useCalendar: () => ({
    startDate: '2026-03-08',
    endDate: '2026-03-14',
  }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: dayjs.Dayjs }) => {
    capturedDates.push(getDate);
    return <div data-testid="calendar-cell" data-iso={getDate.toISOString()} />;
  },
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

describe('WeekView', () => {
  beforeEach(() => {
    capturedDates.length = 0;
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps DST-transition day hours in the user zone, not the previous offset', () => {
    render(<WeekView />);

    // On 8 March 2026 America/Los_Angeles springs forward at 02:00.
    // The 03:00 PDT slot should be 10:00 UTC. With the old
    // startOf('day').add(hour, 'hour') arithmetic (locked to PST -08)
    // the same slot would be 11:00 UTC.
    const isos = screen
      .getAllByTestId('calendar-cell')
      .map((el) => el.getAttribute('data-iso'));

    expect(isos).toContain('2026-03-08T10:00:00.000Z');
    expect(isos).not.toContain('2026-03-08T11:00:00.000Z');
  });
});
