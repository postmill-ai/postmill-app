import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// KAN-1708 — an org at its monthly post cap gets a JSON 402 envelope from
// GET /campaigns. A loader without an `res.ok` check published that object as
// the campaign list, so `.map` threw during render and the error boundary took
// over the whole dashboard. Campaigns are an auxiliary filter source here: a
// readable error envelope must leave the list empty and the page renderable.
const paymentRequiredEnvelope = {
  statusCode: 402,
  error: 'Payment Required',
  message: 'You have reached your monthly posts limit',
};

// Simulate the shared `/campaigns` SWR cache holding the envelope as data.
vi.mock('swr', () => ({
  default: (key: string) =>
    key === '/campaigns'
      ? { data: paymentRequiredEnvelope, isLoading: false, error: undefined as undefined, mutate: vi.fn() }
      : { data: undefined, isLoading: false, error: undefined, mutate: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('from=2024-01-01&to=2024-01-07'),
  useRouter: () => ({ replace: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('./hooks/useOverview', () => ({
  useOverview: () => ({
    data: {
      range: { from: '2024-01-01', to: '2024-01-07' },
      kpis: [
        {
          metric: 'impressions',
          label: 'Impressions',
          format: 'number',
          total: 100,
          previousTotal: 80,
          percentageChange: 25,
          sparkline: [] as never[],
        },
      ],
      series: {},
      byChannel: [] as never[],
      breakdown: { byPlatform: [] as never[] },
    },
    isLoading: false,
    error: undefined as undefined,
  }),
}));

vi.mock('./hooks/usePosts', () => ({
  usePosts: () => ({ data: undefined as undefined, isLoading: false, error: undefined as undefined }),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration.list',
  () => ({ useIntegrationList: () => ({ data: [] as never[] }) })
);

vi.mock('./views/overview.tab', () => ({
  OverviewTab: () => <div data-testid="overview-tab" />,
}));
vi.mock('./views/channels.tab', () => ({ ChannelsTab: (): null => null }));
vi.mock('./views/posts.tab', () => ({ PostsTab: (): null => null }));
vi.mock('./views/insights.tab', () => ({ InsightsTab: (): null => null }));
vi.mock('./views/watchlist.tab', () => ({ WatchlistTab: (): null => null }));
vi.mock('./views/shortlinks.tab', () => ({ ShortlinksTab: (): null => null }));
vi.mock('./views/usage.tab', () => ({ UsageTab: (): null => null }));
vi.mock('./post-analytics.drawer', () => ({ PostAnalyticsDrawer: (): null => null }));

// The filter drawer embeds the Mantine range picker; stub it (no provider here).
vi.mock('@mantine/dates', () => ({ DatePicker: () => <div /> }));

import { AnalyticsDashboard } from './analytics.dashboard';

describe('AnalyticsDashboard campaign list 402 (KAN-1708)', () => {
  it('renders instead of crashing when /campaigns returns a readable 402 envelope', () => {
    render(<AnalyticsDashboard />);

    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(screen.getByTestId('overview-tab')).toBeTruthy();
  });
});
