import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChannelDetailPanel } from './channel.detail.panel';
import { ChannelDetailResponse, ChannelMetricResponse } from '../utils';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, params?: Record<string, any>) => {
      const escapeValue = params?.interpolation?.escapeValue !== false;
      return d.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
        params && k in params
          ? escapeValue
            ? String(params[k]).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
            : String(params[k])
          : `{{${k}}}`
      );
    },
}));

vi.mock('../charts/area.chart', () => ({
  AreaChart: ({ dataTable = true }: { dataTable?: boolean }) => (
    <div data-testid="area-chart">
      {dataTable && <button type="button">View data table</button>}
    </div>
  ),
}));

vi.mock('../kit/channel-avatar', () => ({
  ChannelAvatar: ({ name }: { name: string }) => (
    <div data-testid="channel-avatar">{name}</div>
  ),
}));

vi.mock('../kit/refresh-button', () => ({
  RefreshButton: ({ integrationId }: { integrationId: string }) => (
    <div data-testid="refresh-button">{integrationId}</div>
  ),
}));

const mockUseChannelMetric = vi.fn();
vi.mock('../hooks/useChannelMetric', () => ({
  useChannelMetric: (...a: any[]) => mockUseChannelMetric(...a),
}));

const channel = {
  integrationId: 'i1',
  name: 'Twitter',
  identifier: '@tw',
  picture: '/p.png',
};

const data: ChannelDetailResponse = {
  kpis: [
    {
      metric: 'impressions',
      label: 'Impressions',
      format: 'number',
      total: 12345,
      previousTotal: 10000,
      percentageChange: 23.4,
      sparkline: [],
    },
    {
      metric: 'engagement',
      label: 'Engagement',
      format: 'percent',
      total: 4.5,
      previousTotal: 4,
      percentageChange: 0,
      sparkline: [],
    },
  ],
  series: {
    impressions: [
      { date: '2026-01-01', value: 100 },
      { date: '2026-01-02', value: 200 },
    ],
  },
  topPosts: [
    {
      postId: 'p1',
      content: 'Channel top post',
      integration: { id: 'i1', name: 'Twitter', identifier: '@tw', picture: '/p.png' },
      publishedAt: '2026-01-01',
      metrics: { impressions: 500 },
    },
  ],
};

const metricData: ChannelMetricResponse = {
  series: [
    { date: '2026-01-01', value: 10 },
    { date: '2026-01-02', value: 20 },
  ],
  topPosts: [
    {
      postId: 'mp1',
      content: 'Metric top post',
      publishedAt: '2026-01-01',
      value: 321,
    },
  ],
  byDay: [
    { date: '2026-01-01', value: 10 },
    { date: '2026-01-02', value: 20 },
  ],
};

const baseProps = {
  channel,
  open: true,
  onClose: vi.fn(),
  from: '2026-01-01',
  to: '2026-01-31',
  compare: true,
};

function stubMetric(over: any = {}) {
  mockUseChannelMetric.mockReturnValue({
    data: undefined,
    isLoading: false,
    ...over,
  });
}

