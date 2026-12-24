import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

dayjs.extend(utc);

const fetchMock = vi.fn();

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (): null => null }),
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
vi.mock('./grid', () => ({ CalendarColumn: (): null => null, SetSelectionModal: (): null => null }));
vi.mock('./card', () => ({ CalendarItem: (): null => null }));
vi.mock('./helpers', () => ({
  IconButton: (): null => null,
  EditSettings: (): null => null,
  CopyDebug: (): null => null,
  Duplicate: (): null => null,
  Preview: (): null => null,
  Statistics: (): null => null,
  DeletePost: (): null => null,
}));
vi.mock('./header', () => ({ CalendarHeader: (): null => null }));
vi.mock('./sidebar', () => ({ CalendarSidebar: (): null => null }));

import { CalendarWeekProvider, useCalendar } from '../calendar.context';
import { Calendar } from './index';

const response = (ok: boolean, body: unknown) =>
  ({ ok, json: async () => body }) as Response;

const ContextProbe = () => {
  const {
    posts,
    undatedPosts,
    error,
    undatedError,
    reloadUndatedDrafts,
  } = useCalendar();
  return (
    <div>
      <div data-testid="calendar-context">
        {JSON.stringify({
          postIds: posts.map((post) => post.id),
          undatedCount: undatedPosts.length,
          hasError: !!error,
          hasUndatedError: !!undatedError,
        })}
      </div>
      <button onClick={() => reloadUndatedDrafts()}>retry-undated</button>
    </div>
  );
};

const OverrideProbe = () => {
  const { posts, changeDate, clearDateOverride } = useCalendar();
  return (
    <div>
      <button
        type="button"
        data-testid="move-first"
        onClick={() =>
          changeDate('draft-1', dayjs('2031-05-05T12:00:00.000Z'))
        }
      />
      <button
        type="button"
        data-testid="move-second"
        onClick={() =>
          changeDate('draft-2', dayjs('2031-06-06T13:00:00.000Z'))
        }
      />
      <button
        type="button"
        data-testid="clear-first"
        onClick={() => clearDateOverride('draft-1')}
      />
      <div data-testid="override-dates">
        {JSON.stringify(posts.map((post) => [post.id, post.publishDate]))}
      </div>
    </div>
  );
};

describe('CalendarWeekProvider optimistic date overrides', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') return response(true, []);
      if (path.startsWith('/posts?')) {
        return response(true, {
          p: [
            {
              i: 'draft-1',
              c: 'First draft',
              d: '2031-01-01T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-1',
              n: null,
              tg: [],
            },
            {
              i: 'draft-2',
              c: 'Second draft',
              d: '2031-01-02T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-2',
              n: null,
              tg: [],
            },
          ],
          comments: [],
        });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path === '/campaigns' || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });
  });

  it('clears only the rejected post and preserves another post override', async () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <OverrideProbe />
        </CalendarWeekProvider>
      </SWRConfig>
    );

    expect(
      await screen.findByText(
        JSON.stringify([
          ['draft-1', '2031-01-01T09:00:00.000Z'],
          ['draft-2', '2031-01-02T09:00:00.000Z'],
        ])
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId('move-first'));
    fireEvent.click(screen.getByTestId('move-second'));
    expect(screen.getByTestId('override-dates').textContent).toBe(
      JSON.stringify([
        ['draft-1', '2031-05-05T12:00:00.000Z'],
        ['draft-2', '2031-06-06T13:00:00.000Z'],
      ])
    );

    fireEvent.click(screen.getByTestId('clear-first'));
    expect(screen.getByTestId('override-dates').textContent).toBe(
      JSON.stringify([
        ['draft-1', '2031-01-01T09:00:00.000Z'],
        ['draft-2', '2031-06-06T13:00:00.000Z'],
      ])
    );
  });
});

