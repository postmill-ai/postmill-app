import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  deleteDialog: vi.fn(),
  payments: {
    provider: 'paypal',
    checkoutMode: 'hosted',
    publicKey: '',
    displayName: 'PayPal',
  },
  permissions: {
    isLoaded: true,
    isResolved: true,
    isError: false,
    hasPermission: vi.fn(() => true),
    refresh: vi.fn(),
  },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    payments: mocks.payments,
    isSecured: true,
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
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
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
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({ default: () => null }));
vi.mock('@stripe/stripe-js', () => ({
  loadStripe: () => Promise.resolve({}),
}));
vi.mock('@postmill-ai/frontend/components/ui/logo-text.component', () => ({
  LogoTextComponent: () => null,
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
vi.mock('@postmill-ai/frontend/components/developer/developer.icon.component', () => ({
  DeveloperIconComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/billing/faq.component', () => ({
  FAQComponent: () => null,
}));

import { FirstBillingComponent } from './first.billing.component';

const originalLocation = window.location;
const locationMock = { href: '', reload: vi.fn() };

const jsonResponse = (body: unknown, ok = true) => ({
  ok,
  status: ok ? 200 : 400,
  json: vi.fn().mockResolvedValue(body),
});

const renderGate = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <FirstBillingComponent />
    </SWRConfig>
  );

beforeEach(() => {
  vi.clearAllMocks();
  locationMock.href = '';
  locationMock.reload.mockClear();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: locationMock,
  });
  mocks.payments.provider = 'paypal';
  mocks.payments.checkoutMode = 'hosted';
  mocks.payments.publicKey = '';
  mocks.payments.displayName = 'PayPal';
  mocks.permissions.isResolved = true;
  mocks.permissions.isError = false;
  mocks.permissions.hasPermission.mockReturnValue(true);
  mocks.deleteDialog.mockResolvedValue(true);
  mocks.fetch.mockImplementation(async (path: string) => {
    if (path === '/user/organizations') {
      return jsonResponse([
        { id: 'org-1', name: 'Alpha Studio' },
        { id: 'org-2', name: 'Beta Studio' },
      ]);
    }
    if (path === '/settings/team/leave') {
      return jsonResponse({ nextOrgId: 'org-2' });
    }
    return jsonResponse({});
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: originalLocation,
  });
});

describe('FirstBillingComponent gate actions', () => {
  it('switches organization from the gate', async () => {
    renderGate();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Select organization' })
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Beta Studio' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/user/change-org', {
        method: 'POST',
        body: JSON.stringify({ id: 'org-2' }),
      })
    );
    expect(locationMock.reload).toHaveBeenCalled();
  });

  it('leaves the organization from the gate', async () => {
    renderGate();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Select organization' })
    );
    const menu = screen.getByRole('menu');
    fireEvent.click(
      within(menu).getByRole('menuitem', { name: 'Leave organization' })
    );

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/leave', {
        method: 'POST',
      })
    );
    await waitFor(() => expect(locationMock.href).toBe('/dashboard'));
  });

  it('logs out from the gate', async () => {
    const { container } = renderGate();

    const logoutIcon = await waitFor(() => {
      const icon = container.querySelector(
        'svg[data-tooltip-content="Logout from Postmill"]'
      );
      expect(icon).not.toBeNull();
      return icon;
    });
    fireEvent.click(logoutIcon!.closest('button')!);

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/user/logout', {
        method: 'POST',
      })
    );
    await waitFor(() => expect(locationMock.href).toBe('/'));
  });

  it('starts the hosted checkout flow from the gate', async () => {
    mocks.fetch.mockImplementation(async (path: string) => {
      if (path === '/user/organizations') {
        return jsonResponse([{ id: 'org-1', name: 'Alpha Studio' }]);
      }
      if (path === '/billing/embedded') {
        return jsonResponse({ url: 'https://paypal.example/approve' });
      }
      return jsonResponse({});
    });
    renderGate();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Continue with PayPal' })
    );

    await waitFor(() => expect(locationMock.href).toBe('https://paypal.example/approve'));
    const checkoutCall = mocks.fetch.mock.calls.find(
      ([path]) => path === '/billing/embedded'
    );
    expect(checkoutCall).toBeDefined();
    expect(JSON.parse(checkoutCall![1].body)).toMatchObject({
      billing: 'PRO',
      period: 'MONTHLY',
    });
  });
});
