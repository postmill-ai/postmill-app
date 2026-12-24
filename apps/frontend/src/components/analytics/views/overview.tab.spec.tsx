import React from 'react';
import dayjs from 'dayjs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { OverviewTab } from './overview.tab';
import { OverviewResponse } from '../utils';

const { mockOpenModal } = vi.hoisted(() => ({ mockOpenModal: vi.fn() }));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => true,
}));

vi.mock('../hooks/useCountUp', () => ({
  useCountUp: (target: number) => target,
}));

const mockUseMetricDrill = vi.fn().mockReturnValue({ data: undefined });
const mockUseDayDrill = vi.fn().mockReturnValue({ data: undefined });
const mockUseHealth = vi.fn();

vi.mock('../hooks/useHealth', () => ({
  useHealth: () => mockUseHealth(),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (value: string) => dayjs(value),
  getTimezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  getTimezoneAbbr: () => 'UTC',
}));

vi.mock('../hooks/useMetricDrill', () => ({
  useMetricDrill: (...args: any[]) => mockUseMetricDrill(...args),
}));

vi.mock('../hooks/useDayDrill', () => ({
  useDayDrill: (...args: any[]) => mockUseDayDrill(...args),
}));

// OverviewTab renders the AnomalyOverviewStrip, which reads useAnomalies — stub
// it empty so the strip stays hidden and no real fetch runs in these tests.
vi.mock('../hooks/useAnomalies', () => ({
  useAnomalies: () => ({
    data: [] as never[],
    isLoading: false,
    error: undefined as undefined,
    dismiss: vi.fn(),
    mutate: vi.fn(),
  }),
}));

const { chartConfigs } = vi.hoisted(() => ({
  chartConfigs: [] as any[],
}));

vi.mock('chart.js/auto', () => ({
  default: class {
    constructor(_element: unknown, config: any) {
      chartConfigs.push(config);
    }
    destroy() {}
  },
}));

const baseProps = {
  from: '2024-01-01',
  to: '2024-01-07',
  integrations: ['i1', 'i2'],
  compare: true,
  onSelectMetric: vi.fn(),
};

const sampleData: OverviewResponse = {
  range: { from: '2024-01-01', to: '2024-01-07' },
  kpis: [
    {
      metric: 'impressions',
      label: 'Impressions',
      format: 'number',
      total: 50000,
      previousTotal: 40000,
      percentageChange: 25,
      sparkline: [
        { date: '2024-01-01', value: 7000 },
        { date: '2024-01-02', value: 8000 },
      ],
    },
    {
      metric: 'engagement',
      label: 'Engagement',
      format: 'number',
      total: 2500,
      previousTotal: 3000,
      percentageChange: -16.7,
      sparkline: [],
    },
  ],
  series: {
    impressions: [
      { date: '2024-01-01', value: 7000 },
      { date: '2024-01-02', value: 8000 },
    ],
  },
  byChannel: [
    {
      integrationId: 'i1',
      name: 'Twitter',
      identifier: 'x',
      providerName: 'X',
      picture: '/tw.png',
      kpis: [
        {
          metric: 'impressions',
          label: 'Impressions',
          format: 'number',
          total: 30000,
          previousTotal: 20000,
          percentageChange: 50,
        },
      ],
    },
  ],
  breakdown: {
    byPlatform: [{ identifier: 'x', providerName: 'X', value: 50 }],
  },
};

const makeGroup = (
  id: string,
  label: string,
  primary: boolean,
  extraUnreported = false
): import('../utils').OverviewMetricGroup => ({
  metric: `group:${id}`,
  label,
  definition: `${label} definition`,
  format: 'count',
  primary,
  sources: id === 'comments' ? ['comments', 'replies'] : [id],
  total: 10,
  previousTotal: 5,
  percentageChange: 100,
  series: [
    { date: '2024-01-01', value: 4, previousValue: 2 },
    { date: '2024-01-02', value: 6, previousValue: 3 },
  ],
  byChannel: [
    {
      integrationId: 'i1',
      name: 'Instagram',
      identifier: 'instagram',
      picture: null,
      value: 10,
      previousValue: 5,
      percentageChange: 100,
      reported: true,
      series: [],
    },
    ...(extraUnreported
      ? [{
          integrationId: 'i2',
          name: 'X',
          identifier: 'x',
          picture: null,
          value: 0,
          previousValue: null,
          percentageChange: null,
          reported: false,
          series: [],
        }]
      : []),
  ],
});

