import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  mockState: {
    cancelAt: null as Date | null,
    provider: 'stripe' as string,
    addons: false,
    isLifetime: false,
    checkoutMode: 'embedded',
    manageUrl: null as string | null,
    pendingTier: null as string | null,
    proration: true,
    usage: null as any,
  },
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
      provider: mockState.provider, pendingTier: mockState.pendingTier,
    },
    isLoading: false,
  }),
  useSubscriptionUsage: () => ({ data: mockState.usage ?? { billingEnabled: true }, isLoading: false }),
  refreshSubscriptionData: mockRefresh,
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({ format: () => 'Jan 1, 2031' }),
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: { org: { checkoutMode: mockState.checkoutMode, manageUrl: mockState.manageUrl, capabilities: {
      periodEndCancel: true, planChange: true, proration: mockState.proration, addons: mockState.addons,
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
  mockState.checkoutMode = 'embedded';
  mockState.manageUrl = null;
  mockState.pendingTier = null;
  mockState.proration = true;
  mockRefresh.mockResolvedValue([{ pendingTier: null }, undefined]);
  mockState.usage = null;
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

  it('shows the admin note instead of the store note and link for a manual grant on a native deployment', () => {
    mockState.provider = 'manual';
    mockState.checkoutMode = 'native';
    mockState.manageUrl = 'https://apps.apple.com/account/subscriptions';
    render(<SubscriptionPanel />);

    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
    expect(
      screen.queryByText('Your subscription is managed through the app store on your phone.')
    ).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });

  it('shows the admin note instead of the store note and link for a lifetime row on a native deployment', () => {
    mockState.isLifetime = true;
    mockState.checkoutMode = 'native';
    mockState.manageUrl = 'https://apps.apple.com/account/subscriptions';
    render(<SubscriptionPanel />);

    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
    expect(
      screen.queryByText('Your subscription is managed through the app store on your phone.')
    ).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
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

describe('SubscriptionPanel pending downgrade undo', () => {
  it('undoes at the provider, refreshes, and only then reports success', async () => {
    mockState.pendingTier = 'PRO';
    mockFetch.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true }) });
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/change-plan', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ tier: 'TEAM' }),
    })));
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    expect(mockToast).toHaveBeenCalledWith('Pending change cleared', 'success');
  });

  it('does not report success when the refreshed subscription still has a pending tier', async () => {
    mockState.pendingTier = 'PRO';
    mockRefresh.mockResolvedValue([{ pendingTier: 'PRO' }, undefined]);
    mockFetch.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true }) });
    render(<SubscriptionPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to undo pending change', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith('Pending change cleared', 'success');
  });
});

describe('SubscriptionPanel plan change copy', () => {
  const selectUpgrade = () => {
    fireEvent.click(screen.getByRole('button', { name: /AGENCY/ }));
  };

  it('shows the prorated-charge hint when the provider prorates upgrades', () => {
    mockState.proration = true;
    render(<SubscriptionPanel />);

    selectUpgrade();

    expect(screen.getByText("You'll be charged the prorated difference today.")).toBeTruthy();
  });

  it('does not promise an immediate prorated charge when the provider does not prorate', () => {
    mockState.provider = 'paypal';
    mockState.proration = false;
    render(<SubscriptionPanel />);

    selectUpgrade();

    expect(screen.queryByText("You'll be charged the prorated difference today.")).toBeNull();
    expect(screen.getByText('Your new plan starts at your next billing date.')).toBeTruthy();
  });
});

describe('SubscriptionPanel storage usage', () => {
  it('shows hosted storage against the plan cap while a BYO bucket is mounted', () => {
    mockState.usage = {
      billingEnabled: true,
      byoStorageActive: true,
      limits: {
        postsPerMonth: 100,
        channels: 10,
        teamMembers: 5,
        storageGb: 20,
        videoExports: 100,
        competitors: 5,
        webhooks: 5,
        brandKits: 5,
      },
      usage: {
        postsThisCycle: 0,
        channels: 1,
        teamMembers: 1,
        storageBytes: 5 * 1024 ** 3,
        videoExports: 0,
        competitors: 0,
        webhooks: 0,
        brandKits: 0,
      },
    };

    render(<SubscriptionPanel />);

    const storageRow = screen.getByText('Storage').parentElement as HTMLElement;
    expect(within(storageRow).getByText('5GB / 20GB')).toBeTruthy();
    expect(within(storageRow).queryByText('Unlimited')).toBeNull();
  });
});

describe('SubscriptionPanel storage usage', () => {
  it('shows hosted storage against the plan cap while a BYO bucket is mounted', () => {
    mockState.usage = {
      billingEnabled: true,
      byoStorageActive: true,
      limits: {
        postsPerMonth: 100,
        channels: 10,
        teamMembers: 5,
        storageGb: 20,
        videoExports: 100,
        competitors: 5,
        webhooks: 5,
        brandKits: 5,
      },
      usage: {
        postsThisCycle: 0,
        channels: 1,
        teamMembers: 1,
        storageBytes: 5 * 1024 ** 3,
        videoExports: 0,
        competitors: 0,
        webhooks: 0,
        brandKits: 0,
      },
    };

    render(<SubscriptionPanel />);

    const storageRow = screen.getByText('Storage').parentElement as HTMLElement;
    expect(within(storageRow).getByText('5GB / 20GB')).toBeTruthy();
    expect(within(storageRow).queryByText('Unlimited')).toBeNull();
  });
});
