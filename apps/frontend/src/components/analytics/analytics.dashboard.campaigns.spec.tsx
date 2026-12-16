import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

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

let mockStatus = 402;
const parseEnvelope = vi.fn(async () => ({
  ...paymentRequiredEnvelope,
  statusCode: mockStatus,
}));

const mockFetch = vi.fn(async () => ({
  ok: false,
  status: mockStatus,
  json: parseEnvelope,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('from=2024-01-01&to=2024-01-07'),
  useRouter: () => ({ replace: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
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
          sparkline: [],
        },
      ],
      series: {},
      byChannel: [],
      breakdown: { byPlatform: [] },
    },
    isLoading: false,
    error: undefined,
  }),
}));

vi.mock('./hooks/usePosts', () => ({
  usePosts: () => ({ data: undefined, isLoading: false, error: undefined }),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration.list',
  () => ({ useIntegrationList: () => ({ data: [] }) })
);

vi.mock('./views/overview.tab', () => ({
  OverviewTab: () => <div data-testid="overview-tab" />,
}));
vi.mock('./views/channels.tab', () => ({ ChannelsTab: () => null }));
vi.mock('./views/posts.tab', () => ({ PostsTab: () => null }));
vi.mock('./views/insights.tab', () => ({ InsightsTab: () => null }));
vi.mock('./views/watchlist.tab', () => ({ WatchlistTab: () => null }));
vi.mock('./views/shortlinks.tab', () => ({ ShortlinksTab: () => null }));
vi.mock('./views/usage.tab', () => ({ UsageTab: () => null }));
vi.mock('./post-analytics.drawer', () => ({ PostAnalyticsDrawer: () => null }));

// The filter drawer embeds the Mantine range picker; stub it (no provider here).
vi.mock('@mantine/dates', () => ({ DatePicker: () => <div /> }));

import { AnalyticsDashboard } from './analytics.dashboard';

describe('AnalyticsDashboard campaign list 402 (KAN-1708)', () => {
  beforeEach(() => {
    mockStatus = 402;
    mockFetch.mockClear();
    parseEnvelope.mockClear();
  });

  it.each([402, 500])(
    'renders instead of crashing when /campaigns returns a readable %i envelope',
    async (status) => {
      mockStatus = status;
      render(
        <SWRConfig
          value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}
        >
          <AnalyticsDashboard />
        </SWRConfig>
      );

      await waitFor(() =>
        expect(mockFetch).toHaveBeenCalledWith('/campaigns?limit=100&cursor=0')
      );
      await waitFor(() => expect(screen.getByTestId('overview-tab')).toBeTruthy());
      expect(parseEnvelope).not.toHaveBeenCalled();
      expect(screen.queryByText('Something went wrong')).toBeNull();
    }
  );

  it('renders when the shared /campaigns cache holds a non-array error envelope', () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fallback: { '/campaigns': paymentRequiredEnvelope },
          revalidateOnMount: false,
        }}
      >
        <AnalyticsDashboard />
      </SWRConfig>
    );

    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(screen.getByTestId('overview-tab')).toBeTruthy();
  });
});
