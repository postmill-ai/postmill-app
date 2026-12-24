import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MainBillingComponent, Prorate } from './main.billing.component';

const { mockFetch, mockOpenFeedback, mockDeleteDialog, mockToast, mockEvents, mockOpenModal, mockCloseAll, mockBillingConfig, mockTranslations, mockHasPermission, mockIsResolved, mockSearchParam, mockCapabilities } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockOpenFeedback: vi.fn(),
  mockDeleteDialog: vi.fn(),
  mockToast: vi.fn(),
  mockEvents: vi.fn(),
  mockOpenModal: vi.fn(),
  mockCloseAll: vi.fn(),
  mockBillingConfig: vi.fn(),
  mockTranslations: {} as Record<string, string>,
  mockHasPermission: vi.fn(),
  mockIsResolved: vi.fn(),
  mockSearchParam: vi.fn(),
  mockCapabilities: {
    periodEndCancel: true, promoCodes: false, planChange: true, portal: true, proration: false,
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => mockTranslations[key] ?? fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: mockToast }) }));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({ useFireEvents: () => mockEvents }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: mockDeleteDialog }));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => mockOpenFeedback,
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => mockBillingConfig(),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: mockIsResolved(), hasPermission: mockHasPermission }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: mockCloseAll }),
}));
vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({ useDubClickId: (): null => null }));
vi.mock('@postmill-ai/helpers/utils/utm.saver', () => ({ useUtmUrl: () => ({}) }));
vi.mock('@postmill-ai/react/helpers/use.track', () => ({ useTrack: () => vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => ({ get: mockSearchParam }),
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

const openDiscountOffer = async () => {
  mockBillingConfig.mockReturnValue({
    data: { org: { checkoutMode: 'embedded', capabilities: {
      periodEndCancel: true, promoCodes: true, planChange: true, portal: true,
    } } },
  });
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: vi.fn().mockResolvedValue({ offerCoupon: true }),
  });
  render(<MainBillingComponent sub={subscription()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

  await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
  render(mockOpenModal.mock.calls[0][0].children);
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(mockTranslations)) delete mockTranslations[key];
  mockDeleteDialog.mockResolvedValue(true);
  mockOpenFeedback.mockResolvedValue({});
  mockBillingConfig.mockReturnValue({
    data: { org: { checkoutMode: 'embedded', capabilities: mockCapabilities } },
  });
  mockHasPermission.mockReturnValue(true);
  mockIsResolved.mockReturnValue(true);
  mockSearchParam.mockReturnValue(null);
});

describe('MainBillingComponent cancellation actions', () => {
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

  it('shows translated copy, not the English server message, when subscribing fails (KAN-907)', async () => {
    const serverMessage = 'No payment provider is configured';
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ statusCode: 400, message: serverMessage }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Purchase' })[0]);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to change plan', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith(serverMessage, expect.anything());
    warn.mockRestore();
  });

  it('does not cancel when the feedback prompt is dismissed', async () => {
    mockOpenFeedback.mockResolvedValue(null);
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockOpenFeedback).toHaveBeenCalled());
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps the scheduled cancellation when resume fails', async () => {
    const serverMessage = 'Resume failed';
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: serverMessage }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reactivate subscription' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to update cancellation', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith(serverMessage, expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(serverMessage));
    expect(mockToast).not.toHaveBeenCalledWith('Subscription reactivated successfully');
    expect(
      screen.getByRole('button', { name: 'Reactivate subscription' }).getAttribute('aria-busy'),
    ).not.toBe('true');
    warn.mockRestore();
  });

  it('does not record or report a failed cancellation as successful', async () => {
    const serverMessage = 'Cancellation failed';
    mockFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: serverMessage }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to update cancellation', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith(serverMessage, expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(serverMessage));
    expect(mockEvents).not.toHaveBeenCalledWith('cancel_subscription');
    expect(mockToast).not.toHaveBeenCalledWith('Subscription set to canceled successfully');
    warn.mockRestore();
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

  it('continues to cancellation feedback when the discount offer is dismissed', async () => {
    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'embedded', capabilities: {
        periodEndCancel: true, promoCodes: true, planChange: true, portal: true,
      } } },
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ offerCoupon: true }),
    });
    mockOpenFeedback.mockResolvedValue(null);
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));

    const { onClose } = mockOpenModal.mock.calls[0][0];
    expect(onClose).toBeTypeOf('function');
    onClose();

    await waitFor(() => expect(mockOpenFeedback).toHaveBeenCalledWith('cancel'));
    expect(mockCloseAll).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('/billing/check-discount');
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
    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'native', manageUrl: 'https://apps.apple.com/account/subscriptions', capabilities: {
        periodEndCancel: true, promoCodes: false, planChange: true, portal: true,
      } } },
    });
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
    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'native', manageUrl: 'https://apps.apple.com/account/subscriptions', capabilities: {
        periodEndCancel: true, promoCodes: false, planChange: true, portal: true,
      } } },
    });
    render(<MainBillingComponent sub={subscription(undefined, { isLifetime: true })} />);

    expect(screen.getByText('Managed by your administrator')).toBeTruthy();
    expect(
      screen.queryByText('Your subscription is managed through the app store on your phone.')
    ).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });
});

