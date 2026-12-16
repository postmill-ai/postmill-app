import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import dayjs from 'dayjs';
import { render, screen } from '@testing-library/react';
import { ChannelsTab } from './channels.tab';
import { OverviewResponse } from '../utils';

vi.mock('../hooks/useChannelDetail', () => ({
  useChannelDetail: () => ({ data: undefined as any }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([name]) => name !== 'interpolation')
      .reduce(
        (text, [name, value]) =>
          text.replaceAll(
            `{{${name}}}`,
            escapeValue
              ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
              : String(value)
          ),
        fallback
      );
  },
}));

const mockUseHealth = vi.hoisted(() => vi.fn());
vi.mock('../hooks/useHealth', () => ({
  useHealth: () => mockUseHealth(),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (value: string) => dayjs(value),
  getTimezoneAbbr: () => 'UTC',
}));

const baseProps = {
  loading: false,
  from: '2024-01-01',
  to: '2024-01-07',
  compare: false,
  integrations: ['i1', 'i2'],
  channels: [
    { integrationId: 'i1', name: 'Twitter', identifier: 'x', providerName: 'X', picture: '/tw.png' },
    { integrationId: 'i2', name: 'LinkedIn', identifier: 'linkedin-page', providerName: 'LinkedIn Page', picture: '/li.png' },
  ],
  onSelectChannel: vi.fn(),
};

const sampleData: OverviewResponse = {
  range: { from: '2024-01-01', to: '2024-01-07' },
  kpis: [],
  series: {},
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
    {
      integrationId: 'i2',
      name: 'LinkedIn',
      identifier: 'linkedin-page',
      providerName: 'LinkedIn Page',
      picture: '/li.png',
      kpis: [],
    },
  ],
  breakdown: { byPlatform: [] },
};

describe('ChannelsTab', () => {
  beforeEach(() => {
    mockUseHealth.mockReturnValue({
      data: [
        { integrationId: 'i1', lastSyncedAt: dayjs().subtract(5, 'hour').toISOString() },
        { integrationId: 'i2', lastSyncedAt: null },
      ],
      isLoading: false,
    });
  });

  it('renders loading skeletons', () => {
    const { container } = render(
      <ChannelsTab {...baseProps} loading={true} />
    );
    const skeletons = container.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('renders error state', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        error={new Error('fail')}
      />
    );
    expect(screen.getByText('Failed to load channel data')).toBeTruthy();
  });

  it('renders empty state when no channel data', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={{
          range: { from: '2024-01-01', to: '2024-01-07' },
          kpis: [],
          series: {},
          byChannel: [],
          breakdown: { byPlatform: [] },
        }}
      />
    );
    expect(screen.getByText('No channel data available')).toBeTruthy();
  });

  it('renders platform names before account names without raw identifiers', () => {
    render(<ChannelsTab {...baseProps} loading={false} data={sampleData} />);
    expect(screen.getByText('X')).toBeTruthy();
    expect(screen.getByText('Twitter')).toBeTruthy();
    expect(screen.getByText('LinkedIn Page')).toBeTruthy();
    expect(screen.getByText('LinkedIn')).toBeTruthy();
    expect(screen.queryByText('x')).toBeNull();
    expect(screen.queryByText('linkedin-page')).toBeNull();
  });

  it('shows relative update times, exact tooltips, and the delayed-reporting note', () => {
    render(<ChannelsTab {...baseProps} loading={false} data={sampleData} />);

    const updated = screen.getByText('Updated 5 hours ago');
    expect(updated.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(updated.getAttribute('data-tooltip-content')).toMatch(/\d{4}/);
    expect(screen.getByText('Not collected yet')).toBeTruthy();
    expect(screen.getByText(
      'Numbers are collected once a day. Some platforms report results up to 48 hours late.'
    )).toBeTruthy();
  });

  it('renders KPI values for channels that have them', () => {
    render(<ChannelsTab {...baseProps} loading={false} data={sampleData} />);
    expect(screen.getByText('30,000')).toBeTruthy();
    expect(screen.getByText('+50.0%')).toBeTruthy();
  });

  it('formats percent KPI values and percentage-point changes', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          byChannel: [
            {
              ...sampleData.byChannel[0],
              kpis: [
                {
                  metric: 'avg_view_percentage',
                  label: 'Average View Percentage',
                  format: 'percent',
                  total: 62.5,
                  previousTotal: 50,
                  percentageChange: 12.5,
                },
              ],
            },
          ],
        }}
      />
    );
    expect(screen.getByText('62.5%')).toBeTruthy();
    expect(screen.getByText('+12.5pp')).toBeTruthy();
  });

  it('formats currency KPI values with a dollar sign', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          byChannel: [
            {
              ...sampleData.byChannel[0],
              kpis: [
                {
                  metric: 'revenue',
                  label: 'Revenue',
                  format: 'currency',
                  total: 1500,
                  previousTotal: 1000,
                  percentageChange: 50,
                },
              ],
            },
          ],
        }}
      />
    );
    expect(screen.getByText('$1,500')).toBeTruthy();
    expect(screen.getByText('+50.0%')).toBeTruthy();
  });

  it('calls onSelectChannel when a channel card is clicked', () => {
    const onSelectChannel = vi.fn();
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={sampleData}
        onSelectChannel={onSelectChannel}
      />
    );
    screen.getByText('Twitter').click();
    expect(onSelectChannel).toHaveBeenCalledWith('i1');
  });

  it('hides Slack but retains LINE because LINE supports analytics', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          byChannel: [
            {
              integrationId: 'slack',
              name: 'Slack',
              identifier: 'slack',
              picture: '/slack.png',
              kpis: [],
            },
            {
              integrationId: 'line',
              name: 'LINE',
              identifier: 'line',
              picture: '/line.png',
              kpis: [],
            },
          ],
        }}
      />
    );

    expect(screen.queryByText('Slack')).toBeNull();
    expect(screen.getAllByText('LINE').length).toBeGreaterThan(0);
    expect(screen.queryByText('line')).toBeNull();
  });

  it('does not HTML-escape the channel name in the view label', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        data={{
          ...sampleData,
          byChannel: sampleData.byChannel.map((channel) =>
            channel.integrationId === 'i1' ? { ...channel, name: "Rick's Café" } : channel
          ),
        }}
      />
    );

    expect(screen.getByRole('button', { name: "View Rick's Café" })).toBeTruthy();
  });

  it('does not open a non-capable channel through a focused deep link', () => {
    render(
      <ChannelsTab
        {...baseProps}
        loading={false}
        focusIntegration="slack"
        channels={[
          { integrationId: 'slack', name: 'Slack', identifier: 'slack', picture: '/slack.png' },
        ]}
        data={{
          ...sampleData,
          byChannel: [
            {
              integrationId: 'slack',
              name: 'Slack',
              identifier: 'slack',
              picture: '/slack.png',
              kpis: [],
            },
          ],
        }}
      />
    );

    expect(screen.queryByText('Slack')).toBeNull();
    expect(screen.getByText('No channel data available')).toBeTruthy();
  });
});
