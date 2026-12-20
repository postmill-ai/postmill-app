import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { SWRConfig } from 'swr';
import {
  PaymentRequiredError,
  isPaymentRequiredError,
} from '@postmill-ai/frontend/components/layout/payment-required';

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { useCampaigns, useCampaignEngagement } from './campaign.hooks';

// Mirrors the app-wide policy from LayoutContext: only transient errors retry.
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      errorRetryCount: 2,
      errorRetryInterval: 1,
      shouldRetryOnError: (error) => !isPaymentRequiredError(error),
    }}
  >
    {children}
  </SWRConfig>
);

describe('isPaymentRequiredError', () => {
  it('recognises our error and any status-tagged 402 error', () => {
    expect(isPaymentRequiredError(new PaymentRequiredError('Upgrade required'))).toBe(true);
    expect(isPaymentRequiredError(Object.assign(new Error('limited'), { status: 402 }))).toBe(true);
  });

  it('leaves other errors retryable', () => {
    expect(isPaymentRequiredError(new Error('Backend restarting'))).toBe(false);
    expect(isPaymentRequiredError(Object.assign(new Error('Not found'), { status: 404 }))).toBe(false);
    expect(isPaymentRequiredError(null)).toBe(false);
  });
});

describe('useCampaigns', () => {
  beforeEach(() => vi.clearAllMocks());

  it('marks a 402 so the app-wide SWR policy does not retry the paywall', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 402, json: async () => ({}) });

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.error).toBeInstanceOf(PaymentRequiredError);
    expect(isPaymentRequiredError(result.current.error)).toBe(true);
    // No retry: a retried 402 would re-open the payment dialog with the cap
    // still in force.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a transient failure retryable', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.error).not.toBeInstanceOf(PaymentRequiredError);
    expect(isPaymentRequiredError(result.current.error)).toBe(false);
    await waitFor(() => expect(mockFetch.mock.calls.length).toBeGreaterThan(1));
  });
});

describe('useCampaignEngagement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('marks a 402 from the engagement loader non-retryable', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 402, json: async () => ({}) });

    const { result } = renderHook(() => useCampaignEngagement('c1'), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.error).toBeInstanceOf(PaymentRequiredError);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a transient engagement failure retryable', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });

    const { result } = renderHook(() => useCampaignEngagement('c1'), { wrapper });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(isPaymentRequiredError(result.current.error)).toBe(false);
    await waitFor(() => expect(mockFetch.mock.calls.length).toBeGreaterThan(1));
  });
});