describe('MainBillingComponent subscription lifecycle', () => {
  const hoursFromNow = (hours: number) =>
    new Date(Date.now() + hours * 60 * 60 * 1000);

  it('shows the payment-failed state instead of a current plan past the grace period', () => {
    render(
      <MainBillingComponent
        sub={subscription(undefined, {
          gracePeriodEnd: hoursFromNow(-1),
          currentPeriodEnd: hoursFromNow(24 * 30),
        })}
      />
    );

    expect(screen.getByText('Payment failed')).toBeTruthy();
    expect(
      screen.getByText(
        'We could not charge your payment method. Update it to restore your plan.'
      )
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Update Payment Method' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Current Plan' })).toBeNull();
  });

  it('shows the ended state instead of a current plan when cancelAt has passed', () => {
    render(
      <MainBillingComponent
        sub={subscription(hoursFromNow(-1), {
          currentPeriodEnd: hoursFromNow(24 * 30),
        })}
      />
    );

    expect(screen.getByText('Subscription ended')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Update Payment Method' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Current Plan' })).toBeNull();
    expect(screen.queryByText(/will be canceled at/)).toBeNull();
  });

  it('disables the lapsed old-plan purchase so recovery goes through Update Payment Method', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ id: 'noop' }),
    });
    render(
      <MainBillingComponent
        sub={subscription(undefined, {
          gracePeriodEnd: hoursFromNow(-1),
          currentPeriodEnd: hoursFromNow(24 * 30),
        })}
      />
    );

    const oldPlanButton = within(
      screen.getByText('TEAM').parentElement!
    ).getByRole('button', { name: 'Purchase' }) as HTMLButtonElement;
    expect(oldPlanButton.disabled).toBe(true);
    expect(
      (
        within(screen.getByText('PRO').parentElement!).getByRole('button', {
          name: 'Purchase',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(false);

    fireEvent.click(oldPlanButton);
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockFetch).not.toHaveBeenCalledWith('/billing/subscribe', expect.anything());
    expect(mockToast).not.toHaveBeenCalledWith('Subscription updated successfully');
  });

  it('disables the ended plan purchase when cancelAt has passed', () => {
    render(
      <MainBillingComponent
        sub={subscription(hoursFromNow(-1), {
          currentPeriodEnd: hoursFromNow(24 * 30),
        })}
      />
    );

    const oldPlanButton = within(
      screen.getByText('TEAM').parentElement!
    ).getByRole('button', { name: 'Purchase' }) as HTMLButtonElement;
    expect(oldPlanButton.disabled).toBe(true);
    expect(
      within(screen.getByText('PRO').parentElement!).getByRole('button', {
        name: 'Purchase',
      })
    ).toBeTruthy();
  });

  it('warns inside the grace period but keeps the current plan', () => {
    render(
      <MainBillingComponent
        sub={subscription(undefined, {
          gracePeriodEnd: hoursFromNow(24),
        })}
      />
    );

    expect(screen.getByText('Payment failed')).toBeTruthy();
    expect(
      screen.getByText(
        /We could not charge your payment method\. Update it before .* to keep your plan\./
      )
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Current Plan' })
    ).toBeTruthy();
  });
});

