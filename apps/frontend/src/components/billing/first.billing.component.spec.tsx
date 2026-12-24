import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { isPaymentRequiredError } from '@postmill-ai/frontend/components/layout/payment-required';
import { FirstBillingComponent } from './first.billing.component';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  permissions: {
    isLoaded: false,
    isResolved: false,
    isError: false,
    hasPermission: vi.fn((_resource: string, _action: string) => true),
    refresh: vi.fn(),
  },
  payments: {
    provider: 'paypal',
    checkoutMode: 'hosted',
    publicKey: '',
    displayName: 'PayPal',
  },
}));

const renderComponent = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <FirstBillingComponent />
    </SWRConfig>
  );

// Mirrors the app-wide SWRConfig from layout.context.tsx (errorRetryCount: 3)
// with a short retry interval so retry-policy specs stay fast.
const renderWithAppRetryPolicy = () =>
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        errorRetryCount: 3,
        errorRetryInterval: 1,
        shouldRetryOnError: (error) => !isPaymentRequiredError(error),
      }}
    >
      <FirstBillingComponent />
    </SWRConfig>
  );

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (): null => null }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    payments: mocks.payments,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ allowTrial: false }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mocks.permissions,
}));
vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({
  useDubClickId: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));
vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT: () => (
      _key: string,
      fallback: string,
      params?: Record<string, string | number>,
    ) =>
      Object.entries(params || {}).reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
        fallback,
      ),
  }),
);
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('react-use-cookie', () => ({ default: () => ['', vi.fn()] }));
vi.mock('next/dynamic', () => ({ default: () => (): null => null }));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({ default: (): null => null }));
vi.mock('@stripe/stripe-js', () => ({
  loadStripe: () => Promise.resolve({}),
}));
vi.mock('@postmill-ai/frontend/components/ui/logo-text.component', () => ({
  LogoTextComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/organization.selector', () => ({
  OrganizationSelector: () => <div data-testid="organization-selector" />,
}));
vi.mock('@postmill-ai/frontend/components/layout/language.component', () => ({
  LanguageComponent: (): null => null,
}));
vi.mock(
  '@postmill-ai/frontend/components/new-layout/sentry.feedback.component',
  () => ({ AttachToFeedbackIcon: (): null => null }),
);
vi.mock('@postmill-ai/frontend/components/notifications/notification.component', () => ({
  default: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => <button type="button">Logout from Postmill</button>,
}));
vi.mock('@postmill-ai/frontend/components/developer/developer.icon.component', () => ({
  DeveloperIconComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/billing/faq.component', () => ({
  FAQComponent: (): null => null,
}));

beforeEach(() => {
  localStorage.clear();
  mocks.fetch.mockReset();
  mocks.permissions.isLoaded = false;
  mocks.permissions.isResolved = false;
  mocks.permissions.isError = false;
  mocks.permissions.hasPermission.mockReset();
  mocks.permissions.hasPermission.mockReturnValue(true);
  mocks.permissions.refresh.mockReset();
  mocks.payments.provider = 'paypal';
  mocks.payments.checkoutMode = 'hosted';
  mocks.payments.publicKey = '';
  mocks.payments.displayName = 'PayPal';
});

describe('FirstBillingComponent period toggle', () => {
  it('gives the selected period the focus surface and leaves only the unselected pill transparent', () => {
    renderComponent();

    const monthly = screen.getByRole('button', { name: 'Monthly' });
    const yearly = screen.getByRole('button', { name: /^Yearly/ });

    expect(monthly.className).toContain('bg-boxFocused');
    expect(monthly.className).not.toContain('bg-transparent');
    expect(yearly.className).toContain('bg-transparent');
    expect(yearly.className).not.toContain('bg-boxFocused');

    fireEvent.click(yearly);

    expect(yearly.className).toContain('bg-boxFocused');
    expect(yearly.className).not.toContain('bg-transparent');
    expect(monthly.className).toContain('bg-transparent');
    expect(monthly.className).not.toContain('bg-boxFocused');
  });
});

