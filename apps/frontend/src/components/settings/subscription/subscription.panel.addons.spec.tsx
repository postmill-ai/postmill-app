import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionPanel } from './subscription.panel';

let mockCancelAt: Date | null = null;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback ?? key,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => ({ get: (): null => null }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({ format: () => 'Jan 1, 2031' }),
}));
vi.mock('@postmill-ai/frontend/components/settings/subscription/use-subscription', () => ({
  useSubscription: () => ({
    data: {
      id: 'sub-1',
      organizationId: 'org-1',
      subscriptionTier: 'TEAM',
      period: 'MONTHLY',
      totalChannels: 10,
      isLifetime: false,
      cancelAt: mockCancelAt,
    },
    isLoading: false,
  }),
  useSubscriptionUsage: () => ({
    data: { billingEnabled: true },
    isLoading: false,
  }),
  refreshSubscriptionData: vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: {
      org: {
        checkoutMode: 'embedded',
        capabilities: { planChange: false, addons: true, periodEndCancel: true },
      },
    },
  }),
}));

describe('SubscriptionPanel add-ons with a scheduled cancellation', () => {
  beforeEach(() => {
    mockCancelAt = null;
  });

  it('offers add-on controls while the subscription is active', () => {
    render(<SubscriptionPanel />);

    expect(screen.getByRole('heading', { name: 'Add-ons' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Buy / Update' }).length).toBeGreaterThan(0);
  });

  it('hides add-on controls while a cancellation is scheduled', () => {
    mockCancelAt = new Date('2031-01-01');

    render(<SubscriptionPanel />);

    expect(screen.getByRole('button', { name: 'Resume subscription' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Add-ons' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Buy / Update' })).toBeNull();
  });
});