describe('MainBillingComponent billing permission gating', () => {
  it('hides purchase actions until permissions resolve (KAN-2437)', () => {
    mockIsResolved.mockReturnValue(false);
    render(<MainBillingComponent />);

    expect(screen.queryByRole('button', { name: 'Purchase' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start 30 days free trial' })).toBeNull();
  });

  it('hides cancel, reactivate and portal actions until permissions resolve (KAN-2437)', () => {
    mockIsResolved.mockReturnValue(false);
    const { unmount } = render(<MainBillingComponent sub={subscription()} />);
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Update Payment Method / Invoices History' })
    ).toBeNull();
    unmount();

    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);
    expect(screen.queryByRole('button', { name: 'Reactivate subscription' })).toBeNull();
  });

  it('hides the store manage link until permissions resolve (KAN-2437)', () => {
    mockIsResolved.mockReturnValue(false);
    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'native', manageUrl: 'https://apps.apple.com/account/subscriptions', capabilities: mockCapabilities } },
    });
    render(<MainBillingComponent sub={subscription()} />);

    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });

  it('hides billing actions once resolved without billing:manage', () => {
    mockHasPermission.mockReturnValue(false);
    const { unmount } = render(<MainBillingComponent />);
    expect(screen.queryByRole('button', { name: 'Purchase' })).toBeNull();
    unmount();

    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'native', manageUrl: 'https://apps.apple.com/account/subscriptions', capabilities: mockCapabilities } },
    });
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);
    expect(screen.queryByRole('button', { name: 'Reactivate subscription' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Manage subscription' })).toBeNull();
  });

  it('shows billing actions once resolved with billing:manage', () => {
    mockBillingConfig.mockReturnValue({
      data: { org: { checkoutMode: 'native', manageUrl: 'https://apps.apple.com/account/subscriptions', capabilities: mockCapabilities } },
    });
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    expect(screen.getByRole('button', { name: 'Reactivate subscription' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Manage subscription' })).toBeTruthy();
  });
});

describe('MainBillingComponent retention discount', () => {
  it('shows translated copy, not the English server message, when the discount fails', async () => {
    mockTranslations.error_occurred = "Une erreur s'est produite. Veuillez réessayer.";
    await openDiscountOffer();
    const serverMessage = 'Discount is not available for this subscription';
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: serverMessage }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const apply = screen.getByRole('button', { name: 'Apply 50% discount for 3 months' });
    fireEvent.click(apply);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(mockTranslations.error_occurred, 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith(serverMessage, expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(serverMessage));
    expect(mockToast).not.toHaveBeenCalledWith('50% discount applied successfully');
    expect(mockCloseAll).not.toHaveBeenCalled();
    expect(apply.getAttribute('aria-busy')).toBeNull();
    warn.mockRestore();
  });

  it('does not duplicate the shared rate-limit notice when the discount is throttled', async () => {
    await openDiscountOffer();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: vi.fn().mockResolvedValue({ message: 'ThrottlerException: Too Many Requests' }),
    });

    const apply = screen.getByRole('button', { name: 'Apply 50% discount for 3 months' });
    fireEvent.click(apply);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/billing/apply-discount', { method: 'POST' })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // LayoutContext.afterRequest already showed the shared localized notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockCloseAll).not.toHaveBeenCalled();
    // The offer stays retryable rather than latching the loading spinner on.
    expect(apply.getAttribute('aria-busy')).toBeNull();
  });

  it('does not duplicate the shared rate-limit notice when the discount is throttled', async () => {
    await openDiscountOffer();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: vi.fn().mockResolvedValue({ message: 'ThrottlerException: Too Many Requests' }),
    });

    const apply = screen.getByRole('button', { name: 'Apply 50% discount for 3 months' });
    fireEvent.click(apply);

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/billing/apply-discount', { method: 'POST' })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // LayoutContext.afterRequest already showed the shared localized notice.
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockCloseAll).not.toHaveBeenCalled();
    // The offer stays retryable rather than latching the loading spinner on.
    expect(apply.getAttribute('aria-busy')).toBeNull();
  });

  it('shows a generic error and re-enables the action when the request rejects', async () => {
    await openDiscountOffer();
    mockFetch.mockRejectedValueOnce(new Error('Network unavailable'));

    const apply = screen.getByRole('button', { name: 'Apply 50% discount for 3 months' });
    fireEvent.click(apply);

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('An error occurred. Please try again.', 'warning'));
    expect(mockToast).not.toHaveBeenCalledWith('50% discount applied successfully');
    expect(mockCloseAll).not.toHaveBeenCalled();
    expect(apply.getAttribute('aria-busy')).toBeNull();
  });

  it('treats the empty 201 body that /billing/apply-discount returns as success', async () => {
    await openDiscountOffer();
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 201 }));

    fireEvent.click(screen.getByRole('button', { name: 'Apply 50% discount for 3 months' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('50% discount applied successfully'));
    expect(mockToast).not.toHaveBeenCalledWith('An error occurred. Please try again.', 'warning');
    expect(mockCloseAll).toHaveBeenCalledTimes(1);
  });

  it('resolves the offer only after a successful discount response', async () => {
    await openDiscountOffer();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ success: true }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Apply 50% discount for 3 months' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('50% discount applied successfully'));
    expect(mockCloseAll).toHaveBeenCalledTimes(1);
  });
});

