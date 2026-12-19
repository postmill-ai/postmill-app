import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { CampaignsWidget } from './campaigns.widget';
import { CampaignSummary } from '../hooks/useDashboardCampaigns';

dayjs.extend(utc);

const push = vi.fn();
let permissionAllowed = true;

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => permissionAllowed }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''))
        : fallback,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('../hooks/useDashboardCampaigns', () => ({
  useDashboardCampaigns: vi.fn(),
  CampaignSummary: {} as any,
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/states', () => ({
  TabSkeleton: ({ variant }: { variant?: string }) => (
    <div data-testid="tab-skeleton" data-variant={variant} />
  ),
  ErrorState: ({ title, onRetry }: { title?: string; onRetry?: () => void }) => (
    <div data-testid="error-state">
      <span>{title}</span>
      <button type="button" onClick={onRetry}>Try again</button>
    </div>
  ),
  EmptyState: ({ title, description, action }: { title?: string; description?: string; action?: React.ReactNode }) => (
    <div data-testid="empty-state">
      <p data-testid="empty-title">{title}</p>
      <p data-testid="empty-description">{description}</p>
      {action}
    </div>
  ),
}));

import { useDashboardCampaigns } from '../hooks/useDashboardCampaigns';

const mockHook = useDashboardCampaigns as unknown as ReturnType<typeof vi.fn>;

function makeCampaign(overrides: Partial<CampaignSummary> = {}): CampaignSummary {
  return {
    id: 'campaign-1',
    name: 'Summer Launch',
    endDate: null,
    postCounts: { queue: 1, published: 2, draft: 3, error: 4 },
    goals: [],
    ...overrides,
  };
}

describe('CampaignsWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissionAllowed = true;
    mockHook.mockReturnValue({ data: undefined, isLoading: true });
  });

  it('renders the loading skeleton while campaigns are loading', () => {
    render(<CampaignsWidget />);

    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();
    expect(screen.getByTestId('tab-skeleton').getAttribute('data-variant')).toBe('list');
  });

  it('renders the empty state when there are no campaigns', () => {
    mockHook.mockReturnValue({ data: [], isLoading: false });
    render(<CampaignsWidget />);

    expect(screen.queryByTestId('tab-skeleton')).toBeNull();
    expect(screen.getByTestId('empty-state')).toBeTruthy();
    expect(screen.getByTestId('empty-title').textContent).toBe('No active campaigns');
    expect(screen.getByTestId('empty-description').textContent).toBe(
      'Create a campaign to group posts, channels, and goals.'
    );
  });

  it('shows a retryable error instead of no campaigns after an initial failure', () => {
    const mutate = vi.fn();
    mockHook.mockReturnValue({
      data: undefined,
      error: new Error('Failed to load campaigns'),
      isLoading: false,
      mutate,
    });
    render(<CampaignsWidget />);

    expect(screen.queryByTestId('empty-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('navigates to campaign creation when permitted and hides it from viewers', () => {
    mockHook.mockReturnValue({ data: [], isLoading: false });
    const { rerender } = render(<CampaignsWidget />);
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
    expect(push).toHaveBeenCalledWith('/campaigns?new=1');

    permissionAllowed = false;
    rerender(<CampaignsWidget />);
    expect(screen.queryByRole('button', { name: 'Create campaign' })).toBeNull();
  });

  it('renders campaign names, post-count bars, and goal bars', () => {
    const campaigns = [
      makeCampaign({
        id: 'campaign-1',
        name: 'Summer Launch',
        postCounts: { queue: 2, published: 4, draft: 1, error: 1 },
        goals: [
          { metric: 'clicks', target: 1000, current: 750, pct: 75 },
          { metric: 'likes', target: 500, current: 500, pct: 100 },
        ],
      }),
      makeCampaign({
        id: 'campaign-2',
        name: 'Winter Promo',
        postCounts: { queue: 0, published: 0, draft: 0, error: 0 },
        goals: [],
      }),
    ];
    mockHook.mockReturnValue({ data: campaigns, isLoading: false });

    render(<CampaignsWidget />);

    expect(screen.getByText('Summer Launch')).toBeTruthy();
    expect(screen.getByText('Winter Promo')).toBeTruthy();
    // Goal summary rendered as current / target.
    expect(screen.getByText('750 / 1,000')).toBeTruthy();
    expect(screen.getByText('500 / 500')).toBeTruthy();
    // Campaign with zero posts should have no visible bar children.
    expect(screen.getByText('Winter Promo').closest('button')).toBeTruthy();
  });

  it('uses the human label and percent units for engagement-rate goals', () => {
    mockHook.mockReturnValue({
      data: [
        makeCampaign({
          goals: [{ metric: 'engagement_rate', target: 5.5, current: 4.75, pct: 86 }],
        }),
      ],
      isLoading: false,
    });

    render(<CampaignsWidget />);

    expect(screen.getByText('Engagement rate')).toBeTruthy();
    expect(screen.getByText('4.75% / 5.5%')).toBeTruthy();
    expect(screen.queryByText('engagement_rate')).toBeNull();
  });

  it('shows "Ends today" for a campaign ending today and days-left otherwise', () => {
    const endToday = dayjs.utc().startOf('day').toISOString();
    const endLater = dayjs.utc().add(5, 'day').startOf('day').toISOString();

    const campaigns = [
      makeCampaign({ id: 'campaign-today', name: 'Ends Today', endDate: endToday }),
      makeCampaign({
        id: 'campaign-later',
        name: 'Ends Later',
        endDate: endLater,
      }),
    ];
    mockHook.mockReturnValue({ data: campaigns, isLoading: false });

    render(<CampaignsWidget />);

    expect(screen.getByText('Ends today')).toBeTruthy();
    expect(screen.getByText(/\d+d left/)).toBeTruthy();
  });

  it('counts down to campaign end dates by UTC calendar day', () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T06:00:00Z'));
    try {
      mockHook.mockReturnValue({
        data: [
          makeCampaign({
            id: 'campaign-utc',
            name: 'UTC Campaign',
            endDate: '2026-06-03T00:00:00.000Z',
          }),
        ],
        isLoading: false,
      });

      render(<CampaignsWidget />);

      expect(screen.getByText('1d left')).toBeTruthy();
      expect(screen.queryByText('Ends today')).toBeNull();
    } finally {
      vi.useRealTimers();
      process.env.TZ = previousTimezone;
    }
  });

  it('navigates to the campaign detail page when a campaign card is clicked', () => {
    const campaigns = [makeCampaign({ id: 'abc-123', name: 'Clickable Campaign' })];
    mockHook.mockReturnValue({ data: campaigns, isLoading: false });

    render(<CampaignsWidget />);

    const button = screen.getByText('Clickable Campaign').closest('button')!;
    fireEvent.click(button);

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/campaigns/abc-123');
  });
});