const ApprovalFilterProbe = () => {
  const { posts, setApprovalFilter } = useCalendar();
  return (
    <>
      <button type="button" onClick={() => setApprovalFilter(['pending'])}>
        Pending approval
      </button>
      <div data-testid="approval-filter-posts">
        {posts.map((post) => post.id).join(',')}
      </div>
    </>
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
        hasUndatedError: true,
      })
    );
  });

  it('refetches undated drafts when the tray retry is used', async () => {
    let undatedRequests = 0;
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') {
        undatedRequests += 1;
        if (undatedRequests === 1) {
          return response(false, { message: 'Unavailable' });
        }
        return response(true, {
          p: [
            {
              i: 'undated-1',
              c: 'Undated draft',
              d: null,
              s: 'DRAFT',
              g: 'group-2',
              n: null,
              tg: [],
            },
          ],
          comments: [],
        });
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
      if (path === '/campaigns' || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });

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
    await waitFor(() =>
      expect(screen.getByTestId('calendar-context').textContent).toBe(
        JSON.stringify({
          postIds: ['draft-1'],
          undatedCount: 0,
          hasError: false,
          hasUndatedError: true,
        })
      )
    );

    fireEvent.click(screen.getByText('retry-undated'));

    await waitFor(() =>
      expect(screen.getByTestId('calendar-context').textContent).toBe(
        JSON.stringify({
          postIds: ['draft-1'],
          undatedCount: 1,
          hasError: false,
          hasUndatedError: false,
        })
      )
    );
    expect(undatedRequests).toBe(2);
    expect(screen.getByTestId('week-view')).toBeTruthy();
  });

  it('keeps a null-status campaign draft in the pending approval filter', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') return response(true, []);
      if (path.startsWith('/posts?')) {
        return response(true, {
          p: [
            {
              i: 'legacy-campaign',
              c: 'Campaign draft without a status',
              d: '2030-01-01T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-1',
              n: null,
              tg: [],
              ci: 'campaign-1',
            },
            {
              i: 'standalone-draft',
              c: 'Standalone draft without a status',
              d: '2030-01-01T10:00:00.000Z',
              s: 'DRAFT',
              g: 'group-2',
              n: null,
              tg: [],
              ci: null,
            },
            {
              i: 'scheduled-campaign',
              c: 'Scheduled campaign post without a status',
              d: '2030-01-01T11:00:00.000Z',
              s: 'QUEUE',
              g: 'group-3',
              n: null,
              tg: [],
              ci: 'campaign-1',
            },
            {
              i: 'published-campaign',
              c: 'Published campaign post without a status',
              d: '2030-01-01T12:00:00.000Z',
              s: 'PUBLISHED',
              g: 'group-4',
              n: null,
              tg: [],
              ci: 'campaign-1',
            },
          ],
          comments: [],
        });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path === '/campaigns' || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });

    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <ApprovalFilterProbe />
        </CalendarWeekProvider>
      </SWRConfig>
    );

    await waitFor(() =>
      expect(screen.getByTestId('approval-filter-posts').textContent).toBe(
        'legacy-campaign,standalone-draft,scheduled-campaign,published-campaign'
      )
    );
    fireEvent.click(screen.getByText('Pending approval'));
    await waitFor(() =>
      expect(screen.getByTestId('approval-filter-posts').textContent).toBe(
        'legacy-campaign'
      )
    );
  });
});

