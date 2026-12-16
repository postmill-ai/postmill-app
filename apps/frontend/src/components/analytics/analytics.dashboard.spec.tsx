import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AnalyticsDashboard } from './analytics.dashboard';
import { useOverview } from './hooks/useOverview';
import { usePosts } from './hooks/usePosts';
import type { OverviewResponse, PostsResponse } from './utils';

const mockReplace = vi.fn();
const mockFetch = vi.fn();
const mockUseSWR = vi.fn();
let mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07');

vi.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  useRouter: () => ({ replace: mockReplace }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('swr', () => ({
  default: (...args: any[]) => mockUseSWR(...args),
}));

vi.mock('./hooks/useOverview');
vi.mock('./hooks/usePosts');
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({
    data: [
      { id: 'i1', name: 'Twitter', identifier: '@twitter', picture: '/tw.png' },
      { id: 'i2', name: 'Instagram', identifier: '@insta', picture: '/ig.png' },
    ],
  }),
}));

vi.mock('./views/overview.tab', () => ({
  OverviewTab: ({ loading, error, onSelectDate }: any) => (
    <div data-testid="overview-tab" data-loading={loading} data-error={!!error}>
      {loading ? 'Loading overview...' : error ? 'Overview error' : 'Overview Content'}
      <button onClick={() => onSelectDate?.('2024-01-05')}>select-date</button>
      <button onClick={() => onSelectDate?.('')}>clear-date</button>
    </div>
  ),
}));

vi.mock('./views/channels.tab', () => ({
  ChannelsTab: ({ loading, error }: any) => (
    <div data-testid="channels-tab" data-loading={loading} data-error={!!error}>
      {loading ? 'Loading channels...' : error ? 'Channels error' : 'Channels Content'}
    </div>
  ),
}));

vi.mock('./views/posts.tab', () => ({
  PostsTab: ({ loading, error, overviewHasActivity }: any) => (
    <div
      data-testid="posts-tab"
      data-loading={loading}
      data-error={!!error}
      data-overview-activity={overviewHasActivity}
    >
      {loading ? 'Loading posts...' : error ? 'Posts error' : 'Posts Content'}
    </div>
  ),
}));

vi.mock('./views/shortlinks.tab', () => ({
  ShortlinksTab: ({ filtered }: any) => (
    <div data-testid="shortlinks-tab" data-filtered={String(filtered)} />
  ),
}));

vi.mock('./views/insights.tab', () => ({
  InsightsTab: ({ section, onSectionChange }: any) => (
    <div data-testid="insights-tab" data-section={section || ''}>
      Insights Content
      <button onClick={() => onSectionChange('health')}>select-insights-health</button>
    </div>
  ),
}));

// The filter drawer embeds the Mantine range picker (DatePicker type="range");
// stub it (no provider in tests).
vi.mock('@mantine/dates', () => ({
  DatePicker: () => <div data-testid="range-calendar" />,
}));

// 6.1 — the focusPost deep-link drawer. Stub it so the spec tests wiring, not
// the SWR-driven post detail internals.
vi.mock('./post-analytics.drawer', () => ({
  PostAnalyticsDrawer: ({ postId, open, onClose }: any) =>
    open ? (
      <div data-testid="post-drawer" data-post-id={postId}>
        <button onClick={onClose}>close-drawer</button>
      </div>
    ) : null,
}));

const mockUseOverview = vi.mocked(useOverview);
const mockUsePosts = vi.mocked(usePosts);

// Non-empty by default — the dashboard now hides the overview/channels tab
// content behind its own empty block when the org has no data at all (F9).
const overviewData: OverviewResponse = {
  range: { from: '2024-01-01', to: '2024-01-07' },
  kpis: [
    {
      metric: 'impressions',
      label: 'Impressions',
      format: 'number',
      total: 100,
      previousTotal: 80,
      percentageChange: 25,
      sparkline: [],
    },
  ],
  series: {},
  byChannel: [],
  breakdown: { byPlatform: [] },
};

const emptyOverviewData: OverviewResponse = {
  range: { from: '2024-01-01', to: '2024-01-07' },
  kpis: [],
  series: {},
  byChannel: [],
  breakdown: { byPlatform: [] },
};

