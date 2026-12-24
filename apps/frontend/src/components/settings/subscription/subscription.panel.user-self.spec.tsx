import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  ContextWrapper,
  useUser,
} from '@postmill-ai/frontend/components/layout/user.context';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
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

const rawUser = (tier: string) => ({
  id: 'user-1',
  orgId: 'org-1',
  tier,
  role: 'owner',
  totalChannels: 10,
  isLifetime: false,
  allowTrial: false,
  impersonate: false,
  isTrailing: false,
  streakSince: null as null,
  setupCompleted: true,
  profile: null as null,
});

let rawTier = 'TEAM';
let subscriptionTier = 'TEAM';
let pendingTier: string | null = null;

const currentSubscription = () => ({
  id: 'sub-1',
  organizationId: 'org-1',
  subscriptionTier,
  period: 'MONTHLY',
  totalChannels: 10,
  isLifetime: false,
  cancelAt: null as null,
  provider: 'stripe',
  pendingTier,
});

const UserShell = ({ children }: { children: ReactNode }) => {
  const fetch = useFetch();
  const { data: user } = useSWR(
    '/user/self',
    async (url: string) => {
      const res = await fetch(url);
      return res.json();
    },
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    }
  );
  if (!user) return null;
  return <ContextWrapper user={user as any}>{children}</ContextWrapper>;
};

const UserTierProbe = () => {
  const user = useUser();
  return (
    <div
      data-testid="user-tier"
      data-current={user?.tier?.current}
      data-type={typeof user?.tier}
      data-price={user?.tier?.month_price}
    />
  );
};

const renderSubscriptionPanel = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <UserShell>
        <SubscriptionPanel />
        <UserTierProbe />
      </UserShell>
    </SWRConfig>
  );

const userSelfReads = () =>
  mocks.fetch.mock.calls.filter(([url]) => url === '/user/self').length;

const flushRevalidation = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

beforeEach(() => {
  vi.clearAllMocks();
  rawTier = 'TEAM';
  subscriptionTier = 'TEAM';
  pendingTier = null;
  mocks.decisionOpen.mockResolvedValue(true);
  mocks.openFeedback.mockResolvedValue({});
  mocks.searchGet.mockReturnValue(null);
  mocks.hasPermission.mockReturnValue(true);
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/user/self') {
      return { ok: true, status: 200, json: async () => rawUser(rawTier) };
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
      const body = JSON.parse(String(init?.body ?? '{}'));
      // The immediate change/undo clears local pending markers, but the active
      // tier in /user/self is written by the asynchronous provider webhook, so
      // GET /user/self keeps reporting the pre-webhook tier for now.
      if (body.tier === subscriptionTier) {
        pendingTier = null;
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return { ok: true, json: async () => ({}) };
  });
});

describe('SubscriptionPanel /user/self cache', () => {
  it('shows the new plan object immediately after an immediate plan change, even when /user/self is still pre-webhook', async () => {
    renderSubscriptionPanel();

    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('TEAM')
    );
    await screen.findByRole('button', { name: /AGENCY/ });
    const probe = screen.getByTestId('user-tier');
    expect(probe.getAttribute('data-type')).toBe('object');
    const readsBefore = userSelfReads();

    fireEvent.click(screen.getByRole('button', { name: /AGENCY/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade now' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/billing/change-plan',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ tier: 'AGENCY' }),
        })
      )
    );
    await waitFor(() => expect(userSelfReads()).toBeGreaterThan(readsBefore));
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('AGENCY')
    );

    const updated = screen.getByTestId('user-tier');
    expect(updated.getAttribute('data-type')).toBe('object');
    expect(updated.getAttribute('data-price')).toBe(
      String(pricing.AGENCY.month_price)
    );
    expect(mocks.toast).toHaveBeenCalledWith('Plan updated', 'success');
    expect(rawTier).toBe('TEAM');
  });

  it('shows the restored plan object after a successful undo even when /user/self is still stale', async () => {
    subscriptionTier = 'TEAM';
    pendingTier = 'PRO';
    rawTier = 'PRO';
    renderSubscriptionPanel();

    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('PRO')
    );
    await screen.findByRole('button', { name: 'Undo' });
    const probe = screen.getByTestId('user-tier');
    expect(probe.getAttribute('data-type')).toBe('object');
    const readsBefore = userSelfReads();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/billing/change-plan',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ tier: 'TEAM' }),
        })
      )
    );
    await waitFor(() => expect(userSelfReads()).toBeGreaterThan(readsBefore));
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('TEAM')
    );

    const updated = screen.getByTestId('user-tier');
    expect(updated.getAttribute('data-type')).toBe('object');
    expect(updated.getAttribute('data-price')).toBe(
      String(pricing.TEAM.month_price)
    );
    expect(mocks.toast).toHaveBeenCalledWith(
      'Pending change cleared',
      'success'
    );
    expect(rawTier).toBe('PRO');
  });

  it('keeps the latest plan object after two immediate changes before the webhook updates /user/self', async () => {
    rawTier = 'STARTER';
    subscriptionTier = 'STARTER';
    renderSubscriptionPanel();

    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('STARTER')
    );
    await screen.findByRole('button', { name: /PRO/ });

    fireEvent.click(screen.getByRole('button', { name: /PRO/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade now' }));
    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.filter(
          ([url]) => url === '/billing/change-plan'
        ).length
      ).toBe(1)
    );
    await flushRevalidation();
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('PRO')
    );

    const readsBeforeSecond = userSelfReads();
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: /AGENCY/ }) as HTMLButtonElement)
          .disabled
      ).toBe(false)
    );
    fireEvent.click(screen.getByRole('button', { name: /AGENCY/ }));
    const upgradeNow = await screen.findByRole('button', {
      name: 'Upgrade now',
    });
    await waitFor(() =>
      expect((upgradeNow as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(upgradeNow);

    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.filter(
          ([url]) => url === '/billing/change-plan'
        ).length
      ).toBe(2)
    );
    await waitFor(() => expect(userSelfReads()).toBeGreaterThan(readsBeforeSecond));
    await flushRevalidation();
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('AGENCY')
    );

    const updated = screen.getByTestId('user-tier');
    expect(updated.getAttribute('data-type')).toBe('object');
    expect(updated.getAttribute('data-price')).toBe(
      String(pricing.AGENCY.month_price)
    );
    expect(rawTier).toBe('STARTER');
  });
});