describe('CalendarWeekProvider optimistic date overrides', () => {
  const monday = dayjs('2030-01-07T10:00:00.000Z');
  const tuesday = dayjs('2030-01-08T14:00:00.000Z');

  const DateOverrideProbe = () => {
    const { undatedPosts, changeDate, clearDateOverride } = useCalendar();
    return (
      <div>
        <div data-testid="undated-ids">
          {JSON.stringify(undatedPosts.map((post) => post.id))}
        </div>
        <button
          type="button"
          data-testid="drop-monday"
          onClick={() => changeDate('undated-1', monday)}
        />
        <button
          type="button"
          data-testid="drop-tuesday"
          onClick={() => changeDate('undated-1', tuesday)}
        />
        <button
          type="button"
          data-testid="clear-monday"
          onClick={() => clearDateOverride('undated-1', monday.toISOString())}
        />
        <button
          type="button"
          data-testid="clear-tuesday"
          onClick={() => clearDateOverride('undated-1', tuesday.toISOString())}
        />
      </div>
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') {
        return response(true, {
          p: [
            {
              i: 'undated-1',
              c: 'Undated draft',
              s: 'DRAFT',
              g: 'group-undated',
              tg: [],
            },
          ],
        });
      }
      if (path.startsWith('/posts?')) {
        return response(true, { p: [], comments: [] });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path === '/campaigns' || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });
  });

  const renderProbe = () =>
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <DateOverrideProbe />
        </CalendarWeekProvider>
      </SWRConfig>
    );

  it('only clears the override that matches the expected date', async () => {
    renderProbe();

    expect(await screen.findByText('["undated-1"]')).toBeTruthy();

    fireEvent.click(screen.getByTestId('drop-monday'));
    expect(screen.getByTestId('undated-ids').textContent).toBe('[]');

    // A newer drop of the same post replaces the optimistic date.
    fireEvent.click(screen.getByTestId('drop-tuesday'));

    // An older drag finishing now must not clear the newer override.
    fireEvent.click(screen.getByTestId('clear-monday'));
    expect(screen.getByTestId('undated-ids').textContent).toBe('[]');

    // Clearing with the matching date drops the override and restores the tray.
    fireEvent.click(screen.getByTestId('clear-tuesday'));
    expect(screen.getByTestId('undated-ids').textContent).toBe('["undated-1"]');
  });
});

describe('CalendarWeekProvider campaign cache', () => {
  const CampaignProbe = () => {
    const { campaigns } = useCalendar();
    return (
      <div data-testid="campaign-options">
        {campaigns.map((campaign) => campaign.id).join(',')}
      </div>
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') return response(true, []);
      if (path.startsWith('/posts?')) {
        return response(true, { p: [], comments: [] });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path === '/campaigns' || path.startsWith('/campaigns?')) {
        return response(true, []);
      }
      if (path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });
  });

  it('treats a cached non-array /campaigns envelope as an empty campaign list', async () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fallback: {
            '/campaigns': {
              statusCode: 402,
              error: 'Payment Required',
              message: 'You have reached your monthly posts limit',
            },
          },
          revalidateOnMount: false,
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <CampaignProbe />
        </CalendarWeekProvider>
      </SWRConfig>
    );

    expect(await screen.findByTestId('campaign-options')).toBeTruthy();
    expect(screen.getByTestId('campaign-options').textContent).toBe('');
  });
});

describe('CalendarWeekProvider approval filter', () => {
  const ApprovalFilterProbe = () => {
    const { posts, setApprovalFilter } = useCalendar();
    return (
      <div>
        <button
          type="button"
          data-testid="filter-pending"
          onClick={() => setApprovalFilter(['pending'])}
        />
        <div data-testid="filtered-post-ids">
          {JSON.stringify(posts.map((post) => post.id))}
        </div>
      </div>
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/posts/drafts/undated') return response(true, []);
      if (path.startsWith('/posts?')) {
        return response(true, {
          p: [
            {
              i: 'campaign-draft',
              c: 'Campaign draft',
              d: '2031-01-01T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-campaign',
              ci: 'campaign-1',
              as: 'pending',
              n: null,
              tg: [],
            },
            {
              i: 'detached-draft',
              c: 'Detached draft',
              d: '2031-01-02T09:00:00.000Z',
              s: 'DRAFT',
              g: 'group-detached',
              ci: null,
              as: 'pending',
              n: null,
              tg: [],
            },
          ],
          comments: [],
        });
      }
      if (path === '/posts/tags') return response(true, { tags: [] });
      if (path === '/campaigns' || path === '/sets') return response(true, []);
      if (path === '/signatures/default') return response(true, null);
      throw new Error(`Unexpected request: ${path}`);
    });
  });

  it('excludes detached drafts with a stale pending approval from the pending filter', async () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          <ApprovalFilterProbe />
        </CalendarWeekProvider>
      </SWRConfig>
    );

    expect(
      await screen.findByText('["campaign-draft","detached-draft"]')
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId('filter-pending'));
    expect(screen.getByTestId('filtered-post-ids').textContent).toBe(
      '["campaign-draft"]'
    );
  });
});
