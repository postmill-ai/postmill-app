import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionPanel } from './subscription.panel';

const { mockSubscription } = vi.hoisted(() => ({
  mockSubscription: {
    current: null as Record<string, unknown> | null,
  },
}));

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
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@postmill-ai/frontend/components/settings/subscription/use-subscription', () => ({
  useSubscription: () => ({ data: mockSubscription.current, isLoading: false }),
  useSubscriptionUsage: () => ({
    data: { billingEnabled: true },
    isLoading: false,
  }),
  refreshSubscriptionData: vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (value?: string | Date | null) => ({
    format: () =>
      value ? new Date(value).toISOString().slice(0, 10) : '',
  }),
}));
vi.mock('@postmill-ai/frontend/components/dashboard/dayjs-locale', () => ({
  formatDateForLanguage: (
    value: { format: () => string },
    _format: string
  ) => value.format(),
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

const subscription = (overrides: Record<string, unknown> = {}) => ({
  id: 'sub-1',
  organizationId: 'org-1',
  subscriptionTier: 'TEAM',
  period: 'MONTHLY',
  totalChannels: 10,
  isLifetime: false,
  cancelAt: null,
  currentPeriodEnd: null,
  pendingTier: null,
  ...overrides,
});

beforeEach(() => {
  mockSubscription.current = subscription();
});

describe('SubscriptionPanel billing dates', () => {
  it('shows the renewal date when the subscription is active', () => {
    mockSubscription.current = subscription({
      currentPeriodEnd: '2031-03-15T00:00:00.000Z',
    });

    render(<SubscriptionPanel />);

    expect(screen.getByText('Renews on 2031-03-15')).toBeTruthy();
    expect(screen.queryByText(/Active until/)).toBeNull();
  });

  it('uses the period end as the pending switch date, not the cancellation date', () => {
    mockSubscription.current = subscription({
      currentPeriodEnd: '2031-03-15T00:00:00.000Z',
      pendingTier: 'PRO',
    });

    render(<SubscriptionPanel />);

    expect(screen.getByText('Switches to PRO on 2031-03-15.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('says the plan ends when a pending switch is scheduled on a cancelled subscription', () => {
    mockSubscription.current = subscription({
      cancelAt: '2031-02-01T00:00:00.000Z',
      currentPeriodEnd: '2031-03-15T00:00:00.000Z',
      pendingTier: 'PRO',
    });

    render(<SubscriptionPanel />);

    expect(screen.getByText('Active until 2031-02-01')).toBeTruthy();
    expect(screen.getByText('Your plan ends on 2031-02-01.')).toBeTruthy();
    expect(screen.queryByText(/Switches to/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('falls back to "at renewal" when the period end is unknown', () => {
    mockSubscription.current = subscription({ pendingTier: 'PRO' });

    render(<SubscriptionPanel />);

    expect(screen.getByText('Switches to PRO on at renewal.')).toBeTruthy();
  });

  it('dates a selected downgrade from the period end', () => {
    mockSubscription.current = subscription({
      currentPeriodEnd: '2031-03-15T00:00:00.000Z',
    });

    render(<SubscriptionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /PRO/ }));

    expect(screen.getByText('Downgrade takes effect 2031-03-15.')).toBeTruthy();
  });
});
