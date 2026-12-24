import { render, screen } from '@testing-library/react';
import { MainBillingComponent } from './main.billing.component';

let mockBillingContactEmail = '';

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: mockBillingContactEmail }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    key: string,
    fallback: string,
    params?: Record<string, string | number>
  ) =>
    Object.entries(params ?? {}).reduce(
      (copy, [name, value]) => copy.replaceAll(`{{${name}}}`, String(value)),
      fallback ?? key
    ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1', isLifetime: false }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({
  useDubClickId: (): null => null,
}));
vi.mock('@postmill-ai/helpers/utils/utm.saver', () => ({
  useUtmUrl: () => ({}),
}));
vi.mock('@postmill-ai/react/helpers/use.track', () => ({
  useTrack: () => vi.fn(),
}));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => ({ get: (): null => null }),
}));
vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: {
      org: {
        checkoutMode: 'embedded',
        capabilities: { planChange: true },
      },
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/billing/faq.component', () => ({
  FAQComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: (): null => null,
}));

describe('Billing contact on /billing', () => {
  beforeEach(() => {
    mockBillingContactEmail = '';
  });

  it('shows the translated mailto link when a contact is configured', () => {
    mockBillingContactEmail = 'billing@example.test';

    render(<MainBillingComponent />);

    const link = screen.getByRole('link', {
      name: 'Questions about your bill? Email billing@example.test',
    });
    expect(link.getAttribute('href')).toBe('mailto:billing@example.test');
  });

  it('hides the contact line when no contact is configured', () => {
    render(<MainBillingComponent />);

    expect(screen.queryByText(/Questions about your bill\?/)).toBeNull();
    expect(
      screen.queryByRole('link', { name: /Questions about your bill\?/ })
    ).toBeNull();
  });
});
