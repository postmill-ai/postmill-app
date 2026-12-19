import React, { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { useCampaigns } from './campaign.hooks';

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const wrapper = ({ children }: PropsWithChildren) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
    {children}
  </SWRConfig>
);

const campaigns = (start: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `campaign-${start + index}` }));

const response = (payload: unknown, ok = true) =>
  ({ ok, json: async () => payload }) as Response;

const mockPagedCampaigns = (counts: number[]) => {
  mockFetch.mockImplementation((url: string) => {
    const cursor = Number(new URLSearchParams(url.split('?')[1] || '').get('cursor') || 0);
    const page = Math.floor(cursor / 100);
    const count = counts[page] || 0;
    return Promise.resolve(response(campaigns(page * 100, count)));
  });
};

describe('useCampaigns catalog pagination', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loads every page and preserves newest-first response order', async () => {
    mockPagedCampaigns([100, 100, 5]);

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.data).toHaveLength(205));
    expect(result.current.data?.[0].id).toBe('campaign-0');
    expect(result.current.data?.[204].id).toBe('campaign-204');
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      '/campaigns?limit=100&cursor=0',
      '/campaigns?limit=100&cursor=100',
      '/campaigns?limit=100&cursor=200',
    ]);
  });

  it('uses an empty terminal page when the catalog is an exact multiple of the page size', async () => {
    mockPagedCampaigns([100]);

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.data).toHaveLength(100));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(mockFetch).toHaveBeenNthCalledWith(2, '/campaigns?limit=100&cursor=100');
  });

  it('retains the translated load error', async () => {
    mockFetch.mockResolvedValue(response({ message: 'denied' }, false));

    const { result } = renderHook(() => useCampaigns(), { wrapper });

    await waitFor(() => expect(result.current.error?.message).toBe('Failed to load campaigns'));
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});
