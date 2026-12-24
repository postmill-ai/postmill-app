import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionPanel } from './subscription.panel';

let mockCancelAt: string | null = null;

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: '' }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    key: string,
    fallback: string,
    params?: Record<string, string | number>
  ) =>
    Object.entries(params ?? {}).reduce(
      (copy, [name, value]) => copy.replaceAll(`{{${name}}}`, String(value)),
      fallback ?? key
    ),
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
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: (): null => null }),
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
        capabilities: { planChange: true, addons: false, periodEndCancel: true },
      },
    },
  }),
}));

describe('SubscriptionPanel plan changes with a scheduled cancellation', () => {
  beforeEach(() => {
    mockCancelAt = null;
  });

  it('shows the plan selector while the subscription is active', () => {
    render(<SubscriptionPanel />);

    expect(screen.getByRole('heading', { name: 'Change plan' })).toBeTruthy();
  });

  it('hides the plan selector and offers Resume when cancelled', () => {
    mockCancelAt = '2027-01-01T00:00:00.000Z';

    render(<SubscriptionPanel />);

    expect(screen.getByRole('button', { name: 'Resume subscription' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Change plan' })).toBeNull();
  });
});
