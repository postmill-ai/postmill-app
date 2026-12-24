import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  ContextWrapper,
  useUser,
} from '@postmill-ai/frontend/components/layout/user.context';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { MainBillingComponent } from './main.billing.component';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toast: vi.fn(),
  deleteDialog: vi.fn(),
  openFeedback: vi.fn(),
  events: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  hasPermission: vi.fn(),
  isResolved: vi.fn(),
  searchParam: vi.fn(),
  track: vi.fn(),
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
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => mocks.events,
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => mocks.openFeedback,
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: {
      org: {
        checkoutMode: 'embedded',
        capabilities: {
          periodEndCancel: true,
          promoCodes: false,
          planChange: true,
          portal: true,
          proration: false,
        },
      },
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: mocks.isResolved(),
    hasPermission: mocks.hasPermission,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal, closeAll: mocks.closeAll }),
}));
vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({
  useDubClickId: (): null => null,
}));
vi.mock('@postmill-ai/helpers/utils/utm.saver', () => ({
  useUtmUrl: () => ({}),
}));
vi.mock('@postmill-ai/react/helpers/use.track', () => ({
  useTrack: () => mocks.track,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: '' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: mocks.searchParam }),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({
    format: () => 'Jan 1, 2031',
    local: () => ({ format: () => 'Jan 1, 2031' }),
  }),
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

const subscription = {
  id: 'sub-1',
  organizationId: 'org-1',
  subscriptionTier: 'TEAM',
  period: 'MONTHLY',
  totalChannels: 10,
  isLifetime: false,
  cancelAt: null,
  provider: 'stripe',
} as any;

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

const renderWithUser = (children: ReactNode) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <UserShell>
        {children}
        <UserTierProbe />
      </UserShell>
    </SWRConfig>
  );

const flushRevalidation = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

let rawTier = 'TEAM';

beforeEach(() => {
  vi.clearAllMocks();
  rawTier = 'TEAM';
  mocks.deleteDialog.mockResolvedValue(true);
  mocks.openFeedback.mockResolvedValue({});
  mocks.hasPermission.mockReturnValue(true);
  mocks.isResolved.mockReturnValue(true);
  mocks.searchParam.mockReturnValue(null);
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/user/self') {
      return { ok: true, status: 200, json: async () => rawUser(rawTier) };
    }
    if (url === '/billing/subscribe') {
      // The immediate in-place change returns before the provider webhook
      // updates the local Subscription row, so GET /user/self still reports the
      // old tier until the webhook lands.
      return { ok: true, json: async () => ({ id: 'x' }) };
    }
    if (url === '/billing/prorate') {
      return { ok: true, json: async () => ({ price: 0 }) };
    }
    return { ok: true, json: async () => ({}) };
  });
});

describe('MainBillingComponent /user/self cache after an in-place plan change', () => {
  it('shows the new plan object immediately and keeps it after revalidating before the webhook updates /user/self', async () => {
    renderWithUser(<MainBillingComponent sub={subscription} />);

    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('TEAM')
    );
    const probe = screen.getByTestId('user-tier');
    expect(probe.getAttribute('data-type')).toBe('object');
    const userSelfReadsBefore = mocks.fetch.mock.calls.filter(
      ([url]) => url === '/user/self'
    ).length;

    fireEvent.click(
      within(screen.getByText('AGENCY').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );

    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.filter(([url]) => url === '/user/self').length
      ).toBeGreaterThan(userSelfReadsBefore)
    );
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
    expect(mocks.toast).toHaveBeenCalledWith(
      'Subscription updated successfully'
    );
    // The mocked webhook has not landed, so the server payload stayed stale.
    expect(rawTier).toBe('TEAM');
  });

  it('keeps the latest plan object after two immediate changes before the webhook updates /user/self', async () => {
    renderWithUser(<MainBillingComponent sub={subscription} />);

    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('TEAM')
    );

    fireEvent.click(
      within(screen.getByText('AGENCY').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('AGENCY')
    );
    await flushRevalidation();

    const readsBeforeSecond = mocks.fetch.mock.calls.filter(
      ([url]) => url === '/user/self'
    ).length;
    fireEvent.click(
      within(screen.getByText('PRO').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );

    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.filter(([url]) => url === '/user/self').length
      ).toBeGreaterThan(readsBeforeSecond)
    );
    await flushRevalidation();
    await waitFor(() =>
      expect(
        screen.getByTestId('user-tier').getAttribute('data-current')
      ).toBe('PRO')
    );

    const updated = screen.getByTestId('user-tier');
    expect(updated.getAttribute('data-type')).toBe('object');
    expect(updated.getAttribute('data-price')).toBe(
      String(pricing.PRO.month_price)
    );
    expect(rawTier).toBe('TEAM');
  });
});
