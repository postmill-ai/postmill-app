import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('keeps the scheduled cancellation when resume fails', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Resume failed' }),
    });
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reactivate subscription' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Resume failed', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith('Subscription reactivated successfully');
    expect(
      screen.getByRole('button', { name: 'Reactivate subscription' }).getAttribute('aria-busy'),
    ).not.toBe('true');
  });

  it('does not record or report a failed cancellation as successful', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Cancellation failed' }),
    });
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Cancellation failed', 'warning'));
    expect(mockEvents).not.toHaveBeenCalledWith('cancel_subscription');
    expect(mockToast).not.toHaveBeenCalledWith('Subscription set to canceled successfully');
  });

  it('shows an error and restores the resume action after a rejected request', async () => {
    mockFetch.mockRejectedValue(new Error('Network unavailable'));
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reactivate subscription' }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Failed to update cancellation', 'warning'),
    );
    expect(
      screen.getByRole('button', { name: 'Reactivate subscription' }).getAttribute('aria-busy'),
    ).not.toBe('true');
  });
});
