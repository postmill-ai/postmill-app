import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { SubscriptionPanel } from './subscription.panel';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toast: vi.fn(),
  decisionOpen: vi.fn(),
  openFeedback: vi.fn(),
  searchGet: vi.fn(),
  replace: vi.fn(),
  hasPermission: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback ?? key,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: '' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1', isTrailing: false }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: mocks.hasPermission }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: mocks.decisionOpen }),
}));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => mocks.openFeedback,
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: {
      org: {
        checkoutMode: 'embedded',
        manageUrl: null as null,
        capabilities: {
          periodEndCancel: true,
          planChange: true,
          proration: true,
          addons: false,
        },
      },
    },
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => ({ get: mocks.searchGet }),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({ format: () => 'Jan 1, 2031' }),
}));

let subscriptionTier = 'TEAM';
let subscriptionPeriod: 'MONTHLY' | 'YEARLY' = 'MONTHLY';
let pendingTier: string | null = null;

const currentSubscription = () => ({
  id: 'sub-1',
  organizationId: 'org-1',
  subscriptionTier,
  period: subscriptionPeriod,
  totalChannels: 10,
  isLifetime: false,
  cancelAt: null as null,
  provider: 'stripe',
  pendingTier,
});

const renderSubscriptionPanel = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <SubscriptionPanel />
    </SWRConfig>
  );

const callsTo = (url: string) =>
  mocks.fetch.mock.calls.filter(([calledUrl]) => calledUrl === url).length;

const cardFor = (tier: string) =>
  screen.getByRole('button', { name: new RegExp(`^${tier}\\b`) }) as HTMLButtonElement;

const expectCurrentPlan = (tier: string) => {
  const card = cardFor(tier);
  expect(card.disabled).toBe(true);
  expect(within(card).getByText('Current')).toBeTruthy();
};

beforeEach(() => {
  vi.clearAllMocks();
  subscriptionTier = 'TEAM';
  subscriptionPeriod = 'MONTHLY';
  pendingTier = null;
  mocks.decisionOpen.mockResolvedValue(true);
  mocks.openFeedback.mockResolvedValue({});
  mocks.searchGet.mockReturnValue(null);
  mocks.hasPermission.mockReturnValue(true);
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/user/self') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'user-1', tier: 'TEAM' }),
      };
    }
    if (url === '/billing/') {
      const subscription = currentSubscription();
      return {
        ok: true,
        json: async () => subscription,
        text: async () => JSON.stringify(subscription),
      };
    }
    if (url === '/dashboard/usage') {
      return { ok: true, json: async () => ({ billingEnabled: true }) };
    }
    if (url === '/billing/change-plan') {
      return { ok: true, json: async () => ({ ok: true, body: init?.body }) };
    }
    return { ok: true, json: async () => ({}) };
  });
});

const upgradeTo = async (tier: string) => {
  fireEvent.click(cardFor(tier));
  fireEvent.click(screen.getByRole('button', { name: 'Upgrade now' }));
  await waitFor(() =>
    expect(mocks.fetch).toHaveBeenCalledWith(
      '/billing/change-plan',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ tier }),
      })
    )
  );
};

describe('SubscriptionPanel subscription-row cache', () => {
  it('shows the requested plan immediately and keeps it when the webhook is delayed past the re-read', async () => {
    renderSubscriptionPanel();

    await waitFor(() => expectCurrentPlan('TEAM'));
    const billingReadsBefore = callsTo('/billing/');

    await upgradeTo('AGENCY');

    await waitFor(() => expectCurrentPlan('AGENCY'));
    expect(subscriptionTier).toBe('TEAM');
    expect(screen.getByText(/AGENCY · \$/)).toBeTruthy();
    expect(mocks.toast).toHaveBeenCalledWith('Plan updated', 'success');

    // Wait past the settle re-read while /billing/ still returns the old tier.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });

    expect(callsTo('/billing/')).toBeGreaterThan(billingReadsBefore);
    await waitFor(() => {
      expectCurrentPlan('AGENCY');
      expect(screen.getByText(/AGENCY · \$/)).toBeTruthy();
      expect(screen.queryByText(/TEAM · \$/)).toBeNull();
    });
    expect(subscriptionTier).toBe('TEAM');
  });

  it('replaces the optimistic plan and limits when the server confirms the requested tier', async () => {
    renderSubscriptionPanel();

    await waitFor(() => expectCurrentPlan('TEAM'));
    const billingReadsBefore = callsTo('/billing/');
    const usageReadsBefore = callsTo('/dashboard/usage');

    await upgradeTo('AGENCY');
    await waitFor(() => expectCurrentPlan('AGENCY'));

    subscriptionTier = 'AGENCY';
    subscriptionPeriod = 'YEARLY';
    await waitFor(() => {
      expectCurrentPlan('AGENCY');
      expect(screen.getAllByText('/year').length).toBeGreaterThan(0);
      expect(screen.queryAllByText('/month')).toHaveLength(0);
    }, { timeout: 3500 });

    expect(callsTo('/billing/')).toBeGreaterThan(billingReadsBefore);
    expect(callsTo('/dashboard/usage')).toBeGreaterThan(usageReadsBefore);
  });

  it('clears a scheduled downgrade banner and Undo after an in-place upgrade', async () => {
    pendingTier = 'PRO';
    renderSubscriptionPanel();

    await waitFor(() => expectCurrentPlan('TEAM'));
    expect(screen.getByText(/Switches to/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();

    await upgradeTo('AGENCY');

    await waitFor(() => {
      expectCurrentPlan('AGENCY');
      expect(screen.queryByText(/Switches to/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    });
  });
});
