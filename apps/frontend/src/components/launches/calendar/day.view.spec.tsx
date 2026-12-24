import React from 'react';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { describe, expect, it, vi } from 'vitest';

dayjs.extend(utc);

vi.mock('./context', () => ({
  CalendarContext: { Provider: ({ children }: any) => children },
  useCalendar: () => ({
    startDate: '2030-01-01',
    integrations: [
      {
        id: 'channel-1',
        name: 'Channel',
        identifier: 'x',
        picture: '',
        time: [] as never[],
      },
    ],
    posts: [
      {
        id: 'draft-1',
        state: 'DRAFT',
        publishDate: '2030-01-01T09:00:00.000Z',
        integration: null as null,
      },
    ],
  }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: () => <div data-testid="calendar-column" />,
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
  getTimezone: () => 'UTC',
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils',
  () => ({ isUSCitizen: () => false })
);

import { DayView } from './day.view';

describe('DayView', () => {
  it('renders a dated channel-less draft without throwing', () => {
    render(<DayView />);

    expect(screen.getByTestId('calendar-column')).toBeTruthy();
  });
});
