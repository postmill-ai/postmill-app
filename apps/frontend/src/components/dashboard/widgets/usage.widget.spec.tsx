import React from 'react';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { UsageWidget } from './usage.widget';
import { useUsage } from '../hooks/useUsage';
import { useAiUsage } from '../hooks/useAiUsage';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/states', () => ({
  TabSkeleton: ({ variant }: { variant?: string }) => (
    <div data-testid="tab-skeleton" data-variant={variant} />
  ),
  EmptyState: ({
    title,
    description,
  }: {
    title?: string;
    description?: string;
  }) => (
    <div data-testid="empty-state">
      {title && <div data-testid="empty-title">{title}</div>}
      {description && <div data-testid="empty-desc">{description}</div>}
    </div>
  ),
  ErrorState: ({
    title,
    message,
    onRetry,
  }: {
    title?: string;
    message?: string;
    onRetry?: () => void;
  }) => (
    <div data-testid="error-state">
      {title && <div data-testid="error-title">{title}</div>}
      {message && <div data-testid="error-msg">{message}</div>}
      {onRetry && (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  ),
}));

vi.mock('../hooks/useUsage', () => ({ useUsage: vi.fn() }));
vi.mock('../hooks/useAiUsage', () => ({ useAiUsage: vi.fn() }));

const mockedUseUsage = useUsage as Mock;
const mockedUseAiUsage = useAiUsage as Mock;