describe('MainBillingComponent billing permissions', () => {
  it('hides billing management actions from roles without billing:manage', () => {
    mockHasPermission.mockReturnValue(false);
    render(<MainBillingComponent sub={subscription()} />);

    expect(mockHasPermission).toHaveBeenCalledWith('billing', 'manage');
    expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Update Payment Method / Invoices History' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Purchase' })).toBeNull();
    expect(screen.getByText('Billing')).toBeTruthy();
  });

  it('shows a manager-required notice instead of charging a non-manager who opens the finish-trial link', () => {
    mockSearchParam.mockReturnValue('true');
    mockHasPermission.mockImplementation(
      (resource: string, action: string) => resource === 'billing' && action === 'read'
    );
    render(<MainBillingComponent sub={subscription()} />);

    expect(
      screen.getByText('Only an owner or billing manager can finish the trial.')
    ).toBeTruthy();
    expect(mockFetch).not.toHaveBeenCalledWith(
      '/billing/finish-trial',
      expect.anything()
    );
  });
});

describe('MainBillingComponent pending downgrade', () => {
  it('labels the pending plan as a renewal downgrade', () => {
    render(<MainBillingComponent sub={{ ...subscription(), pendingTier: 'PRO' }} />);

    expect(screen.getByText('Downgrade at renewal')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Current Plan' })).toBeTruthy();
  });

  it('labels a pending higher plan as a renewal upgrade', () => {
    render(
      <MainBillingComponent
        sub={{ ...subscription(), subscriptionTier: 'PRO', pendingTier: 'TEAM' }}
      />
    );

    expect(screen.getByText('Upgrade at renewal')).toBeTruthy();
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

describe('MainBillingComponent plan changes with a scheduled cancellation', () => {
  afterEach(() => {
    mockCapabilities.proration = false;
  });

  it('offers plan purchases while the subscription is active', async () => {
    mockCapabilities.proration = true;
    mockFetch.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ price: 5 }) });
    render(<MainBillingComponent sub={subscription()} />);

    expect(screen.getAllByRole('button', { name: 'Purchase' }).length).toBeGreaterThan(0);
    await waitFor(
      () => expect(mockFetch).toHaveBeenCalledWith('/billing/prorate', expect.anything()),
      { timeout: 1500 }
    );
  });

  it('hides plan changes and points to Resume when cancelled', async () => {
    mockCapabilities.proration = true;
    mockFetch.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ price: 5 }) });
    render(<MainBillingComponent sub={subscription(new Date('2031-01-01'))} />);

    expect(screen.getByRole('button', { name: 'Reactivate subscription' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Purchase' })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(mockFetch).not.toHaveBeenCalledWith('/billing/prorate', expect.anything());
  });
});

