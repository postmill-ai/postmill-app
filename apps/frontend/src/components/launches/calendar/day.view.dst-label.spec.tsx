import React from 'react';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calendar = {
  startDate: '2026-11-01',
  timezone: 'America/Los_Angeles',
  userTimezone: 'Asia/Manila',
  integrations: [] as never[],
  posts: [
    {
      id: 'first-occurrence',
      state: 'QUEUE',
      publishDate: '2026-11-01T08:30:00.000Z',
      integration: null as null,
    },
    {
      id: 'second-occurrence',
      state: 'QUEUE',
      publishDate: '2026-11-01T09:30:00.000Z',
      integration: null as null,
    },
  ],
};

vi.mock('./context', () => ({
  CalendarContext: { Provider: ({ children }: any) => children },
  useCalendar: () => calendar,
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({ getDate }: { getDate: any }) => (
    <div data-testid="calendar-column">{getDate.toISOString()}</div>
  ),
}));

// Keep the day off "today" so DayView does not add its synthetic now row.
vi.mock('./now-line', () => ({
  NowLine: (): null => null,
  useCurrentMinute: () => dayjs('2026-12-15T12:00:00.000Z'),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    ),
}));

import { DayView } from './day.view';

describe('DayView repeated-hour labels', () => {
  beforeEach(() => {
    window.localStorage.setItem('isUS', 'US');
  });

  it('converts each repeated-hour row from its own instant', () => {
    render(<DayView />);

    // 08:30Z is the first 01:30 occurrence and 09:30Z the second. Both rows
    // show 01:30 on the calendar's wall clock, but the viewer's time differs.
    expect(screen.getByText('4:30 PM your time')).toBeTruthy();
    expect(screen.getByText('5:30 PM your time')).toBeTruthy();
  });
});