describe('UsageWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined,
    });
  });

  it('renders the plan-usage skeleton while usage is loading', () => {
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();
    expect(screen.getByTestId('tab-skeleton').getAttribute('data-variant')).toBe('list');
  });

  it('explains a permission failure rather than claiming there is no data', () => {
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('usage_fetch_failed', 'Failed to load usage', 403),
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('ai_usage_fetch_failed', 'Failed to load AI usage', 403),
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('empty-state')).toBeTruthy();
    expect(screen.getByTestId('empty-title').textContent).toBe('Usage data unavailable');
    expect(screen.getByTestId('empty-desc').textContent).toBe(
      'Plan usage and AI spend need billing access. Ask an admin for it.'
    );
    expect(screen.queryByTestId('error-state')).toBeNull();
  });

  it('reports a server failure as a load error, not a permission problem', () => {
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('usage_fetch_failed', 'Failed to load usage', 500),
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('ai_usage_fetch_failed', 'Failed to load AI usage', 500),
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('error-title').textContent).toBe(
      'Usage data could not be loaded'
    );
    expect(screen.getByTestId('error-msg').textContent).toContain(
      "couldn't load usage data"
    );
    expect(screen.queryByText(/billing access/)).toBeNull();
  });

  it('offers a retry that revalidates only the failed non-authorization halves', () => {
    const retryUsage = vi.fn();
    const retryAiUsage = vi.fn();
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('usage_fetch_failed', 'Failed to load usage', 500),
      mutate: retryUsage,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('ai_usage_fetch_failed', 'Failed to load AI usage', 403),
      mutate: retryAiUsage,
    });

    render(<UsageWidget />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(retryUsage).toHaveBeenCalledTimes(1);
    expect(retryAiUsage).not.toHaveBeenCalled();
  });

  it('treats a network failure without a status as a load error', () => {
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Network request failed'),
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Network request failed'),
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('error-title').textContent).toBe(
      'Usage data could not be loaded'
    );
    expect(screen.queryByText(/billing access/)).toBeNull();
  });

  it('explains a permission failure when only the plan request fails', () => {
    mockedUseUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('usage_fetch_failed', 'Failed to load usage', 403),
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('empty-desc').textContent).toBe(
      'Plan usage and AI spend need billing access. Ask an admin for it.'
    );
  });

  it('explains a permission failure when only the AI request fails', () => {
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: createFetchError('ai_usage_fetch_failed', 'Failed to load AI usage', 403),
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('empty-desc').textContent).toBe(
      'Plan usage and AI spend need billing access. Ask an admin for it.'
    );
  });

  it('renders the empty state when there is genuinely no plan data and no AI data', () => {
    render(<UsageWidget />);

    expect(screen.getByTestId('empty-state')).toBeTruthy();
    expect(screen.getByTestId('empty-title').textContent).toBe('Usage data unavailable');
    expect(screen.getByTestId('empty-desc').textContent).toBe(
      'Plan usage and AI budget will appear here.'
    );
  });

  it('renders plan usage bars with correct labels, values and percentages', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: true,
        limits: {
          postsPerMonth: 100,
          channels: 10,
          teamMembers: 20,
          competitors: 5,
          webhooks: 10,
          brandKits: 2,
        },
        usage: {
          postsThisCycle: 75,
          channels: 3,
          teamMembers: 5,
          competitors: 2,
          webhooks: 4,
          brandKits: 1,
        },
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('ai unavailable'),
    });

    render(<UsageWidget />);

    expect(screen.getByText('Plan')).toBeTruthy();
    expect(screen.getByText('Posts')).toBeTruthy();
    expect(screen.getByText('75 / 100')).toBeTruthy();
    expect(screen.getByText('Channels')).toBeTruthy();
    expect(screen.getByText('3 / 10')).toBeTruthy();
    expect(screen.getByText('Team')).toBeTruthy();
    expect(screen.getByText('5 / 20')).toBeTruthy();
    expect(screen.getByText('Competitors')).toBeTruthy();
    expect(screen.getByText('2 / 5')).toBeTruthy();
    expect(screen.getByText('Webhooks')).toBeTruthy();
    expect(screen.getByText('4 / 10')).toBeTruthy();
    expect(screen.getByText('Brand kits')).toBeTruthy();
    expect(screen.getByText('1 / 2')).toBeTruthy();
  });

  it('renders AI spend cards including remaining budget', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: false,
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: {
        byScope: [],
        byProvider: [],
        totalSpendUsd: 52.5,
        monthlySpendUsd: 12.5,
        dailySpendUsd: 3.25,
        budget: {
          monthlyCap: 50,
          dailyCap: 10,
          remainingMonthly: 37.5,
          remainingDaily: 6.75,
        },
      },
      isLoading: false,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.getByText('AI spend')).toBeTruthy();

    const monthlyCard = screen.getByText('Monthly').parentElement as HTMLElement;
    expect(within(monthlyCard).getByText('$12.50')).toBeTruthy();
    expect(within(monthlyCard).getByText('$37.50 left')).toBeTruthy();

    const dailyCard = screen.getByText('Daily').parentElement as HTMLElement;
    expect(within(dailyCard).getByText('$3.25')).toBeTruthy();
    expect(within(dailyCard).getByText('$6.75 left')).toBeTruthy();
  });

  it('shows both plan and AI sections when both data sources are available', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: true,
        limits: {
          postsPerMonth: 50,
          channels: 5,
          teamMembers: 10,
          competitors: 5,
          webhooks: 10,
          brandKits: 2,
        },
        usage: {
          postsThisCycle: 10,
          channels: 2,
          teamMembers: 4,
          competitors: 1,
          webhooks: 2,
          brandKits: 1,
        },
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: {
        byScope: [],
        byProvider: [],
        totalSpendUsd: 1,
        monthlySpendUsd: 1,
        dailySpendUsd: 1,
        budget: null,
      },
      isLoading: false,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.getByText('Plan')).toBeTruthy();
    expect(screen.getByText('AI spend')).toBeTruthy();
    expect(screen.getByText('10 / 50')).toBeTruthy();
    expect(screen.getAllByText('$1.00')).toHaveLength(2);
  });

  it('caps progress at 100% and applies the over-limit color when usage exceeds the limit', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: true,
        limits: {
          postsPerMonth: 100,
          channels: 10,
          teamMembers: 20,
          competitors: 5,
          webhooks: 10,
          brandKits: 2,
        },
        usage: {
          postsThisCycle: 150,
          channels: 3,
          teamMembers: 5,
          competitors: 1,
          webhooks: 2,
          brandKits: 1,
        },
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('ai unavailable'),
    });

    const { container } = render(<UsageWidget />);

    expect(screen.getByText('150 / 100')).toBeTruthy();

    const overBar = container.querySelector('[style*="width: 100%"]') as HTMLElement;
    expect(overBar).toBeTruthy();
    expect(overBar.className).toContain('bg-(--negative,#f97066)');
  });

  it('omits the progress bar and slash when a limit is disabled (boolean false)', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: true,
        limits: {
          postsPerMonth: 100,
          channels: false,
          teamMembers: 20,
          competitors: 5,
          webhooks: 10,
          brandKits: 2,
        },
        usage: {
          postsThisCycle: 10,
          channels: 99,
          teamMembers: 5,
          competitors: 1,
          webhooks: 2,
          brandKits: 1,
        },
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('ai unavailable'),
    });

    render(<UsageWidget />);

    const channelsLabel = screen.getByText('Channels');
    const channelsHeader = channelsLabel.parentElement as HTMLElement;
    const channelsBar = channelsHeader.parentElement as HTMLElement;
    expect(within(channelsHeader).getByText('99')).toBeTruthy();
    expect(within(channelsHeader).queryByText(/\//)).toBeNull();
    expect(channelsBar.querySelector('[class*="h-[6px]"]')).toBeNull();
  });

  it('shows the skeleton during the initial AI load when no plan is available', () => {
    mockedUseUsage.mockReturnValue({
      data: { billingEnabled: false },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('empty-state')).toBeNull();
  });

  it('replaces the initial AI-loading skeleton with AI spend when the request settles', () => {
    mockedUseUsage.mockReturnValue({
      data: { billingEnabled: false },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
    });

    const { rerender } = render(<UsageWidget />);

    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();

    mockedUseAiUsage.mockReturnValue({
      data: {
        byScope: [],
        byProvider: [],
        totalSpendUsd: 42,
        monthlySpendUsd: 42,
        dailySpendUsd: 7,
        budget: null,
      },
      isLoading: false,
      error: undefined,
    });

    rerender(<UsageWidget />);

    expect(screen.queryByTestId('tab-skeleton')).toBeNull();
    expect(screen.queryByTestId('empty-state')).toBeNull();
    expect(screen.getByText('AI spend')).toBeTruthy();
    expect(screen.getByText('$42.00')).toBeTruthy();
    expect(screen.getByText('$7.00')).toBeTruthy();
  });

  it('keeps the plan usage visible while the initial AI request is still loading', () => {
    mockedUseUsage.mockReturnValue({
      data: {
        billingEnabled: true,
        limits: {
          postsPerMonth: 100,
          channels: 10,
          teamMembers: 20,
          competitors: 5,
          webhooks: 10,
          brandKits: 2,
        },
        usage: {
          postsThisCycle: 75,
          channels: 3,
          teamMembers: 5,
          competitors: 2,
          webhooks: 4,
          brandKits: 1,
        },
      },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.queryByTestId('tab-skeleton')).toBeNull();
    expect(screen.getByText('75 / 100')).toBeTruthy();
  });

  it('shows the AI loading pulse while AI usage is still loading but already has data', () => {
    mockedUseUsage.mockReturnValue({
      data: { billingEnabled: false },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: {
        byScope: [],
        byProvider: [],
        totalSpendUsd: 0,
        monthlySpendUsd: 0,
        dailySpendUsd: 0,
        budget: null,
      },
      isLoading: true,
      error: undefined,
    });

    const { container } = render(<UsageWidget />);

    expect(screen.getByText('AI spend')).toBeTruthy();
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders per-provider spend bars when byProvider is populated', () => {
    mockedUseUsage.mockReturnValue({
      data: { billingEnabled: false },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: {
        byScope: [],
        byProvider: [
          {
            provider: 'openai',
            monthlySpendUsd: 30,
            dailySpendUsd: 5,
            monthlyCap: 50,
            dailyCap: 10,
            remainingMonthly: 20,
            remainingDaily: 5,
          },
        ],
        totalSpendUsd: 30,
        monthlySpendUsd: 30,
        dailySpendUsd: 5,
        budget: null,
      },
      isLoading: false,
      error: undefined,
    });

    render(<UsageWidget />);

    expect(screen.getByText('Spend by Provider')).toBeTruthy();
    expect(screen.getByText('Month to date and today (UTC)')).toBeTruthy();
    expect(screen.getByText('openai')).toBeTruthy();
    // Provider caps are dollars, so they read as dollars — a bare "30 / 50"
    // beside plan counts is ambiguous.
    expect(screen.getByText('$30.00 / $50.00')).toBeTruthy();
    expect(screen.getByText('$5.00 / $10.00')).toBeTruthy();
  });
});
