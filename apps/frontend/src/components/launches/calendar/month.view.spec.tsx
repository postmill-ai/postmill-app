import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import { MonthView } from './month.view';

dayjs.extend(isoWeek);

vi.mock('./context', () => ({
  useCalendar: () => ({ startDate: '2026-06-01' }),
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
  });

  it('builds the 42-day grid in the configured zone instead of the browser zone', () => {
    render(<MonthView />);

    const days = screen.getAllByTestId('calendar-day');
    expect(days).toHaveLength(42);
    expect(days[0].getAttribute('data-date')).toBe('2026-06-01');
    expect(days[41].getAttribute('data-date')).toBe('2026-07-12');
  });
});
