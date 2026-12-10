import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SubscriptionPanel } from './subscription.panel';

const {
  mockFetch, mockDecisionOpen, mockOpenFeedback, mockToast, mockSearchGet,
  mockReplace, mockRefresh, mockState, mockTranslations, mockHasPermission,
} = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockDecisionOpen: vi.fn(),
  mockOpenFeedback: vi.fn(),
  mockToast: vi.fn(),
  mockSearchGet: vi.fn(),
  mockReplace: vi.fn(),
  mockRefresh: vi.fn(),
  mockState: { cancelAt: null as Date | null, provider: 'stripe' as string, addons: false, isLifetime: false },
  mockTranslations: {} as Record<string, string>,
  mockHasPermission: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => mockTranslations[key] ?? fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: mockToast }) }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: mockHasPermission }),
}));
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
      totalChannels: 10, isLifetime: mockState.isLifetime, cancelAt: mockState.cancelAt,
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
  mockState.isLifetime = false;
  for (const key of Object.keys(mockTranslations)) delete mockTranslations[key];
  mockSearchGet.mockReturnValue(null);
  mockDecisionOpen.mockResolvedValue(true);
  mockOpenFeedback.mockResolvedValue({});
  mockHasPermission.mockReturnValue(true);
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

  it('hides cancel for a manual (admin-granted) subscription and explains who manages it', () => {
    mockState.provider = 'manual';
    render(<SubscriptionPanel />);

    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
  });

  it('hides cancel and resume for a lifetime subscription', () => {
    mockState.isLifetime = true;
    mockState.cancelAt = new Date('2031-01-01');
    render(<SubscriptionPanel />);

    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume subscription' })).toBeNull();
  });

  it('shows translated copy, not the English server message, when a mutation fails', async () => {
    mockState.cancelAt = new Date('2031-01-01');
    mockTranslations.cancel_failed = "Échec de la mise à jour de l'annulation";
    const serverMessage = 'stripe does not support setCancelAtPeriodEnd';
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ statusCode: 400, message: serverMessage }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Resume subscription' }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith("Échec de la mise à jour de l'annulation", 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith(serverMessage, expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(serverMessage));
    warn.mockRestore();
  });

  it('maps a stable server error code to translated copy', async () => {
    mockState.cancelAt = new Date('2031-01-01');
    mockTranslations.billing_error_unsupported =
      "Cette action n'est pas disponible avec votre prestataire de paiement";
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({
        statusCode: 400,
        code: 'PAYMENTS_UNSUPPORTED',
        message: 'stripe does not support setCancelAtPeriodEnd',
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Resume subscription' }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        "Cette action n'est pas disponible avec votre prestataire de paiement",
        'warning'
      )
    );
    warn.mockRestore();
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

  it('keeps billing state visible while hiding management sections without billing:manage', () => {
    mockHasPermission.mockReturnValue(false);
    render(<SubscriptionPanel />);

    expect(mockHasPermission).toHaveBeenCalledWith('billing', 'manage');
    expect(screen.getByText('Current plan')).toBeTruthy();
    expect(screen.getByText('Usage')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.queryByText('Change plan')).toBeNull();
    expect(screen.queryByText('Add-ons')).toBeNull();
  });

  it('does not submit cancellation feedback from a deep link without billing:manage', () => {
    mockHasPermission.mockReturnValue(false);
    mockSearchGet.mockImplementation((key: string) => key === 'cancellationFeedback' ? '1' : null);
    render(<SubscriptionPanel />);

    expect(mockOpenFeedback).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
