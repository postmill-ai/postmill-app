import { render, screen } from '@testing-library/react';
import { SubscriptionPanel } from './subscription.panel';

let mockBillingContactEmail = '';

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: mockBillingContactEmail }),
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
      cancelAt: null as null,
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

describe('Billing contact on /settings/subscription', () => {
  beforeEach(() => {
    mockBillingContactEmail = '';
  });

  it('shows the translated mailto link when a contact is configured', () => {
    mockBillingContactEmail = 'billing@example.test';

    render(<SubscriptionPanel />);

    const link = screen.getByRole('link', {
      name: 'Questions about your bill? Email billing@example.test',
    });
    expect(link.getAttribute('href')).toBe('mailto:billing@example.test');
  });

  it('hides the contact line when no contact is configured', () => {
    render(<SubscriptionPanel />);

    expect(screen.queryByText(/Questions about your bill\?/)).toBeNull();
    expect(
      screen.queryByRole('link', { name: /Questions about your bill\?/ })
    ).toBeNull();
  });
});
