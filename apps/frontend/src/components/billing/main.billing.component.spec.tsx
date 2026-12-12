import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MainBillingComponent } from './main.billing.component';

const { mockFetch, mockOpenFeedback, mockDeleteDialog, mockToast, mockEvents } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockOpenFeedback: vi.fn(),
  mockDeleteDialog: vi.fn(),
  mockToast: vi.fn(),
  mockEvents: vi.fn(),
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
    data: { org: { checkoutMode: 'embedded', capabilities: {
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
const subscription = (cancelAt?: Date) => ({
  id: 'sub-1', organizationId: 'org-1', subscriptionTier: 'TEAM', period: 'MONTHLY',
  totalChannels: 10, isLifetime: false, cancelAt: cancelAt || null,
} as any);

beforeEach(() => {
  vi.clearAllMocks();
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
});

describe('MainBillingComponent pending downgrade', () => {
  it('labels the pending plan as a renewal downgrade', () => {
    render(<MainBillingComponent sub={{ ...subscription(), pendingTier: 'PRO' }} />);

    expect(screen.getByText('Downgrade at renewal')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Current Plan' })).toBeTruthy();
  });

  it('does not announce a downgrade when the subscription is already scheduled to cancel', () => {
    render(
      <MainBillingComponent
        sub={{
          ...subscription(new Date('2031-01-01')),
          pendingTier: 'PRO',
        }}
      />
    );

    expect(screen.queryByText(/Downgrade/)).toBeNull();
  });

  it('refuses a lower-tier selection with a different billing period before calling the API', async () => {
    render(<MainBillingComponent sub={subscription()} />);

    // Monthly → yearly switch while selecting a lower tier.
    const toggle = screen.getByText('MONTHLY').nextElementSibling
      ?.firstElementChild as HTMLElement;
    fireEvent.click(toggle);
    fireEvent.click(screen.getAllByRole('button', { name: 'Purchase' })[1]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Downgrades keep your current billing period. Switch the billing period after the downgrade takes effect.',
        'warning'
      )
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows a lower-tier selection as a pending downgrade instead of switching the plan', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ pendingTier: 'PRO' }),
    });
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(
      within(screen.getByText('PRO').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Your plan will change at the end of the current billing period'
      )
    );
    expect(
      within(screen.getByText('PRO').parentElement!).getByText(
        'Downgrade at renewal'
      )
    ).toBeTruthy();
    expect(
      within(screen.getByText('TEAM').parentElement!).getByRole('button', {
        name: 'Current Plan',
      })
    ).toBeTruthy();
  });

  it('allows a same-period downgrade right after an immediate period switch', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ id: 'x' }),
    });
    render(<MainBillingComponent sub={subscription()} />);

    // Monthly → yearly switch on the current TEAM plan (same tier, immediate).
    const toggle = screen.getByText('MONTHLY').nextElementSibling
      ?.firstElementChild as HTMLElement;
    fireEvent.click(toggle);
    fireEvent.click(
      within(screen.getByText('TEAM').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Subscription updated successfully'
      )
    );
    await waitFor(() =>
      expect(
        within(screen.getByText('TEAM').parentElement!).getByRole('button', {
          name: 'Current Plan',
        })
      ).toBeTruthy()
    );

    // The local period state now says YEARLY even though the subscription prop
    // still carries MONTHLY; the downgrade guard must use the local state.
    mockFetch.mockClear();
    mockToast.mockClear();
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ id: 'x' }),
    });

    fireEvent.click(
      within(screen.getByText('PRO').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    );

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/billing/subscribe',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"period":"YEARLY"'),
        })
      )
    );
    expect(mockToast).not.toHaveBeenCalledWith(
      'Downgrades keep your current billing period. Switch the billing period after the downgrade takes effect.',
      'warning'
    );
  });
});
