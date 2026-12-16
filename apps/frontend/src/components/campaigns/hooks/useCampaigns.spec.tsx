import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig
    value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}
  >
    {children}
  </SWRConfig>
);

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useCampaigns (KAN-1708)', () => {
  it('treats a readable 402 envelope as an error, never as the campaign list', async () => {
    const { useCampaigns } = await import('./campaign.hooks');
    const { PaymentRequiredError } = await import(
      '@postmill-ai/frontend/components/layout/payment-required'
    );
    const parseEnvelope = vi.fn(async () => ({
      statusCode: 402,
      error: 'Payment Required',
      message: 'You have reached your monthly posts limit',
    }));
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 402,
      json: parseEnvelope,
    } as unknown as Response);

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeDefined());
    // The failed status must be rejected before the body is parsed, so the
    // readable envelope can never leak through as SWR data — callers map over
    // `data` and an object has no `.map`.
    expect(parseEnvelope).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(PaymentRequiredError);
    expect((result.current.error as Error).message).toBe(
      'Failed to load campaigns'
    );
  });

  it('treats a readable 500 envelope as an error without parsing its body', async () => {
    const { useCampaigns } = await import('./campaign.hooks');
    const parseEnvelope = vi.fn(async () => ({
      statusCode: 500,
      message: 'Internal Server Error',
    }));
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: parseEnvelope,
    } as unknown as Response);

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(parseEnvelope).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
    expect((result.current.error as Error).message).toBe('Failed to load campaigns');
  });

  it('returns the campaign array on 200', async () => {
    const { useCampaigns } = await import('./campaign.hooks');
    const campaigns = [{ id: 'c1', name: 'Launch', startDate: null }];
    mockFetch.mockResolvedValueOnce(jsonResponse(campaigns));

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual(campaigns));
    expect(result.current.error).toBeUndefined();
  });

  it('rejects a 402 envelope on a later catalog page without parsing its body', async () => {
    const { useCampaigns } = await import('./campaign.hooks');
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `c${index}`,
      name: `Campaign ${index}`,
      startDate: null,
    }));
    const parseEnvelope = vi.fn(async () => ({
      statusCode: 402,
      error: 'Payment Required',
      message: 'You have reached your monthly posts limit',
    }));
    mockFetch.mockResolvedValueOnce(jsonResponse(firstPage));
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 402,
      json: parseEnvelope,
    } as unknown as Response);

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(2, '/campaigns?limit=100&cursor=100');
    expect(parseEnvelope).not.toHaveBeenCalled();
    expect(result.current.data).toBeUndefined();
  });
});
