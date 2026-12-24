import React from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 10:00Z on 15 Dec 2026 is 02:00 in the Los Angeles calendar zone and 18:00 in
// the Manila viewer's zone. The day is empty apart from the synthetic now row.
const calendar = {
  startDate: '2026-12-15',
  timezone: 'America/Los_Angeles',
  userTimezone: 'Asia/Manila',
  integrations: [] as never[],
  posts: [] as never[],
};

vi.mock('./context', () => ({
  CalendarContext: { Provider: ({ children }: any) => children },
  useCalendar: () => calendar,
}));

vi.mock('./grid', () => ({
  CalendarColumn: () => <div data-testid="calendar-column" />,
}));

vi.mock('./now-line', async () => {
  const { newDayjs } = await import(
    '@postmill-ai/frontend/components/layout/set.timezone'
  );
  return {
    NowLine: (): null => null,
    useCurrentMinute: () =>
      newDayjs('2026-12-15T10:00:00.000Z', 'America/Los_Angeles'),
  };
});

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    ),
}));

import { DayView } from './day.view';

describe('DayView current-hour label', () => {
  beforeEach(() => {
    window.localStorage.setItem('isUS', 'US');
  });

  it('reads the synthetic now row in the calendar zone, not the viewer zone', () => {
    render(<DayView />);

    // The row instant is 10:00Z; its calendar wall time is 02:00, while the
    // viewer's zone (Manila) reads 6:00 PM.
    expect(screen.getByText('2:00 AM')).toBeTruthy();
    expect(screen.getByText('6:00 PM your time')).toBeTruthy();
  });
});