describe('ChannelDetailPanel', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
    stubMetric();
  });

  it('renders nothing when closed', () => {
    const { container } = render(
      <ChannelDetailPanel {...baseProps} open={false} data={data} />
    );
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders the loading skeleton when data is missing', () => {
    render(<ChannelDetailPanel {...baseProps} data={undefined} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('.animate-pulse')).toBeTruthy();
    // Header still shows the channel identity + refresh button.
    expect(screen.getAllByText('Twitter').length).toBeGreaterThan(0);
    expect(screen.getByTestId('refresh-button')).toBeTruthy();
  });

  it('renders KPI cards with formatted values and change badge', () => {
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    expect(screen.getByText('Impressions')).toBeTruthy();
    expect(screen.getByText('12,345')).toBeTruthy();
    // number-format positive change with % suffix
    expect(screen.getByText('23.4%')).toBeTruthy();
    // series has >1 point → area chart
    expect(screen.getByTestId('area-chart')).toBeTruthy();
  });

  it('renders the KPI sparkline without a nested data-table toggle', () => {
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    const tile = screen.getByLabelText('View Impressions details');
    expect(tile.querySelector('button')).toBeNull();
  });

  it('hides the change badge when percentageChange is zero', () => {
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    // Engagement kpi has percentageChange 0 → no "0.0%" badge
    expect(screen.queryByText('0.0%')).toBeNull();
    // percent-format value renders with % and one decimal
    expect(screen.getByText('4.5%')).toBeTruthy();
  });

  it('renders the channel-level Top Posts section', () => {
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    expect(screen.getByText('Channel top post')).toBeTruthy();
    expect(screen.getAllByText(/Twitter/).length).toBeGreaterThan(0);
  });

  it('calls onClose when the close button is clicked', () => {
    const onClose = vi.fn();
    render(<ChannelDetailPanel {...baseProps} data={data} onClose={onClose} />);
    // The close button is the header button next to the refresh button.
    const dialog = screen.getByRole('dialog');
    const closeBtn = dialog.querySelector('button') as HTMLElement;
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalled();
  });

  it('resets the inner drill when the header X closes and reopens the drawer', () => {
    const onClose = vi.fn();
    stubMetric({ data: metricData });
    const { rerender } = render(
      <ChannelDetailPanel {...baseProps} data={data} onClose={onClose} />
    );
    fireEvent.click(screen.getByLabelText('View Impressions details'));
    expect(screen.getByText('Back to Twitter')).toBeTruthy();

    const dialog = screen.getByRole('dialog');
    fireEvent.click(dialog.querySelector('button') as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<ChannelDetailPanel {...baseProps} data={data} onClose={onClose} open={false} />);
    rerender(<ChannelDetailPanel {...baseProps} data={data} onClose={onClose} open />);

    expect(screen.queryByText('Back to Twitter')).toBeNull();
    expect(screen.getByText('12,345')).toBeTruthy();
  });

  it('drills into a metric on KPI click and renders the metric detail', () => {
    stubMetric({ data: metricData });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));

    // Drill view: back button, metric total, time series, top posts, by day
    expect(screen.getByText('Back to Twitter')).toBeTruthy();
    expect(screen.getByText('12,345')).toBeTruthy();
    expect(screen.getByText('23.4%')).toBeTruthy();
    expect(screen.getByText('Time Series')).toBeTruthy();
    expect(screen.getByText('Metric top post')).toBeTruthy();
    expect(screen.getByText(/321/)).toBeTruthy();
    expect(screen.getByText('By Day')).toBeTruthy();
    // By Day rows use the app date style, never raw ISO dates.
    expect(screen.getByText('Jan 1, 2026')).toBeTruthy();
    expect(screen.getByText('Jan 2, 2026')).toBeTruthy();
    expect(screen.queryByText('2026-01-01')).toBeNull();
    expect(screen.queryByText('2026-01-02')).toBeNull();
  });

  it('renders KPI metadata when the metric response has no top posts', () => {
    stubMetric({ data: { ...metricData, topPosts: [] } });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));

    expect(screen.getByText('12,345')).toBeTruthy();
    expect(screen.queryByText('NaN')).toBeNull();
    expect(screen.queryByText('Metric top post')).toBeNull();
  });

  it('drills in via keyboard (Enter) on a KPI card', () => {
    stubMetric({ data: metricData });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.keyDown(screen.getByLabelText('View Impressions details'), {
      key: 'Enter',
    });
    expect(screen.getByText('Back to Twitter')).toBeTruthy();
  });

  it('returns to the KPI list when the Back button is clicked', () => {
    stubMetric({ data: metricData });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));
    fireEvent.click(screen.getByText('Back to Twitter'));
    expect(screen.queryByText('Back to Twitter')).toBeNull();
    expect(screen.getByText('12,345')).toBeTruthy();
  });

  it('does not HTML-escape the channel name in the drill back link', () => {
    stubMetric({ data: metricData });
    render(
      <ChannelDetailPanel
        {...baseProps}
        channel={{ ...channel, name: "Rick's Café" }}
        data={data}
      />
    );
    fireEvent.click(screen.getByLabelText('View Impressions details'));
    expect(screen.getByText("Back to Rick's Café")).toBeTruthy();
  });

  it('Escape closes the inner drill first, then the drawer', () => {
    const onClose = vi.fn();
    stubMetric({ data: metricData });
    render(<ChannelDetailPanel {...baseProps} data={data} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));

    // First Escape: clears the drill, does not close.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Back to Twitter')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape: closes the drawer.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the metric loading skeleton while the drill is fetching', () => {
    stubMetric({ data: undefined, isLoading: true });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));
    const dialog = screen.getByRole('dialog');
    // A second animate-pulse block appears for the loading drill.
    expect(dialog.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('shows channel detail failure with retry instead of a permanent skeleton', () => {
    const onRetry = vi.fn();
    render(
      <ChannelDetailPanel
        {...baseProps}
        data={undefined}
        error={new Error('boom')}
        onRetry={onRetry}
      />
    );
    expect(screen.getByText('Failed to fetch channel detail')).toBeTruthy();
    expect(screen.getByRole('dialog').querySelector('.animate-pulse')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed metric drill open and offers retry', () => {
    const retry = vi.fn();
    stubMetric({ error: new Error('boom'), mutate: retry });
    render(<ChannelDetailPanel {...baseProps} data={data} />);
    fireEvent.click(screen.getByLabelText('View Impressions details'));

    expect(screen.getByText('Failed to fetch channel metric')).toBeTruthy();
    expect(screen.queryByText('12,345')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
