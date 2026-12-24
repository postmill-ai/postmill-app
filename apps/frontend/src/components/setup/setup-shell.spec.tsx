import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';

const { mockMutate, mockSwrOptions } = vi.hoisted(() => ({
  mockMutate: vi.fn(),
  mockSwrOptions: { current: undefined as any },
}));

const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/frontend/components/new-layout/jakarta-sans', () => ({
  jakartaSans: { className: 'mocked-font' },
}));

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

// Minimal SWR that actually runs the fetcher, so the `/user/self` loader and its
// non-2xx handling are under test (the same approach as layout.component.spec).
vi.mock('swr', () => ({
  default: function useMockSwr(key: string, fetcher: any, options?: any) {
    mockSwrOptions.current = options;
    const [state, setState] = React.useState<{ data?: any; error?: any }>({});
    React.useEffect(() => {
      let cancelled = false;
      Promise.resolve(fetcher(key)).then(
        (data) => !cancelled && setState({ data }),
        (error) => !cancelled && setState({ error })
      );
      return () => {
        cancelled = true;
      };
    }, [key, fetcher]);
    return { data: state.data, error: state.error, mutate: mockMutate };
  },
  useSWRConfig: () => ({ mutate: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/new-layout/logo', () => ({
  Logo: () => <div>Logo</div>,
}));

vi.mock('@postmill-ai/frontend/components/new-layout/wordmark', () => ({
  Wordmark: () => <div>Wordmark</div>,
}));

vi.mock('@postmill-ai/frontend/components/new-layout/user-avatar-menu', () => ({
  UserAvatarMenu: () => <div data-testid="avatar" />,
}));

vi.mock('@postmill-ai/frontend/components/layout/mode.component', () => ({
  default: () => <div data-testid="mode" />,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  ContextWrapper: ({ children }: any) => children,
}));

vi.mock('@postmill-ai/frontend/components/layout/top.tip', () => ({
  ToolTip: (): null => null,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  Toaster: (): null => null,
}));

vi.mock('@postmill-ai/react/helpers/mantine.wrapper', () => ({
  MantineWrapper: ({ children }: any) => children,
}));

const variableState = vi.hoisted(() => ({
  billingEnabled: false,
  isGeneral: true,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => variableState,
}));

vi.mock('@postmill-ai/frontend/components/billing/first.billing.component', () => ({
  FirstBillingComponent: () => <div data-testid="first-billing-gate" />,
}));

vi.mock('@postmill-ai/frontend/components/setup/setup-guide', () => ({
  SetupGuideButton: () => <div data-testid="setup-guide" />,
  SetupGuideProvider: ({ children }: any) => children,
}));

import { SetupShell } from './setup-shell';

const okUser = {
  id: 'test-user',
  email: 'test@example.com',
  setupCompleted: false,
  tier: 'PRO',
  orgId: 'org-1',
};

const success = (body: any = okUser) => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve(body),
});

describe('SetupShell /user/self loading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSwrOptions.current = undefined;
    mockMutate.mockResolvedValue(undefined);
    variableState.billingEnabled = false;
    variableState.isGeneral = true;
  });

  it('renders its children once /user/self succeeds', async () => {
    mockFetch.mockResolvedValue(success());

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    await waitFor(() => {
      expect(screen.getByText('Setup wizard child')).toBeDefined();
    });
    expect(
      screen.queryByText('We could not load your account. Please try again.')
    ).toBeNull();
  });

  it.each([429, 500])(
    'treats a %i error body as a failure instead of user data',
    async (status) => {
      mockFetch.mockResolvedValue({
        ok: false,
        status,
        json: () =>
          Promise.resolve({
            statusCode: status,
            message: 'Internal server error',
          }),
      });

      render(
        <SetupShell>
          <div>Setup wizard child</div>
        </SetupShell>
      );

      await waitFor(() => {
        expect(
          screen.getByText('We could not load your account. Please try again.')
        ).toBeDefined();
      });
      // The error body must never reach ContextWrapper / SetupWizard.
      expect(screen.queryByText('Setup wizard child')).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined();
    }
  );

  it('shows the recovery UI when the request fails at the network level', async () => {
    mockFetch.mockRejectedValue(new Error('network down'));

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    await waitFor(() => {
      expect(
        screen.getByText('We could not load your account. Please try again.')
      ).toBeDefined();
    });
    expect(screen.queryByText('Setup wizard child')).toBeNull();
  });

  it('rejects a successful response whose body is not a user object', async () => {
    mockFetch.mockResolvedValue(success(null));

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    await waitFor(() => {
      expect(
        screen.getByText('We could not load your account. Please try again.')
      ).toBeDefined();
    });
    expect(screen.queryByText('Setup wizard child')).toBeNull();
  });

  it('retries the /user/self request from the recovery UI', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: () => Promise.resolve({ statusCode: 429 }),
    });

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('renders the first-purchase gate instead of setup when billing is on and the workspace has no live plan', async () => {
    variableState.billingEnabled = true;
    mockFetch.mockResolvedValue(
      success({ ...okUser, hasLivePlan: false, setupCompleted: false })
    );

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    await waitFor(() => {
      expect(screen.getByTestId('first-billing-gate')).toBeDefined();
    });
    expect(screen.queryByText('Setup wizard child')).toBeNull();
    expect(screen.queryByTestId('avatar')).toBeNull();
  });

  it('keeps setup reachable once the workspace has a live plan or billing is off', async () => {
    variableState.billingEnabled = true;
    mockFetch.mockResolvedValue(
      success({ ...okUser, hasLivePlan: true, setupCompleted: false })
    );

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    await waitFor(() => {
      expect(screen.getByText('Setup wizard child')).toBeDefined();
    });
    expect(screen.queryByTestId('first-billing-gate')).toBeNull();
  });

  it('retries for long enough to ride out a backend restart and revalidates on reconnect', () => {
    mockFetch.mockResolvedValue(success());

    render(
      <SetupShell>
        <div>Setup wizard child</div>
      </SetupShell>
    );

    expect(mockSwrOptions.current).toMatchObject({
      revalidateOnReconnect: true,
      errorRetryCount: 10,
    });
  });
});