const postsData: PostsResponse = {
  posts: [],
  total: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key: string) =>
      key === 'timezone' ? 'America/Los_Angeles' : null
    ),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07');
  mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
  mockUseSWR.mockReturnValue({ data: undefined, error: undefined });

  mockUseOverview.mockReturnValue({
    data: overviewData,
    isLoading: false,
    error: undefined,
    isValidating: false,
    mutate: vi.fn(),
  } as any);

  mockUsePosts.mockReturnValue({
    data: postsData,
    isLoading: false,
    error: undefined,
    isValidating: false,
    mutate: vi.fn(),
  } as any);
});

describe('AnalyticsDashboard', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests an inclusive 30-day default window ending today', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2024, 0, 31, 12));
    mockSearchParams = new URLSearchParams();

    render(<AnalyticsDashboard />);

    expect(mockUseOverview).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2024-01-02', to: '2024-01-31' })
    );
  });

  it('leaves an explicit date range unchanged', () => {
    render(<AnalyticsDashboard />);

    expect(mockUseOverview).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2024-01-01', to: '2024-01-07' })
    );
  });

  it('renders the timeframe filter controls', () => {
    render(<AnalyticsDashboard />);

    expect(screen.getByText('Timeframe')).toBeTruthy();
    expect(screen.getByText('Day')).toBeTruthy();
    expect(screen.getByText('Week')).toBeTruthy();
    expect(screen.getByText('Month')).toBeTruthy();
    expect(screen.getByText('Compare to previous period')).toBeTruthy();
  });

  it('renders the filter button', () => {
    render(<AnalyticsDashboard />);

    expect(screen.getByRole('button', { name: /^Filter/ })).toBeTruthy();
  });

  it('keeps every analytics tab reachable, three inline and the rest in the ⋮', () => {
    render(<AnalyticsDashboard />);

    // Tabs carry role="tab" (a11y: they live in a role="tablist").
    expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Channels' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Posts' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Insights' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Links' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Watchlist' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Usage' })).toBeTruthy();

    // jsdom applies no CSS, so the `mobile:hidden` copies are still queryable —
    // assert the split through the slot marker instead. Watchlist and Usage used
    // to be clipped off-screen here with no scrollbar and no menu.
    const inline = [...document.querySelectorAll('[data-overflow-slot="inline"]')];
    expect(inline.map((e) => e.textContent)).toEqual(['Overview', 'Channels', 'Posts']);
    expect(screen.getByRole('button', { name: 'More analytics tabs' })).toBeTruthy();

    // Best time / Recommendations are now Insights sections, not top-level tabs.
    expect(screen.queryByRole('tab', { name: 'Best time' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Recommendations' })).toBeNull();
  });

  it('shows InsightsTab when tab=insights', () => {
    mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07&tab=insights');
    render(<AnalyticsDashboard />);
    expect(screen.getByTestId('insights-tab')).toBeTruthy();
  });

  it('maps legacy ?tab=best-time to the selected Insights section', () => {
    mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07&tab=best-time');
    render(<AnalyticsDashboard />);
    const insights = screen.getByTestId('insights-tab');
    expect(insights).toBeTruthy();
    expect(insights.getAttribute('data-section')).toBe('best-time');
  });

  it('maps legacy ?tab=recommendations to the Insights tab with a section anchor', () => {
    mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07&tab=recommendations');
    render(<AnalyticsDashboard />);
    const insights = screen.getByTestId('insights-tab');
    expect(insights.getAttribute('data-section')).toBe('recommendations');
  });

  it('restores an explicit Insights section from the URL', () => {
    mockSearchParams = new URLSearchParams('tab=insights&section=health');
    render(<AnalyticsDashboard />);
    expect(screen.getByTestId('insights-tab').getAttribute('data-section')).toBe('health');
  });

  it('maps a section-less anomaly notification deep link to Alerts', () => {
    mockSearchParams = new URLSearchParams(
      'tab=insights&integrations=int-1&metric=impressions'
    );
    render(<AnalyticsDashboard />);
    expect(screen.getByTestId('insights-tab').getAttribute('data-section')).toBe('alerts');
  });

  it('writes Insights section selection while preserving existing query params', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&tab=insights&integrations=int-1'
    );
    render(<AnalyticsDashboard />);
    fireEvent.click(screen.getByRole('button', { name: 'select-insights-health' }));

    const target = new URL(mockReplace.mock.calls[0][0], 'http://localhost');
    expect(target.pathname).toBe('/analytics');
    expect(target.searchParams.get('tab')).toBe('insights');
    expect(target.searchParams.get('section')).toBe('health');
    expect(target.searchParams.get('integrations')).toBe('int-1');
    expect(target.searchParams.get('from')).toBe('2024-01-01');
    expect(target.searchParams.get('to')).toBe('2024-01-07');
  });

  it('shows OverviewTab by default', () => {
    render(<AnalyticsDashboard />);

    expect(screen.getByTestId('overview-tab')).toBeTruthy();
    expect(screen.queryByTestId('channels-tab')).toBeNull();
    expect(screen.queryByTestId('posts-tab')).toBeNull();
  });

  it('shows ChannelsTab when tab=channels', () => {
    mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07&tab=channels');

    render(<AnalyticsDashboard />);

    expect(screen.getByTestId('channels-tab')).toBeTruthy();
    expect(screen.queryByTestId('overview-tab')).toBeNull();
    expect(screen.queryByTestId('posts-tab')).toBeNull();
  });

  it('shows PostsTab when tab=posts', () => {
    mockSearchParams = new URLSearchParams('from=2024-01-01&to=2024-01-07&tab=posts');

    render(<AnalyticsDashboard />);

    expect(screen.getByTestId('posts-tab')).toBeTruthy();
    expect(
      screen.getByTestId('posts-tab').getAttribute('data-overview-activity')
    ).toBe('true');
    expect(mockUsePosts.mock.calls.at(-1)?.[0]).toMatchObject({
      tz: 'America/Los_Angeles',
    });
    expect(screen.queryByTestId('overview-tab')).toBeNull();
    expect(screen.queryByTestId('channels-tab')).toBeNull();
  });

  it('does not mark Shortlinks as filtered by unsupported channel and campaign scopes', () => {
    mockSearchParams = new URLSearchParams(
      'tab=shortlinks&integrations=i1&campaigns=c1'
    );

    render(<AnalyticsDashboard />);

    expect(screen.getByTestId('shortlinks-tab').getAttribute('data-filtered')).toBe('false');
  });

  it('keeps the Shortlinks filtered empty state for a custom date range', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&tab=shortlinks'
    );

    render(<AnalyticsDashboard />);

    expect(screen.getByTestId('shortlinks-tab').getAttribute('data-filtered')).toBe('true');
  });

  it('clamps an out-of-range posts page to the last page', async () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&tab=posts&page=3'
    );
    mockUsePosts.mockReturnValue({
      data: { posts: [], total: 26 },
      isLoading: false,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    const target = new URL(mockReplace.mock.calls.at(-1)?.[0] as string, 'http://localhost');
    expect(target.searchParams.get('tab')).toBe('posts');
    expect(target.searchParams.get('page')).toBe('2');
  });

  it('drops an out-of-range page when the only page is the first page', async () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&tab=posts&page=4'
    );
    mockUsePosts.mockReturnValue({
      data: { posts: [], total: 10 },
      isLoading: false,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    const target = new URL(mockReplace.mock.calls.at(-1)?.[0] as string, 'http://localhost');
    expect(target.searchParams.has('page')).toBe(false);
  });

  it('leaves a valid posts page in the URL untouched', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&tab=posts&page=2'
    );
    mockUsePosts.mockReturnValue({
      data: { posts: [], total: 26 },
      isLoading: false,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('passes loading state to the active tab', () => {
    mockUseOverview.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    const tab = screen.getByTestId('overview-tab');
    expect(tab.getAttribute('data-loading')).toBe('true');
    expect(tab.textContent).toContain('Loading overview...');
  });

  it('threads selected campaigns into the overview fetch (1.6)', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&campaigns=c1,c2'
    );

    render(<AnalyticsDashboard />);

    const call = mockUseOverview.mock.calls[mockUseOverview.mock.calls.length - 1][0] as any;
    expect(call.campaigns).toEqual(['c1', 'c2']);
  });

  it('passes the explicit channel filter through unchanged when campaigns are also selected (F4a)', () => {
    // Previously a client-side campaign∩channel intersection could collapse to
    // [] (sent as "no restriction" to the backend); the explicit selection must
    // ride into the fetch untouched — the server intersects campaign posts itself.
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&integrations=i1&campaigns=c1'
    );

    render(<AnalyticsDashboard />);

    const call = mockUseOverview.mock.calls[mockUseOverview.mock.calls.length - 1][0] as any;
    expect(call.integrations).toEqual(['i1']);
    expect(call.campaigns).toEqual(['c1']);
  });

  it('defaults the metric to the first KPI when a chart point is clicked without one (F8)', () => {
    render(<AnalyticsDashboard />);
    fireEvent.click(screen.getByText('select-date'));
    expect(mockReplace).toHaveBeenCalled();
    const url = mockReplace.mock.calls[mockReplace.mock.calls.length - 1][0] as string;
    expect(url).toContain('focusDate=2024-01-05');
    expect(url).toContain('metric=impressions');
  });

  it('keeps an existing drill metric when a chart point is clicked (F8)', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&metric=likes'
    );
    render(<AnalyticsDashboard />);
    fireEvent.click(screen.getByText('select-date'));
    const url = mockReplace.mock.calls[mockReplace.mock.calls.length - 1][0] as string;
    expect(url).toContain('metric=likes');
  });

  it('clears both focusDate and metric when the day drawer closes (F8)', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&focusDate=2024-01-05&metric=impressions'
    );
    render(<AnalyticsDashboard />);
    fireEvent.click(screen.getByText('clear-date'));
    const url = mockReplace.mock.calls[mockReplace.mock.calls.length - 1][0] as string;
    expect(url).not.toContain('focusDate');
    expect(url).not.toContain('metric');
  });

  it('clears every active filter with one atomic Clear all update', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&compare=false&integrations=i1&campaigns=c1&page=3'
    );
    render(<AnalyticsDashboard />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));

    expect(mockReplace).toHaveBeenCalledTimes(1);
    const url = new URL(mockReplace.mock.calls[0][0], 'http://localhost');
    for (const key of ['from', 'to', 'compare', 'integrations', 'campaigns', 'page']) {
      expect(url.searchParams.has(key)).toBe(false);
    }
  });

  it('shows only the dashboard-level filtered empty block and clears the scope (F9)', () => {
    mockUseOverview.mockReturnValue({
      data: emptyOverviewData,
      isLoading: false,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    expect(screen.getByText('Nothing matches these filters')).toBeTruthy();
    // The tab content is suppressed — no second empty state beneath the block.
    expect(screen.queryByTestId('overview-tab')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    const url = mockReplace.mock.calls[mockReplace.mock.calls.length - 1][0] as string;
    expect(url).not.toContain('from=');
    expect(url).not.toContain('to=');
    expect(url).not.toContain('integrations=');
    expect(url).not.toContain('campaigns=');
    expect(url).not.toContain('page=');
  });

  it('shows the campaign-scope note when the overview reports campaign-posts scope (1.6)', () => {
    mockUseOverview.mockReturnValue({
      data: { ...overviewData, scope: 'campaign-posts' },
      isLoading: false,
      error: undefined,
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);
    expect(screen.getByText(/Post metrics only/i)).toBeTruthy();
  });

  it('hides the campaign-scope note when the overview is unscoped', () => {
    render(<AnalyticsDashboard />);
    expect(screen.queryByText(/Post metrics only/i)).toBeNull();
  });

  it('renders the post drawer when ?focusPost is present (6.1)', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&focusPost=p1'
    );
    render(<AnalyticsDashboard />);
    const drawer = screen.getByTestId('post-drawer');
    expect(drawer).toBeTruthy();
    expect(drawer.getAttribute('data-post-id')).toBe('p1');
  });

  it('does not render the post drawer without ?focusPost (6.1)', () => {
    render(<AnalyticsDashboard />);
    expect(screen.queryByTestId('post-drawer')).toBeNull();
  });

  it('clears focusPost and metric from the URL when the drawer closes (6.1)', () => {
    mockSearchParams = new URLSearchParams(
      'from=2024-01-01&to=2024-01-07&focusPost=p1&metric=likes'
    );
    render(<AnalyticsDashboard />);
    fireEvent.click(screen.getByText('close-drawer'));
    expect(mockReplace).toHaveBeenCalled();
    const url = mockReplace.mock.calls[mockReplace.mock.calls.length - 1][0] as string;
    expect(url).not.toContain('focusPost');
    expect(url).not.toContain('metric');
  });

  it('rejects a non-OK campaign response instead of resolving its error object', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ message: 'Internal server error' }),
    });
    render(<AnalyticsDashboard />);

    const load = mockUseSWR.mock.calls[0][1];
    await expect(load('/campaigns')).rejects.toMatchObject({
      messageKey: 'campaigns_fetch_failed',
      message: 'Failed to load campaigns',
    });
  });

  it('does not map a malformed non-array campaign payload', () => {
    mockUseSWR.mockReturnValue({
      data: { message: 'Internal server error' },
      error: undefined,
    });

    render(<AnalyticsDashboard />);
    expect(screen.getByTestId('overview-tab')).toBeTruthy();
  });

  it('resets Posts pagination when the date range changes', () => {
    mockSearchParams = new URLSearchParams('tab=posts&page=3&sort=publishedAt&dir=asc');
    render(<AnalyticsDashboard />);

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Day' }));
    const target = new URL(mockReplace.mock.calls.at(-1)?.[0], 'http://localhost');
    expect(target.searchParams.get('page')).toBe('1');
    expect(target.searchParams.get('sort')).toBe('publishedAt');
    expect(target.searchParams.get('dir')).toBe('asc');
  });

  it('resets Posts pagination when a channel filter changes', () => {
    mockSearchParams = new URLSearchParams('tab=posts&integrations=i1&page=3');
    render(<AnalyticsDashboard />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    const target = new URL(mockReplace.mock.calls.at(-1)?.[0], 'http://localhost');
    expect(target.searchParams.get('page')).toBe('1');
    expect(target.searchParams.has('integrations')).toBe(false);
  });

  it('resets Posts pagination when a campaign filter changes', () => {
    mockSearchParams = new URLSearchParams('tab=posts&campaigns=c1&page=3');
    render(<AnalyticsDashboard />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    const target = new URL(mockReplace.mock.calls.at(-1)?.[0], 'http://localhost');
    expect(target.searchParams.get('page')).toBe('1');
    expect(target.searchParams.has('campaigns')).toBe(false);
  });

  it('passes error state to the active tab', () => {
    mockUseOverview.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('API error'),
      isValidating: false,
      mutate: vi.fn(),
    } as any);

    render(<AnalyticsDashboard />);

    const tab = screen.getByTestId('overview-tab');
    expect(tab.getAttribute('data-error')).toBe('true');
    expect(tab.textContent).toContain('Overview error');
  });

  describe('when the configured timezone differs from the browser', () => {
    const originalTz = process.env.TZ;

    beforeEach(() => {
      process.env.TZ = 'America/Los_Angeles';
      vi.useFakeTimers({ toFake: ['Date'] });
      // 16:00 in Los Angeles is already the next calendar day in Auckland.
      vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
      vi.stubGlobal('localStorage', {
        getItem: vi.fn((key: string) =>
          key === 'timezone' ? 'Pacific/Auckland' : null
        ),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      });
      mockSearchParams = new URLSearchParams('');
    });

    afterEach(() => {
      vi.useRealTimers();
      process.env.TZ = originalTz;
    });

    it('ends the default analytics range on the configured-zone today', () => {
      render(<AnalyticsDashboard />);

      expect(mockUseOverview).toHaveBeenCalledWith(
        expect.objectContaining({ from: '2026-11-12', to: '2026-12-11' })
      );
    });
  });
});