describe('Prorate stale responses (KAN-2772)', () => {
  type ProrateResponse = {
    ok: boolean;
    status?: number;
    json: () => Promise<{ price?: number; message?: string }>;
  };
  const deferred = () => {
    let resolve!: (value: ProrateResponse) => void;
    const promise = new Promise<ProrateResponse>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };
  const response = (price: number): ProrateResponse => ({
    ok: true,
    json: vi.fn().mockResolvedValue({ price }),
  });
  const errorResponse = (): ProrateResponse => ({
    ok: false,
    status: 500,
    json: vi.fn().mockResolvedValue({ message: 'Internal server error' }),
  });

  it('ignores an older period response that resolves after the newer response', async () => {
    const monthly = deferred();
    const yearly = deferred();
    mockFetch.mockReturnValueOnce(monthly.promise).mockReturnValueOnce(yearly.promise);

    const { rerender } = render(<Prorate period="MONTHLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1), { timeout: 1500 });

    rerender(<Prorate period="YEARLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2), { timeout: 1500 });

    await act(async () => {
      yearly.resolve(response(5));
      await Promise.resolve();
    });
    expect(await screen.findByText(/Pay Today \$5\.0/)).toBeTruthy();

    await act(async () => {
      monthly.resolve(response(10));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Pay Today \$5\.0/)).toBeTruthy());
    expect(screen.queryByText(/\$10\.0/)).toBeNull();
  });

  it('ignores an older in-flight response even before the newer request starts', async () => {
    const monthly = deferred();
    const yearly = deferred();
    mockFetch.mockReturnValueOnce(monthly.promise).mockReturnValueOnce(yearly.promise);

    const { rerender } = render(<Prorate period="MONTHLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1), { timeout: 1500 });

    rerender(<Prorate period="YEARLY" pack="TEAM" />);
    await act(async () => {
      monthly.resolve(response(10));
      await Promise.resolve();
    });
    expect(screen.queryByText(/\$10\.0/)).toBeNull();

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2), { timeout: 1500 });
    await act(async () => {
      yearly.resolve(response(5));
      await Promise.resolve();
    });
    expect(await screen.findByText(/Pay Today \$5\.0/)).toBeTruthy();
    expect(screen.queryByText(/\$10\.0/)).toBeNull();
  });

  it('ignores an older failed response that resolves after the newer response', async () => {
    const monthly = deferred();
    const yearly = deferred();
    mockFetch.mockReturnValueOnce(monthly.promise).mockReturnValueOnce(yearly.promise);

    const { rerender } = render(<Prorate period="MONTHLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1), { timeout: 1500 });

    rerender(<Prorate period="YEARLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2), { timeout: 1500 });

    await act(async () => {
      yearly.resolve(response(5));
      await Promise.resolve();
    });
    expect(await screen.findByText(/Pay Today \$5\.0/)).toBeTruthy();

    await act(async () => {
      monthly.resolve(errorResponse());
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Pay Today \$5\.0/)).toBeTruthy());
    expect(screen.queryByText('An error occurred. Please try again.')).toBeNull();
  });

  it('keeps the newer error when an older response resolves later', async () => {
    const monthly = deferred();
    const yearly = deferred();
    mockFetch.mockReturnValueOnce(monthly.promise).mockReturnValueOnce(yearly.promise);

    const { rerender } = render(<Prorate period="MONTHLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1), { timeout: 1500 });

    rerender(<Prorate period="YEARLY" pack="TEAM" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2), { timeout: 1500 });

    await act(async () => {
      yearly.resolve(errorResponse());
      await Promise.resolve();
    });
    expect(await screen.findByText('An error occurred. Please try again.')).toBeTruthy();

    await act(async () => {
      monthly.resolve(response(10));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText('An error occurred. Please try again.')).toBeTruthy()
    );
    expect(screen.queryByText(/\$10\.0/)).toBeNull();
  });
});

describe('MainBillingComponent endpoint errors', () => {
  afterEach(() => {
    mockCapabilities.proration = false;
  });

  it('shows an error instead of navigating when /billing/portal returns 500', async () => {
    const initialHref = window.location.href;
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockResolvedValue({ message: 'Internal server error' }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Update Payment Method / Invoices History' })
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'An error occurred. Please try again.',
        'warning'
      )
    );
    expect(window.location.href).toBe(initialHref);
    warn.mockRestore();
  });

  it('skips the local warning toast when /billing/portal returns 429', async () => {
    const initialHref = window.location.href;
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: vi.fn().mockResolvedValue({ message: 'Too many requests' }),
    });
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Update Payment Method / Invoices History' })
    );

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/billing/portal')
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockToast).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialHref);
  });

  it('shows an error instead of navigating when /billing/portal omits the portal url', async () => {
    const initialHref = window.location.href;
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({}),
    });
    render(<MainBillingComponent sub={subscription()} />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Update Payment Method / Invoices History' })
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'An error occurred. Please try again.',
        'warning'
      )
    );
    expect(window.location.href).toBe(initialHref);
  });

  it('shows an error instead of a price when /billing/prorate returns 500', async () => {
    mockCapabilities.proration = true;
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockResolvedValue({ message: 'Internal server error' }),
    });
    render(<MainBillingComponent sub={subscription()} />);

    await waitFor(
      () =>
        expect(screen.getByText('An error occurred. Please try again.')).toBeTruthy(),
      { timeout: 2000 }
    );
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/billing/prorate', expect.anything())
    );
    expect(screen.queryByText(/Pay Today/)).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });
});
