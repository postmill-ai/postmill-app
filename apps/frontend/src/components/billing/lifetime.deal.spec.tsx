import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
  replace: vi.fn(),
  fireEvents: vi.fn(),
  mutate: vi.fn(),
  user: {
    id: 'user-1',
    orgId: 'org-1',
    tier: {
      current: 'STARTER',
      month_price: 9,
      year_price: 90,
      channel: 3,
      posts_per_month: 100,
      team_members: 1,
      brand_kits: 0,
      campaigns: false,
      api: false,
      mcp: false,
      webhooks: 1,
      competitors: 1,
      analytics_retention_days: 180,
      video_exports: 15,
      storage_gb: 1,
      byo_storage: false,
      priority: false,
    },
    totalChannels: 3,
    isLifetime: false,
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => mocks.user,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/react/form/input', () => ({
  Input: ({ value, onChange, label }: any) => (
    <input aria-label={label} value={value} onChange={onChange} />
  ),
}));
vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, onClick, disabled }: any) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => mocks.fireEvents,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: mocks.mutate }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
}));

import { LifetimeDeal } from './lifetime.deal';

const submit = (code: string) => {
  render(<LifetimeDeal />);
  fireEvent.change(screen.getByLabelText('Code'), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Claim' }));
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('LifetimeDeal', () => {
  it('shows the already-subscribed reason instead of the invalid-code warning', async () => {
    mocks.fetch.mockResolvedValue({
      json: async () => ({
        success: false,
        error: 'billing_already_subscribed',
      }),
    });

    submit('VALID-CODE');

    await waitFor(() =>
      expect(mocks.show).toHaveBeenCalledWith(
        'Your organization already has a subscription — cancel it first or contact support',
        'warning'
      )
    );
    expect(mocks.show).not.toHaveBeenCalledWith(
      'Code already claimed or invalid code',
      'warning'
    );
  });

  it('keeps the invalid-code warning for any other failure', async () => {
    mocks.fetch.mockResolvedValue({
      json: async () => ({ success: false }),
    });

    submit('BAD-CODE');

    await waitFor(() =>
      expect(mocks.show).toHaveBeenCalledWith(
        'Code already claimed or invalid code',
        'warning'
      )
    );
    expect(mocks.show).not.toHaveBeenCalledWith(
      'Your organization already has a subscription — cancel it first or contact support',
      'warning'
    );
  });
});
