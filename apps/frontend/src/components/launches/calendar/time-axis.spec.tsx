import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TimeAxisLabel } from './time-axis';
import { CalendarContext } from './context';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

vi.mock('./helpers', () => ({
  convertTimeFormatBasedOnLocality: (hour: number) =>
    `${hour % 12 || 12}:00 ${hour >= 12 ? 'PM' : 'AM'}`,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    ),
}));

const renderLabel = (
  dates: string[],
  minutes = 540,
  timezone = 'Australia/Sydney',
  userTimezone = 'Asia/Manila'
) =>
  render(
    <CalendarContext.Provider
      value={{ timezone, userTimezone } as any}
    >
      <TimeAxisLabel
        dates={dates.map((date) => newDayjs(date, timezone))}
        minutes={minutes}
      />
    </CalendarContext.Provider>
  );

describe('TimeAxisLabel', () => {
  beforeEach(() => {
    window.localStorage.setItem('isUS', 'US');
  });

  it('shows the client hour and exact user time', () => {
    renderLabel(['2026-12-07']);

    expect(screen.getByText('9:00 AM')).toBeTruthy();
    expect(screen.getByText('06:00 AM your time')).toBeTruthy();
  });

  it('hides the secondary label when zones match', () => {
    renderLabel(['2026-12-07'], 540, 'Asia/Manila', 'Asia/Manila');

    expect(screen.queryByText(/your time/)).toBeNull();
  });

  it('does not reuse one offset across a DST-changing range', () => {
    renderLabel(
      ['2026-04-04', '2026-04-06'],
      540,
      'Australia/Sydney',
      'America/New_York'
    );

    expect(screen.getByText('Fri: 06:00 PM')).toBeTruthy();
    expect(screen.getByText('Sun: 07:00 PM')).toBeTruthy();
  });

  it('labels the spring-forward hour in wall time', () => {
    // Los Angeles skips 02:00 on 8 March 2026, so the 03:00 row is 10:00 UTC
    // (06:00 in New York). Adding three hours to midnight would show 07:00.
    renderLabel(['2026-03-08'], 180, 'America/Los_Angeles', 'America/New_York');

    expect(screen.getByText('3:00 AM')).toBeTruthy();
    expect(screen.getByText('06:00 AM your time')).toBeTruthy();
  });

  it('labels the repeated fall-back hours in wall time', () => {
    // Los Angeles repeats 01:00 on 1 November 2026. The 01:00 row addresses the
    // second occurrence (09:00 UTC), which is 05:00 in Manila; adding an hour to
    // midnight would show the first occurrence and read 04:00.
    renderLabel(['2026-11-01'], 60, 'America/Los_Angeles', 'Asia/Manila');

    expect(screen.getByText('1:00 AM')).toBeTruthy();
    expect(screen.getByText('05:00 PM your time')).toBeTruthy();
  });

  it('labels every hour after the fall-back transition in wall time', () => {
    // 02:00 PST is 10:00 UTC (06:00 in Manila). Instant arithmetic from
    // midnight lands on 01:00 PST and would read 05:00.
    renderLabel(['2026-11-01'], 120, 'America/Los_Angeles', 'Asia/Manila');

    expect(screen.getByText('2:00 AM')).toBeTruthy();
    expect(screen.getByText('06:00 PM your time')).toBeTruthy();
  });
});
