import { fireEvent, render, screen } from '@testing-library/react';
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
  swr: {
    key: null as unknown,
    result: {
      data: undefined as
        | { client_secret?: string; auto_apply_coupon?: boolean }
        | undefined,
      isLoading: false,
    },
  },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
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
  useDubClickId: () => null,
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
vi.mock('swr', () => ({
  default: (key: unknown) => {
    mocks.swr.key = key;
    return mocks.swr.result;
  },
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({ default: () => null }));
vi.mock('@stripe/stripe-js', () => ({
  loadStripe: () => Promise.resolve({}),
}));
vi.mock('@postmill-ai/frontend/components/ui/logo-text.component', () => ({
  LogoTextComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/organization.selector', () => ({
  OrganizationSelector: () => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/language.component', () => ({
  LanguageComponent: () => null,
}));
vi.mock(
  '@postmill-ai/frontend/components/new-layout/sentry.feedback.component',
  () => ({ AttachToFeedbackIcon: () => null }),
);
vi.mock('@postmill-ai/frontend/components/notifications/notification.component', () => ({
  default: () => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/developer/developer.icon.component', () => ({
  DeveloperIconComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/billing/faq.component', () => ({
  FAQComponent: () => null,
}));

beforeEach(() => {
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
  mocks.swr.key = null;
  mocks.swr.result = { data: undefined, isLoading: false };
});

describe('FirstBillingComponent period toggle', () => {
  it('gives the selected period the focus surface and leaves only the unselected pill transparent', () => {
    render(<FirstBillingComponent />);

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

describe('FirstBillingComponent billing permissions', () => {
  it('shows a manager-required notice instead of a blank checkout pane for members without billing:manage', () => {
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockImplementation(
      (resource: string, action: string) => !(resource === 'billing' && action === 'manage')
    );

    render(<FirstBillingComponent />);

    expect(
      screen.getByText('Only an owner or billing manager can subscribe')
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Ask an owner or billing manager in this workspace to change the plan.'
      )
    ).toBeTruthy();
    expect(screen.queryByText('Complete your subscription')).toBeNull();
    expect(mocks.swr.key).toBeNull();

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

    render(<FirstBillingComponent />);

    expect(screen.getByText("We couldn't verify your access")).toBeTruthy();
    expect(
      screen.getByText(
        'Your permissions could not be loaded. Check your connection and try again.'
      )
    ).toBeTruthy();
    expect(mocks.swr.key).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mocks.permissions.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the checkout flow available once billing:manage resolves', () => {
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockImplementation(
      (resource: string, action: string) => resource === 'billing' && action === 'manage'
    );

    render(<FirstBillingComponent />);

    expect(screen.getByText('Complete your subscription')).toBeTruthy();
    expect(
      screen.queryByText('Only an owner or billing manager can subscribe')
    ).toBeNull();
    const monthly = screen.getByRole('button', { name: 'Monthly' }) as HTMLButtonElement;
    expect(monthly.disabled).toBe(false);
  });
});
