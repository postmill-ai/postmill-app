import { fireEvent, render, screen } from '@testing-library/react';
import { FirstBillingComponent } from './first.billing.component';

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    payments: {
      provider: 'paypal',
      checkoutMode: 'hosted',
      publicKey: '',
      displayName: 'PayPal',
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ allowTrial: false }),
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
vi.mock('swr', () => ({ default: () => ({ data: undefined, isLoading: false }) }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({ default: () => null }));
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
