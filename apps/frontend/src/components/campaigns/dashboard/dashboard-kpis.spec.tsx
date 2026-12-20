import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, d: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      d
    ),
}));

// StatTile's rich variant renders an AreaChart (chart.js) + useCountUp.
vi.mock('chart.js/auto', () => ({
  default: class {
    destroy() {}
  },
}));
vi.mock('@postmill-ai/frontend/components/analytics/hooks/useCountUp', () => ({
  useCountUp: (target: number) => target,
}));

const mockUseCampaignAnalytics = vi.fn();
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    useCampaignAnalytics: (...args: unknown[]) => mockUseCampaignAnalytics(...args),
  };
});

import { DashboardKpis } from './dashboard-kpis';

const baseDashboard = {
  engagement: { totalViews: 5000, totalLikes: 200, totalComments: 30, clickTotal: 12 },
  stateCounts: { DRAFT: 1, QUEUE: 2, PUBLISHED: 3 },
  clickTotal: 12,
  goals: [{ metric: 'impressions', target: 10000, current: 5000, pct: 50 }],
  campaign: { id: 'c1', startDate: '2024-01-01', endDate: '2024-02-01' },
};

describe('DashboardKpis', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders rich tiles with a sparkline when the campaign has analytics series', () => {
    mockUseCampaignAnalytics.mockReturnValue({
      data: {
        kpis: [
          { metric: 'views', label: 'Views', format: 'number', total: 3000, previousTotal: 2000, percentageChange: 50, sparkline: [] },
        ],
        series: {
          views: [
            { date: '2024-01-01', value: 100 },
            { date: '2024-01-02', value: 200 },
            { date: '2024-01-03', value: 300 },
          ],
        },
        byChannel: [],
        window: { from: '2024-01-01', to: '2024-01-03' },
      },
    });

    const { container } = render(<DashboardKpis dashboard={baseDashboard} />);
    // Lifetime headline number stays the engagement total, not the windowed sum.
    expect(screen.getByText('5.0K')).toBeTruthy();
    // The rich variant renders a sparkline canvas.
    expect(container.querySelector('canvas')).toBeTruthy();
    // Per-goal "as of" freshness hint (3.5).
    expect(screen.getByText(/as of/i)).toBeTruthy();
  });

  it('degrades to plain tiles (no crash, no sparkline) when there is no analytics data', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    const { container } = render(<DashboardKpis dashboard={baseDashboard} />);
    expect(screen.getByText('5,000')).toBeTruthy();
    expect(screen.getByText('Impressions')).toBeTruthy();
    expect(screen.queryByText('Views')).toBeNull();
    expect(container.querySelector('canvas')).toBeNull();
  });

  it('uses exact goal values and puts goal cards before non-goal tiles', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    const dashboard = {
      ...baseDashboard,
      engagement: { ...baseDashboard.engagement, totalViews: 9999 },
      goals: [
        { metric: 'likes', target: 400, current: 100, pct: 25 },
        { metric: 'impressions', target: 200, current: 123, pct: 62 },
      ],
    };
    const { container } = render(<DashboardKpis dashboard={dashboard} />);
    expect(screen.getByText('123 of 200')).toBeTruthy();
    expect(screen.getByText('100 of 400')).toBeTruthy();
    expect(screen.queryByText('9,999')).toBeNull();
    expect(screen.queryByText('Views')).toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Impressions goal progress' }).getAttribute('aria-valuenow')).toBe('62');
    expect(container.querySelector('[data-goal-metric="impressions"] > div[role="progressbar"] > div')?.getAttribute('style')).toContain('width: 62%');
    const labels = Array.from(container.querySelectorAll('.grid > div > span:nth-child(3)')).map((node) => node.textContent);
    expect(labels.indexOf('Likes')).toBeLessThan(labels.indexOf('Replies'));
    expect(labels.indexOf('Impressions')).toBeLessThan(labels.indexOf('Replies'));
  });

  it('preserves engagement-rate precision and percent units in goal values', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    const dashboard = {
      ...baseDashboard,
      goals: [{ metric: 'engagement_rate', target: 5.5, current: 4.75, pct: 86 }],
    };

    render(<DashboardKpis dashboard={dashboard} />);

    expect(screen.getByText('4.75%')).toBeTruthy();
    expect(screen.getByText('4.75% of 5.5%')).toBeTruthy();
    expect(screen.queryByText('5 of 6')).toBeNull();
  });

  it('keeps the comments metric labelled Replies', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    render(<DashboardKpis dashboard={{ ...baseDashboard, goals: [] }} />);
    expect(screen.getByText('Replies')).toBeTruthy();
  });

  it('labels an engagement-rate goal with the translated goal label, not the raw metric key', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    const dashboard = {
      ...baseDashboard,
      goals: [{ metric: 'engagement_rate', target: 5, current: 4, pct: 80 }],
    };
    render(<DashboardKpis dashboard={dashboard} />);
    expect(screen.getByText('Engagement rate')).toBeTruthy();
    expect(screen.queryByText('engagement_rate')).toBeNull();
  });

  it('links status counts to the matching Posts filters', () => {
    mockUseCampaignAnalytics.mockReturnValue({ data: undefined });
    const onSelectPosts = vi.fn();
    render(<DashboardKpis dashboard={baseDashboard} onSelectPosts={onSelectPosts} />);
    screen.getByRole('button', { name: '1 Draft' }).click();
    screen.getByRole('button', { name: '2 Scheduled' }).click();
    screen.getByRole('button', { name: '3 Published' }).click();
    expect(onSelectPosts.mock.calls).toEqual([['draft'], ['scheduled'], ['published']]);
  });
});
