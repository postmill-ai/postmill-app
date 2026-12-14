import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SubscriptionPanel } from './subscription.panel';

const {
  mockFetch, mockDecisionOpen, mockOpenFeedback, mockToast, mockSearchGet,
  mockReplace, mockRefresh, mockState,
} = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockDecisionOpen: vi.fn(),
  mockOpenFeedback: vi.fn(),
  mockToast: vi.fn(),
  mockSearchGet: vi.fn(),
  mockReplace: vi.fn(),
  mockRefresh: vi.fn(),
  mockState: { cancelAt: null as Date | null, provider: 'stripe' as string, addons: false },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: mockToast }) }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: mockDecisionOpen }),
}));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => mockOpenFeedback,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => ({ get: mockSearchGet }),
}));
vi.mock('@postmill-ai/frontend/components/settings/subscription/use-subscription', () => ({
  useSubscription: () => ({
    data: {
      id: 'sub-1', organizationId: 'org-1', subscriptionTier: 'TEAM', period: 'MONTHLY',
      totalChannels: 10, isLifetime: false, cancelAt: mockState.cancelAt,
      provider: mockState.provider,
    },
    isLoading: false,
  }),
  useSubscriptionUsage: () => ({ data: { billingEnabled: true }, isLoading: false }),
  refreshSubscriptionData: mockRefresh,
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({ format: () => 'Jan 1, 2031' }),
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: { org: { checkoutMode: 'embedded', capabilities: {
      periodEndCancel: true, planChange: false, addons: mockState.addons,
    } } },
  }),
}));

const response = (cancelAt?: string) => ({
  ok: true,
  json: vi.fn().mockResolvedValue({ cancel_at: cancelAt }),
});

beforeEach(() => {
  vi.clearAllMocks();
  mockState.cancelAt = null;
  mockState.provider = 'stripe';
  mockState.addons = false;
  mockSearchGet.mockReturnValue(null);
  mockDecisionOpen.mockResolvedValue(true);
  mockOpenFeedback.mockResolvedValue({});
});

describe('SubscriptionPanel add-ons', () => {
  it('offers add-ons for an existing Stripe subscription', () => {
    mockState.addons = true;
    render(<SubscriptionPanel />);

    expect(screen.getAllByRole('button', { name: 'Buy / Update' }).length).toBeGreaterThan(0);
  });

  it('hides add-ons for a manual grant', () => {
    mockState.addons = true;
    mockState.provider = 'manual';
    render(<SubscriptionPanel />);

    expect(screen.queryByRole('button', { name: 'Buy / Update' })).toBeNull();
    expect(screen.queryByText('Add-ons')).toBeNull();
  });
});

describe('SubscriptionPanel cancellation actions', () => {
  it('requires confirmation, then cancels with optional feedback', async () => {
    mockOpenFeedback.mockResolvedValue({ reason: 'other', feedback: 'short' });
    mockFetch.mockResolvedValue(response('2031-01-01T00:00:00Z'));
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/cancel', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ reason: 'other', feedback: 'short' }),
    })));
    expect(mockDecisionOpen).toHaveBeenCalled();
    expect(mockOpenFeedback).toHaveBeenCalledWith('cancel');
  });

  it('does nothing when confirmation is dismissed', async () => {
    mockDecisionOpen.mockResolvedValue(false);
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockDecisionOpen).toHaveBeenCalled());
    expect(mockOpenFeedback).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('uses the explicit resume endpoint without confirmation or feedback', async () => {
    mockState.cancelAt = new Date('2031-01-01');
    mockFetch.mockResolvedValue(response(undefined));
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Resume subscription' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/resume', { method: 'POST' }));
    expect(mockDecisionOpen).not.toHaveBeenCalled();
    expect(mockOpenFeedback).not.toHaveBeenCalled();
  });

  it('opens feedback-only mode from the email link and never cancels again', async () => {
    mockState.cancelAt = new Date('2031-01-01');
    mockSearchGet.mockImplementation((key: string) => key === 'cancellationFeedback' ? '1' : null);
    mockOpenFeedback.mockResolvedValue({ reason: 'not_using' });
    mockFetch.mockResolvedValue(response());
    render(<SubscriptionPanel />);

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/cancellation-feedback', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ reason: 'not_using' }),
    })));
    expect(mockOpenFeedback).toHaveBeenCalledWith('feedback');
    expect(mockFetch).not.toHaveBeenCalledWith('/billing/cancel', expect.anything());
    expect(mockReplace).toHaveBeenCalledWith('/settings/subscription');
  });
});
