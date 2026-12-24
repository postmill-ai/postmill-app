import { render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionPanel } from './subscription.panel';

const { mockFetch } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ billingContactEmail: '' }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/billing/cancellation-feedback', () => ({
  useCancellationFeedbackModal: () => vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => ({ get: (): null => null }),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: () => ({ format: () => 'Jan 1, 2031' }),
}));
vi.mock('@postmill-ai/frontend/components/billing/use-billing-config', () => ({
  useBillingConfig: () => ({
    data: {
      org: {
        checkoutMode: 'embedded',
        manageUrl: null as null,
        capabilities: {
          periodEndCancel: true,
          planChange: true,
          proration: true,
          addons: true,
        },
      },
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/settings/subscription/use-subscription', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('./use-subscription')
  >();
  return {
    ...actual,
    useSubscriptionUsage: () => ({
      data: { billingEnabled: true },
      isLoading: false,
    }),
  };
});

const renderPanel = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <SubscriptionPanel />
    </SWRConfig>
  );

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SubscriptionPanel empty subscription response', () => {
  it('shows the no-subscription state when GET /billing/ is 200 with an empty body', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue(''),
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input')),
    });

    renderPanel();

    expect(
      await screen.findByText('This workspace has no subscription yet.')
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View plans' })).toBeTruthy();
    expect(screen.queryByText('Failed to load subscription')).toBeNull();
    expect(mockFetch).toHaveBeenCalledWith('/billing/');
  });

  it('still shows the error block when GET /billing/ is not OK', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: vi.fn().mockResolvedValue(''),
    });

    renderPanel();

    expect(await screen.findByText('Failed to load subscription')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(
      screen.queryByText('This workspace has no subscription yet.')
    ).toBeNull();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/billing/'));
  });
});
