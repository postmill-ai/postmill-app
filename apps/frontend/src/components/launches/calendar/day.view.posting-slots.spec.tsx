import React from 'react';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Default posting slots are minutes after UTC midnight (02:00, 06:40, 11:40 UTC).
// West of UTC the first two fall on the previous calendar day as instants.
const calendar = {
  startDate: '2026-12-21',
  timezone: 'America/Los_Angeles',
  userTimezone: 'America/Los_Angeles',
  integrations: [
    {
      id: 'channel-1',
      name: 'Channel',
      identifier: 'bluesky',
      picture: '',
      time: [{ time: 120 }, { time: 400 }, { time: 700 }],
    },
  ],
  posts: [],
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
  NowLine: () => null,
  useCurrentMinute: () => dayjs('2027-02-01T12:00:00.000Z'),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { DayView } from './day.view';

describe('DayView posting slots', () => {
  beforeEach(() => {
    window.localStorage.setItem('isUS', 'US');
  });

  it('places every daily slot on the shown day, in time order', () => {
    const { container, getAllByTestId } = render(<DayView />);

    // 02:00, 06:40 and 11:40 UTC are 6:00 PM, 10:40 PM and 3:40 AM in Los Angeles.
    const labels = [...container.querySelectorAll('.text-center span')].map((el) => el.textContent);
    expect(labels).toEqual(['3:40 AM', '6:00 PM', '10:40 PM']);
    const rows = getAllByTestId('calendar-column').map((row) => row.textContent);
    expect(rows).toEqual([
      '2026-12-21T11:40:00.000Z', // 3:40 AM
      '2026-12-22T02:00:00.000Z', // 6:00 PM
      '2026-12-22T06:40:00.000Z', // 10:40 PM
    ]);
  });
});