describe('FirstBillingComponent gate controls and signup handoff', () => {
  it('keeps the organization switcher and logout reachable from the gate', () => {
    renderComponent();

    expect(screen.getByTestId('organization-selector')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Logout from Postmill' })).toBeTruthy();
  });

  it('preselects the signup plan handoff and clears it after reading', async () => {
    localStorage.setItem(
      'signup_plan',
      JSON.stringify({ plan: 'TEAM', period: 'YEARLY' }),
    );
    mocks.payments.provider = 'stripe';
    mocks.payments.checkoutMode = 'embedded';
    mocks.payments.publicKey = 'pk_test';
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockReturnValue(true);
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ client_secret: 'cs_test' }),
    });

    renderComponent();

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    const [path, init] = mocks.fetch.mock.calls[0];
    expect(path).toBe('/billing/embedded');
    expect(JSON.parse(init.body)).toMatchObject({
      billing: 'TEAM',
      period: 'YEARLY',
    });
    expect(localStorage.getItem('signup_plan')).toBeNull();
  });
});

describe('FirstBillingComponent billing permissions', () => {
  it('shows a manager-required notice instead of a blank checkout pane for members without billing:manage', () => {
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockImplementation(
      (resource: string, action: string) => !(resource === 'billing' && action === 'manage')
    );

    renderComponent();

    expect(
      screen.getByText('Only an owner or billing manager can subscribe')
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Ask an owner or billing manager in this workspace to change the plan.'
      )
    ).toBeTruthy();
    expect(screen.queryByText('Complete your subscription')).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();

    const monthly = screen.getByRole('button', { name: 'Monthly' }) as HTMLButtonElement;
    const yearly = screen.getByRole('button', { name: /^Yearly/ }) as HTMLButtonElement;
    const starter = screen.getByRole('button', { name: /^Starter/ }) as HTMLButtonElement;
    expect(monthly.disabled).toBe(true);
    expect(yearly.disabled).toBe(true);
    expect(starter.disabled).toBe(true);
    expect(starter.className).toContain('cursor-not-allowed');
  });

  it('renders a retry state instead of an endless spinner when permissions fail to load in embedded mode', () => {
    mocks.payments.provider = 'stripe';
    mocks.payments.checkoutMode = 'embedded';
    mocks.payments.publicKey = 'pk_test';
    mocks.permissions.isError = true;

    renderComponent();

    expect(screen.getByText("We couldn't verify your access")).toBeTruthy();
    expect(
      screen.getByText(
        'Your permissions could not be loaded. Check your connection and try again.'
      )
    ).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mocks.permissions.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the checkout flow available once billing:manage resolves', () => {
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockImplementation(
      (resource: string, action: string) => resource === 'billing' && action === 'manage'
    );

    renderComponent();

    expect(screen.getByText('Complete your subscription')).toBeTruthy();
    expect(
      screen.queryByText('Only an owner or billing manager can subscribe')
    ).toBeNull();
    const monthly = screen.getByRole('button', { name: 'Monthly' }) as HTMLButtonElement;
    expect(monthly.disabled).toBe(false);
  });
});

describe('FirstBillingComponent checkout errors', () => {
  beforeEach(() => {
    mocks.payments.provider = 'stripe';
    mocks.payments.checkoutMode = 'embedded';
    mocks.payments.publicKey = 'pk_test';
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockReturnValue(true);
  });

  it('shows the checkout error with a retry when /billing/embedded returns 500', async () => {
    mocks.fetch
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: vi.fn().mockResolvedValue({ message: 'Internal server error' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ client_secret: 'cs_test' }),
      });

    renderComponent();

    expect(
      await screen.findByText('We could not start the checkout. Please try again.')
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByText('We could not start the checkout. Please try again.')
      ).toBeNull()
    );
  });

  it('does not retry a final 403 refusal under the app retry policy', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: vi.fn().mockResolvedValue({ message: 'Forbidden' }),
    });

    renderWithAppRetryPolicy();

    expect(
      await screen.findByText('We could not start the checkout. Please try again.')
    ).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 500 under the app retry policy before showing the error', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockResolvedValue({ message: 'Internal server error' }),
    });

    renderWithAppRetryPolicy();

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(4));
    expect(
      await screen.findByText('We could not start the checkout. Please try again.')
    ).toBeTruthy();
  });

  it('treats an embedded checkout response without client_secret as a non-retryable error', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ url: 'https://example.com' }),
    });

    renderWithAppRetryPolicy();

    expect(
      await screen.findByText('We could not start the checkout. Please try again.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
