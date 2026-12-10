import React from 'react';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

dayjs.extend(utc);

const fetchMock = vi.fn();

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
  getTimezone: () => 'UTC',
}));

vi.mock('./day.view', () => ({ DayView: () => <div data-testid="day-view" /> }));
vi.mock('./week.view', () => ({ WeekView: () => <div data-testid="week-view" /> }));
vi.mock('./month.view', () => ({ MonthView: () => <div data-testid="month-view" /> }));
vi.mock('./list.view', () => ({ ListView: () => <div data-testid="list-view" /> }));
vi.mock('./range.view', () => ({ RangeView: () => <div data-testid="range-view" /> }));
vi.mock('./mobile.view', () => ({ MobileView: () => <div data-testid="mobile-view" /> }));
vi.mock('./grid', () => ({ CalendarColumn: () => null, SetSelectionModal: () => null }));
vi.mock('./card', () => ({ CalendarItem: () => null }));
vi.mock('./helpers', () => ({
  IconButton: () => null,
  EditSettings: () => null,
  CopyDebug: () => null,
  Duplicate: () => null,
  Preview: () => null,
  Statistics: () => null,
  DeletePost: () => null,
}));
vi.mock('./header', () => ({ CalendarHeader: () => null }));
vi.mock('./sidebar', () => ({ CalendarSidebar: () => null }));

import { CalendarWeekProvider, useCalendar } from '../calendar.context';
import { Calendar } from './index';

const response = (ok: boolean, body: unknown) =>
  ({ ok, json: async () => body }) as Response;

const ContextProbe = () => {
  const { posts, undatedPosts, error } = useCalendar();
  return (
    <div data-testid="calendar-context">
      {JSON.stringify({
        postIds: posts.map((post) => post.id),
        undatedCount: undatedPosts.length,
        hasError: !!error,
      })}
    </div>
  );
};

describe('CalendarWeekProvider undated draft failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') {
        return response(false, { message: 'Unavailable' });
      }
      if (path.startsWith('/posts?')) {
        return response(true, {
          p: [
            {
              i: 'draft-1',
              c: 'Calendar draft',
              d: '2030-01-01T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-1',
              n: null,
              tg: [],
            },
          ],
          comments: [],
        });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path.startsWith('/campaigns?') || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });
  });

  it('keeps loaded posts and the calendar visible when only the tray request fails', async () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <ContextProbe />
          <Calendar />
        </CalendarWeekProvider>
      </SWRConfig>
    );

    expect(await screen.findByTestId('week-view')).toBeTruthy();
    expect(screen.queryByText("Couldn't load posts")).toBeNull();
    expect(screen.getByTestId('calendar-context').textContent).toBe(
      JSON.stringify({
        postIds: ['draft-1'],
        undatedCount: 0,
        hasError: false,
      })
    );
  });
});
