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
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        {
          statusCode: 402,
          error: 'Payment Required',
          message: 'You have reached your monthly posts limit',
        },
        402
      )
    );

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error).toBeDefined());
    // The envelope object must not leak through as SWR data — callers map over
    // `data` and an object has no `.map`.
    expect(result.current.data).toBeUndefined();
    expect((result.current.error as Error).message).toBe(
      'Failed to load campaigns'
    );
  });

  it('returns the campaign array on 200', async () => {
    const { useCampaigns } = await import('./campaign.hooks');
    const campaigns = [{ id: 'c1', name: 'Launch', startDate: null as null }];
    mockFetch.mockResolvedValueOnce(jsonResponse(campaigns));

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual(campaigns));
    expect(result.current.error).toBeUndefined();
  });
});
