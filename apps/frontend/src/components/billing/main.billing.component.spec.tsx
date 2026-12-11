import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MainBillingComponent } from './main.billing.component';

const { mockFetch, mockOpenFeedback, mockDeleteDialog, mockToast, mockEvents, mockConfig } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockOpenFeedback: vi.fn(),
  mockDeleteDialog: vi.fn(),
  mockToast: vi.fn(),
  mockEvents: vi.fn(),
  mockConfig: { checkoutMode: 'embedded', manageUrl: null } as {
    checkoutMode: string;
    manageUrl: string | null;
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: mockToast }) }));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({ useFireEvents: () => mockEvents }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: mockDeleteDialog }));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => mockOpenFeedback,
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: { org: { checkoutMode: mockConfig.checkoutMode, manageUrl: mockConfig.manageUrl, capabilities: {
      periodEndCancel: true, promoCodes: false, planChange: true, portal: true,
    } } },
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({ useDubClickId: () => null }));
vi.mock('@postmill-ai/helpers/utils/utm.saver', () => ({ useUtmUrl: () => ({}) }));
vi.mock('@postmill-ai/react/helpers/use.track', () => ({ useTrack: () => vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({
    format: () => 'Jan 1, 2031',
    local: () => ({ format: () => 'Jan 1, 2031' }),
  }),
}));

const capabilitiesResponse = (cancelAt?: string) => ({
  ok: true,
  json: vi.fn().mockResolvedValue({ cancel_at: cancelAt }),
});
const subscription = (cancelAt?: Date, overrides: Record<string, unknown> = {}) => ({
  id: 'sub-1', organizationId: 'org-1', subscriptionTier: 'TEAM', period: 'MONTHLY',
  totalChannels: 10, isLifetime: false, cancelAt: cancelAt || null, provider: 'stripe',
  ...overrides,
} as any);

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.checkoutMode = 'embedded';
  mockConfig.manageUrl = null;
  mockDeleteDialog.mockResolvedValue(true);
  mockOpenFeedback.mockResolvedValue({});
});

describe('MainBillingComponent cancellation actions', () => {
  it('cancels through the explicit endpoint with optional feedback', async () => {
    mockOpenFeedback.mockResolvedValue({ reason: 'not_using', feedback: 'short' });
    mockFetch.mockResolvedValue(capabilitiesResponse('2031-01-01T00:00:00Z'));
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/cancel', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ reason: 'not_using', feedback: 'short' }),
    })));
    expect(mockOpenFeedback).toHaveBeenCalledWith('cancel');
    expect(mockEvents).toHaveBeenCalledWith('cancel_subscription');
  });

  it('resumes through a separate endpoint without opening feedback', async () => {
    mockFetch.mockResolvedValue(capabilitiesResponse(undefined));
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reactivate subscription' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/resume', { method: 'POST' }));
    expect(mockOpenFeedback).not.toHaveBeenCalled();
    expect(mockDeleteDialog).not.toHaveBeenCalled();
  });

  it('does not cancel when the feedback prompt is dismissed', async () => {
    mockOpenFeedback.mockResolvedValue(null);
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockOpenFeedback).toHaveBeenCalled());
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('hides cancel, reactivate and portal for a manual (admin-granted) subscription', () => {
    render(
      <MainBillingComponent
        sub={subscription(new Date('2031-01-01'), { provider: 'manual' })}
      />
    );

    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reactivate subscription' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Update Payment Method / Invoices History' })
    ).toBeNull();
    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
  });

  it('keeps cancel and portal for a Stripe subscription', () => {
    render(<MainBillingComponent sub={subscription()} />);

    expect(screen.getByRole('button', { name: 'Cancel subscription' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Update Payment Method / Invoices History' })
    ).toBeTruthy();
    expect(screen.queryByText('Managed by your administrator')).toBeNull();
  });

  it('shows the admin note instead of the store note and link for a manual grant on a native deployment', () => {
    mockConfig.checkoutMode = 'native';
    mockConfig.manageUrl = 'https://apps.apple.com/account/subscriptions';
    render(
      <MainBillingComponent
        sub={subscription(undefined, { provider: 'manual' })}
      />
    );

    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
    expect(
      screen.queryByText('Your subscription is managed through the app store on your phone.')
    ).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });

  it('shows the admin note instead of the store note and link for a lifetime row on a native deployment', () => {
    mockConfig.checkoutMode = 'native';
    mockConfig.manageUrl = 'https://apps.apple.com/account/subscriptions';
    render(<MainBillingComponent sub={subscription(undefined, { isLifetime: true })} />);

    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
    expect(
      screen.queryByText('Your subscription is managed through the app store on your phone.')
    ).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });
});
