import React from 'react';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('../kit/states', () => ({
  TabSkeleton: () => <div data-testid="tab-skeleton" />,
  EmptyState: ({ title, description }: { title?: string; description?: string }) => (
    <div data-testid="empty-state">
      <div data-testid="empty-title">{title}</div>
      <div data-testid="empty-desc">{description}</div>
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
      <div data-testid="error-title">{title}</div>
      <div data-testid="error-msg">{message}</div>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/dashboard/hooks/useUsage', () => ({
  useUsage: vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/dashboard/hooks/useAiUsage', () => ({
  useAiUsage: vi.fn(),
}));

import { UsageTab } from './usage.tab';
import { useUsage } from '@postmill-ai/frontend/components/dashboard/hooks/useUsage';
import { useAiUsage } from '@postmill-ai/frontend/components/dashboard/hooks/useAiUsage';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';

const mockedUseUsage = useUsage as unknown as Mock;
const mockedUseAiUsage = useAiUsage as unknown as Mock;

const planUsage = {
  billingEnabled: true,
  limits: {
    postsPerMonth: 1000,
    channels: 10,
    teamMembers: 5,
    competitors: 3,
    webhooks: 2,
    brandKits: 1,
  },
  usage: {
    postsThisCycle: 120,
    channels: 4,
    teamMembers: 2,
    competitors: 1,
    webhooks: 1,
    brandKits: 1,
  },
};

const aiUsage = {
  byScope: [
    { scope: 'generator', _sum: { costUsd: 4 } },
    { scope: 'agent', _sum: { costUsd: 1 } },
  ],
  byProvider: [
    {
      provider: 'openai',
      monthlySpendUsd: 5,
      dailySpendUsd: 1,
      monthlyCap: 20,
      dailyCap: 2,
      remainingMonthly: 15,
      remainingDaily: 1,
    },
  ],
  totalSpendUsd: 5,
  monthlySpendUsd: 5,
  dailySpendUsd: 1,
  budget: { monthlyCap: 20, dailyCap: 2, remainingMonthly: 15, remainingDaily: 1 },
};

const ok = (data: unknown) => ({ data, isLoading: false, error: undefined as undefined });

beforeEach(() => {
  mockedUseUsage.mockReset();
  mockedUseAiUsage.mockReset();
});

describe('UsageTab', () => {
  it('is the one place with both plan usage and AI spend', () => {
    mockedUseUsage.mockReturnValue(ok(planUsage));
    mockedUseAiUsage.mockReturnValue(ok(aiUsage));

    render(<UsageTab />);

    expect(screen.getByText('Plan usage this cycle')).toBeTruthy();
    expect(screen.getByText('120 / 1,000')).toBeTruthy();
    expect(screen.getByText('AI spend')).toBeTruthy();
    expect(screen.getByText('$5.00')).toBeTruthy();
    // Spend by scope exists nowhere else now that the settings copy is gone.
    expect(screen.getByText('Spend by Scope')).toBeTruthy();
    expect(screen.getByText('Generator')).toBeTruthy();
  });

  it('sends you where each number is actually changed', () => {
    mockedUseUsage.mockReturnValue(ok(planUsage));
    mockedUseAiUsage.mockReturnValue(ok(aiUsage));

    render(<UsageTab />);
    const hrefs = screen.getAllByRole('link').map((a) => a.getAttribute('href'));

    expect(hrefs).toContain('/billing');
    expect(hrefs).toContain('/settings/ai/llm-providers');
  });

  it('shows the AI half alone when billing is off', () => {
    mockedUseUsage.mockReturnValue(ok({ billingEnabled: false }));
    mockedUseAiUsage.mockReturnValue(ok(aiUsage));

    render(<UsageTab />);

    expect(screen.queryByText('Plan usage this cycle')).toBeNull();
    expect(screen.getByText('AI spend')).toBeTruthy();
  });

  it('labels both periods and reconciles displayed scope and provider cents', () => {
    mockedUseUsage.mockReturnValue(ok({ billingEnabled: false }));
    mockedUseAiUsage.mockReturnValue(
      ok({
        ...aiUsage,
        byScope: [
          { scope: 'utility', _sum: { costUsd: 0.01 } },
          { scope: 'generator', _sum: { costUsd: 0 } },
          { scope: 'media', _sum: { costUsd: 0 } },
        ],
        byProvider: [
          {
            provider: 'openai',
            monthlySpendUsd: 0.01,
            dailySpendUsd: 0,
            monthlyCap: null,
            dailyCap: null,
            remainingMonthly: null,
            remainingDaily: null,
          },
          {
            provider: '__other__',
            monthlySpendUsd: 0,
            dailySpendUsd: 0,
            monthlyCap: null,
            dailyCap: null,
            remainingMonthly: null,
            remainingDaily: null,
          },
        ],
        totalSpendUsd: 0.01,
        monthlySpendUsd: 0.01,
        dailySpendUsd: 0,
        budget: null,
      }),
    );

    render(<UsageTab />);

    expect(screen.getByText('Month to date (UTC)')).toBeTruthy();
    expect(screen.getByText('Month to date and today (UTC)')).toBeTruthy();
    expect(screen.getByText('Other / removed providers')).toBeTruthy();

    const scope = screen.getByText('Spend by Scope').parentElement
      ?.parentElement as HTMLElement;
    const scopeCents = within(scope)
      .getAllByText(/^\$\d+\.\d{2}$/)
      .reduce((sum, value) => sum + Math.round(Number(value.textContent!.slice(1)) * 100), 0);
    expect(scopeCents).toBe(1);

    const providerPanel = screen.getByText('Spend by Provider').closest('section') as HTMLElement;
    const providerCents = within(providerPanel)
      .getAllByText('Monthly cap')
      .map((label) => label.nextElementSibling?.textContent ?? '')
      .reduce((sum, value) => sum + Math.round(Number(value.slice(1).split(' ')[0]) * 100), 0);
    expect(providerCents).toBe(1);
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

    render(<UsageTab />);

    expect(screen.getByTestId('empty-desc').textContent).toContain('billing access');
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

    render(<UsageTab />);

    expect(screen.getByTestId('error-title').textContent).toBe(
      'Usage data could not be loaded'
    );
    expect(screen.getByTestId('error-msg').textContent).toContain(
      "couldn't load usage data"
    );
    expect(screen.queryByText(/billing access/)).toBeNull();
  });

  it('offers a retry that revalidates the failed halves', () => {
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
      error: createFetchError('ai_usage_fetch_failed', 'Failed to load AI usage', 502),
      mutate: retryAiUsage,
    });

    render(<UsageTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(retryUsage).toHaveBeenCalledTimes(1);
    expect(retryAiUsage).toHaveBeenCalledTimes(1);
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

    render(<UsageTab />);

    expect(screen.getByTestId('error-title').textContent).toBe(
      'Usage data could not be loaded'
    );
    expect(screen.queryByText(/billing access/)).toBeNull();
  });

  it('keeps the normal empty copy for a genuinely empty account', () => {
    mockedUseUsage.mockReturnValue({
      data: { billingEnabled: false },
      isLoading: false,
      error: undefined,
    });
    mockedUseAiUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined,
    });

    render(<UsageTab />);

    expect(screen.getByTestId('empty-desc').textContent).toBe(
      'Plan usage and AI budget will appear here.'
    );
    expect(screen.queryByText(/billing access/)).toBeNull();
    expect(screen.queryByTestId('error-state')).toBeNull();
  });
});