const groupedData: OverviewResponse = {
  ...sampleData,
  groups: [
    makeGroup('followers_gained', 'Followers gained', true),
    makeGroup('views', 'Views', true, true),
    makeGroup('reach', 'Reach', true),
    makeGroup('engagement', 'Engagement', true),
    makeGroup('link_clicks', 'Link clicks', true),
    makeGroup('posts_published', 'Posts published', true),
    makeGroup('comments', 'Comments', false),
  ],
};

describe('OverviewTab', () => {
  beforeEach(() => {
    chartConfigs.length = 0;
    mockUseMetricDrill.mockReturnValue({ data: undefined });
    mockUseDayDrill.mockReturnValue({ data: undefined });
    mockUseHealth.mockReturnValue({
      data: [
        {
          integrationId: 'i1',
          supportsAnalytics: true,
          disabled: false,
          lastSyncedAt: dayjs().subtract(5, 'hour').toISOString(),
        },
        {
          integrationId: 'i2',
          supportsAnalytics: true,
          disabled: false,
          lastSyncedAt: dayjs().subtract(2, 'day').toISOString(),
        },
      ],
      isLoading: false,
    });
  });

  it('renders loading skeletons', () => {
    const { container } = render(
      <OverviewTab {...baseProps} loading={true} />
    );
    const skeletons = container.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('renders error state', () => {
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        error={new Error('API failure')}
      />
    );
    expect(screen.getByText('Failed to load analytics data')).toBeTruthy();
    expect(screen.getByText('API failure')).toBeTruthy();
  });

  it('renders no data state', () => {
    render(<OverviewTab {...baseProps} loading={false} data={undefined} />);
    expect(screen.getByText('No data available yet')).toBeTruthy();
  });

  it('renders empty channels state when no kpis, no channels, and no series', () => {
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{
          range: { from: '2024-01-01', to: '2024-01-07' },
          kpis: [],
          series: undefined as unknown as Record<string, import('../utils').SeriesPoint[]>,
          byChannel: [],
          breakdown: { byPlatform: [] },
        }}
      />
    );
    expect(screen.getByText('No channels connected')).toBeTruthy();
  });

  it('shows the oldest selected-channel update and delayed-reporting note', () => {
    render(<OverviewTab {...baseProps} loading={false} data={sampleData} />);

    expect(screen.getByText('Updated 2 days ago')).toBeTruthy();
    expect(screen.getByText(
      'Numbers are collected once a day. Some platforms report results up to 48 hours late.'
    )).toBeTruthy();
  });

  it('ignores unsupported or unsynced channels when computing the oldest update', () => {
    mockUseHealth.mockReturnValue({
      data: [
        {
          integrationId: 'i1',
          supportsAnalytics: true,
          disabled: false,
          lastSyncedAt: dayjs().subtract(5, 'hour').toISOString(),
        },
        {
          integrationId: 'i2',
          supportsAnalytics: true,
          disabled: false,
          lastSyncedAt: dayjs().subtract(2, 'day').toISOString(),
        },
        {
          integrationId: 'i3',
          supportsAnalytics: false,
          disabled: false,
          lastSyncedAt: null,
        },
      ],
      isLoading: false,
    });

    render(
      <OverviewTab
        {...baseProps}
        integrations={['i1', 'i2', 'i3']}
        loading={false}
        data={sampleData}
      />
    );

    expect(screen.getByText('Updated 2 days ago')).toBeTruthy();
  });

  it('renders KPI cards from data', () => {
    render(<OverviewTab {...baseProps} loading={false} data={sampleData} />);
    expect(screen.getAllByText('Impressions').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Engagement').length).toBeGreaterThan(0);
    // StatTile compacts so values fit narrow tiles; the exact figure is on hover.
    expect(screen.getByText('50.0K')).toBeTruthy();
    expect(screen.getByText('2.5K')).toBeTruthy();
  });

  it('shows a refresh note when fallback or provider failure affects the response', () => {
    const { unmount } = render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          refresh: { fallbackUsed: true, failed: false },
        }}
      />
    );
    expect(screen.getByText('Some channels could not be refreshed')).toBeTruthy();

    unmount();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          refresh: { fallbackUsed: false, failed: true },
        }}
      />
    );
    expect(screen.getByText('Some channels could not be refreshed')).toBeTruthy();
  });

  it('does not show a refresh note for a fully persisted response', () => {
    render(<OverviewTab {...baseProps} loading={false} data={sampleData} />);
    expect(screen.queryByText('Some channels could not be refreshed')).toBeNull();
  });

  it('explains that Overview includes activity outside Postmill', () => {
    render(<OverviewTab {...baseProps} loading={false} data={sampleData} />);
    expect(
      screen.getByText(
        'Totals cover all activity on connected channels, including posts made outside Postmill.'
      )
    ).toBeTruthy();
  });

  it('omits the channel-activity note for campaign-scoped post metrics', () => {
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{ ...sampleData, scope: 'campaign-posts' }}
      />
    );
    expect(
      screen.queryByText(
        'Totals cover all activity on connected channels, including posts made outside Postmill.'
      )
    ).toBeNull();
  });

  it('renders chart containers', () => {
    const { container } = render(
      <OverviewTab {...baseProps} loading={false} data={sampleData} />
    );
    const canvases = container.querySelectorAll('canvas');
    expect(canvases.length).toBeGreaterThanOrEqual(1);
  });

  it('renders horizontal platform and channel bar chart sections', () => {
    render(<OverviewTab {...baseProps} loading={false} data={sampleData} />);
    expect(screen.getByText('Impressions by platform')).toBeTruthy();
    expect(screen.getByText('Channel comparison')).toBeTruthy();
  });

  it('calls onSelectMetric when KPI card is clicked', () => {
    const onSelectMetric = vi.fn();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        onSelectMetric={onSelectMetric}
      />
    );
    screen.getByRole('button', { name: 'View Impressions details' }).click();
    expect(onSelectMetric).toHaveBeenCalledWith('impressions');
  });

  it('drills into a chart day from the line chart data table', () => {
    const onSelectDate = vi.fn();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        onSelectDate={onSelectDate}
      />
    );
    const table = screen.getByRole('table', { name: 'Line chart data by date' });
    const panel = table.parentElement as HTMLElement;
    const toggle = document.querySelector(
      `button[aria-controls="${panel.id}"]`
    ) as HTMLButtonElement;
    fireEvent.click(toggle);

    const action = within(panel).getByRole('button', {
      name: 'Open details for Jan 1, 2024',
    });
    action.focus();
    fireEvent.click(action);
    expect(onSelectDate).toHaveBeenCalledWith('2024-01-01', 'impressions');
  });

  it('drills into a channel bar from the bar chart data table', () => {
    const onSelectChannel = vi.fn();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        onSelectChannel={onSelectChannel}
      />
    );
    const [platformTable] = screen.getAllByRole('table', {
      name: 'Bar chart data by category',
    });
    const panel = platformTable.parentElement as HTMLElement;
    const toggle = document.querySelector(
      `button[aria-controls="${panel.id}"]`
    ) as HTMLButtonElement;
    fireEvent.click(toggle);

    const action = within(panel).getByRole('button', {
      name: 'Open details for X',
    });
    action.focus();
    fireEvent.click(action);
    expect(onSelectChannel).toHaveBeenCalledWith('i1');
  });

  it('closes metric detail panel via onSelectMetric', () => {
    const onSelectMetric = vi.fn();
    mockUseMetricDrill.mockReturnValue({
      data: {
        metric: 'impressions',
        label: 'Impressions',
        format: 'count',
        total: 50000,
        previousTotal: 40000,
        percentageChange: 25,
        series: [],
        byChannel: [],
        topPosts: [],
        movers: { up: [], down: [] },
      },
    });
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        selectedMetric="impressions"
        onSelectMetric={onSelectMetric}
      />
    );
    // Target the panel's labelled close button directly — clickable StatTiles
    // are now role="button" (a11y), so the old "first button with an svg"
    // heuristic would match a KPI tile instead.
    const closeBtn = screen.getByRole('button', { name: /close/i });
    closeBtn.click();
    expect(onSelectMetric).toHaveBeenCalledWith('');
  });

  it('passes metric drill failures and retry through to the panel', () => {
    const retry = vi.fn();
    mockUseMetricDrill.mockReturnValue({ error: new Error('boom'), mutate: retry });
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        selectedMetric="impressions"
      />
    );

    expect(screen.getByText('Failed to fetch metric drill')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('passes day drill failures and retry through to the panel', () => {
    const retry = vi.fn();
    mockUseDayDrill.mockReturnValue({ error: new Error('boom'), mutate: retry });
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        selectedMetric="impressions"
        selectedDate="2024-01-02"
        onSelectDate={vi.fn()}
      />
    );

    expect(screen.getByText('Failed to fetch day drill')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('suppresses the metric panel while the day drawer is open (F8)', () => {
    // A chart point click sets focusDate + a defaulted metric — only the day
    // drawer may open, not two stacked drawers.
    mockUseMetricDrill.mockReturnValue({
      data: {
        metric: 'impressions',
        label: 'Impressions',
        format: 'count',
        total: 50000,
        previousTotal: 40000,
        percentageChange: 25,
        series: [],
        byChannel: [],
        topPosts: [],
        movers: { up: [], down: [] },
      },
    });
    mockUseDayDrill.mockReturnValue({
      data: {
        date: '2024-01-02',
        metric: 'impressions',
        value: 8000,
        byChannel: [],
        posts: [],
      },
    });
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        selectedMetric="impressions"
        selectedDate="2024-01-02"
        onSelectDate={vi.fn()}
      />
    );
    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    // The one open drawer is the day panel (aria-label = the day's metric).
    expect(dialogs[0].getAttribute('aria-label')).toBe('impressions');
  });

  it('renders six primary groups and expands generalized secondary metrics', () => {
    render(<OverviewTab {...baseProps} loading={false} data={groupedData} />);
    for (const label of [
      'Followers gained',
      'Views',
      'Reach',
      'Engagement',
      'Link clicks',
      'Posts published',
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.queryByRole('button', { name: 'View Comments details' })).toBeNull();
    expect(screen.queryByText('Replies')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More metrics' }));
    expect(screen.getByRole('button', { name: 'View Comments details' })).toBeTruthy();
    expect(screen.getByText('Comments and replies across the selected platforms.')).toBeTruthy();
  });

  it('shows partial platform coverage and switches the selected chart metric', () => {
    render(<OverviewTab {...baseProps} loading={false} data={groupedData} />);
    expect(screen.getByText('Not reported by X')).toBeTruthy();
    expect(screen.getByText('Followers gained over time')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Chart metric' }), {
      target: { value: 'group:reach' },
    });
    expect(screen.getByText('Reach over time')).toBeTruthy();
    expect(screen.getByText('Reach by platform')).toBeTruthy();
  });

  it('drills grouped tiles and chart days with the group metric', () => {
    const onSelectMetric = vi.fn();
    const onSelectDate = vi.fn();
    const { container } = render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={groupedData}
        onSelectMetric={onSelectMetric}
        onSelectDate={onSelectDate}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'View Views details' }));
    expect(onSelectMetric).toHaveBeenCalledWith('group:views');
    expect(container.querySelector('canvas')).toBeTruthy();
  });

  it('uses platform names for different-platform comparison bars', () => {
    const channels = [
      { ...sampleData.byChannel[0], name: 'Postmill AI' },
      {
        ...sampleData.byChannel[0],
        integrationId: 'i2',
        name: 'Postmill AI',
        identifier: 'instagram',
        providerName: 'Instagram',
      },
    ];
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{ ...sampleData, byChannel: channels }}
      />
    );

    const comparisonBar = chartConfigs
      .filter((config) => config.type === 'bar' && config.options?.indexAxis !== 'y')
      .at(-1);
    expect(comparisonBar?.data.labels).toEqual(['X', 'Instagram']);
  });

  it('appends account names to comparison bars sharing a platform', () => {
    const channels = [
      { ...sampleData.byChannel[0], name: 'Postmill AI' },
      {
        ...sampleData.byChannel[0],
        integrationId: 'i2',
        name: 'Postmill Dev',
      },
    ];
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={{ ...sampleData, byChannel: channels }}
      />
    );

    const comparisonBar = chartConfigs
      .filter((config) => config.type === 'bar' && config.options?.indexAxis !== 'y')
      .at(-1);
    expect(comparisonBar?.data.labels).toEqual([
      'X · Postmill AI',
      'X · Postmill Dev',
    ]);
  });

  it('keeps provider identifiers as platform bar keys while displaying platform names', () => {
    const onSelectChannel = vi.fn();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        onSelectChannel={onSelectChannel}
      />
    );

    const platformBar = chartConfigs
      .filter((config) => config.type === 'bar' && config.options?.indexAxis === 'y')
      .at(-1);
    expect(platformBar?.data.labels).toEqual(['X']);
    platformBar?.options.onClick(null, [{ index: 0 }]);
    expect(onSelectChannel).toHaveBeenCalledWith('i1');
  });

  it('opens narration with the active channel and campaign scope', () => {
    mockOpenModal.mockClear();
    render(
      <OverviewTab
        {...baseProps}
        loading={false}
        data={sampleData}
        campaigns={['c1']}
        onSelectMetric={vi.fn()}
      />
    );
    screen.getByText('Explain this period').click();
    expect(mockOpenModal).toHaveBeenCalledTimes(1);
    const children = mockOpenModal.mock.calls[0][0].children;
    expect(children.props).toMatchObject({
      from: '2024-01-01',
      to: '2024-01-07',
      integrations: ['i1', 'i2'],
      campaigns: ['c1'],
    });
  });
});
