import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const { default: dayjs } = await import('dayjs');
  const { default: utc } = await import('dayjs/plugin/utc');
  const { default: timezone } = await import('dayjs/plugin/timezone');
  dayjs.extend(utc);
  dayjs.extend(timezone);
  return {
    getTimezone: () => 'America/New_York',
    newDayjs: (value?: any) =>
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? dayjs.tz(value, 'America/New_York')
        : dayjs(value).tz('America/New_York'),
  };
});

vi.mock('./context', () => ({
  CalendarContext: { Provider: ({ children }: any) => children },
  useCalendar: () => ({
    startDate: '2026-11-16',
    endDate: '2026-11-22',
    integrations: [] as never[],
    posts: [] as never[],
    timezone: 'America/New_York',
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

describe('DayView current-hour row zone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-16T16:30:00.000Z'));
    process.env.TZ = 'Asia/Kolkata';
  });

  afterEach(() => {
    process.env.TZ = 'UTC';
    vi.useRealTimers();
  });

  it('keeps the sparse current-hour row in the calendar zone', () => {
    render(<DayView />);

    const cell = screen.getByTestId('calendar-cell');
    // 16:30 UTC is 11:30 in New York, so the current row starts at 11:00 there.
    // A runtime zone of Asia/Kolkata must not leak into the row's wall clock.
    expect(cell.getAttribute('data-hour')).toBe('11');
    expect(cell.getAttribute('data-minute')).toBe('0');
  });
});
