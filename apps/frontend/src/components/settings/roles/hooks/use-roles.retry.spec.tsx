import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// KAN-2030 — the roles tab's readers carry the Read/TEAM_MEMBERS policy. A
// final 402/403 refusal is already surfaced by LayoutContext.afterRequest, so
// re-requesting it under the app-wide retry budget re-opens the payment dialog
// the user just dismissed. The hooks must tag the response status and stop
// retrying a final refusal, while keeping the retry for transient failures.

const mocks = vi.hoisted(() => ({ fetchFn: vi.fn() }));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetchFn,
}));

import {
  useRoles,
  usePermissionsCatalog,
  useTeamMembers,
} from './use-roles';

const refusal = (status: number) =>
  ({
    ok: false,
    status,
    json: async () => ({
      statusCode: status,
      error: 'Payment Required',
      message: 'Your plan does not support this feature.',
    }),
  }) as unknown as Response;

// Mirrors the app-wide SWRConfig from layout.context.tsx, but with a retry
// interval short enough for a test.
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      errorRetryCount: 3,
      errorRetryInterval: 1,
    }}
  >
    {children}
  </SWRConfig>
);

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

beforeEach(() => {
  mocks.fetchFn.mockReset();
});

describe.each([
  ['useRoles', useRoles, '/settings/roles'],
  ['usePermissionsCatalog', usePermissionsCatalog, '/settings/roles/permissions'],
  ['useTeamMembers', useTeamMembers, '/settings/team'],
])('%s retry policy', (_name, hook, url) => {
  it('does not re-request a handled 402 refusal', async () => {
    mocks.fetchFn.mockResolvedValue(refusal(402));
    const { result } = renderHook(() => hook(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    await settle();
    // One read per mount, not the initial request plus the app-wide three retries.
    expect(mocks.fetchFn).toHaveBeenCalledTimes(1);
    expect(mocks.fetchFn).toHaveBeenCalledWith(url);
    expect(result.current.error.status).toBe(402);
  });

  it('keeps retrying a 5xx response', async () => {
    mocks.fetchFn.mockResolvedValue(refusal(500));
    renderHook(() => hook(), { wrapper });

    // Initial request + the three retries from errorRetryCount: 3.
    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledTimes(4));
  });
});

describe('useRoles retry policy', () => {
  it('does not retry another final 4xx refusal', async () => {
    mocks.fetchFn.mockResolvedValue(refusal(403));
    const { result } = renderHook(() => useRoles(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    await settle();
    expect(mocks.fetchFn).toHaveBeenCalledTimes(1);
    expect(result.current.error.status).toBe(403);
  });

  it('still retries a 429 throttle', async () => {
    mocks.fetchFn.mockResolvedValue(refusal(429));
    renderHook(() => useRoles(), { wrapper });

    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledTimes(4));
  });

  it('keeps retrying network failures that carry no status', async () => {
    mocks.fetchFn.mockRejectedValue(new TypeError('Failed to fetch'));
    renderHook(() => useRoles(), { wrapper });

    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledTimes(4));
  });
});
