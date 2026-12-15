import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('swr', () => ({ default: vi.fn() }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import useSWR from 'swr';
import { useDailyBrief } from './useDailyBrief';

const mockUseSWR = vi.mocked(useSWR);
const BRIEF_URL = '/dashboard/brief?timezone=Pacific%2FAuckland';

describe('useDailyBrief', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('timezone', 'Pacific/Auckland');
    mockUseSWR.mockReturnValue({
      data: undefined,
      error: undefined,
      isLoading: true,
      mutate: vi.fn(),
    } as any);
  });

  it('subscribes to /dashboard/brief in the configured zone with revalidation off', () => {
    renderHook(() => useDailyBrief());

    expect(mockUseSWR.mock.calls[0][0]).toBe(BRIEF_URL);
    const options = mockUseSWR.mock.calls[0][2] as any;
    expect(options.revalidateOnFocus).toBe(false);
    expect(options.revalidateOnReconnect).toBe(false);
  });

  it('returns loading state by default', () => {
    const { result } = renderHook(() => useDailyBrief());

    expect(result.current.isLoading).toBe(true);
    expect(result.current.generate).toBeTypeOf('function');
  });

  it('loads cached brief data', async () => {
    renderHook(() => useDailyBrief());
    const fetcher = mockUseSWR.mock.calls[0][1] as (url: string) => Promise<any>;

    const payload = { brief: 'Your day looks clear.', generatedAt: '2026-01-01T00:00:00Z' };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValueOnce(payload),
    });

    const data = await fetcher(BRIEF_URL);
    expect(data).toEqual(payload);
  });

  it('generate POSTs /dashboard/brief and mutates SWR data on success', async () => {
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ data: { cached: false }, isLoading: false, mutate } as any);

    const payload = { brief: 'Generated.', generatedAt: '2026-01-01T00:00:00Z' };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValueOnce(payload),
    });

    const { result } = renderHook(() => useDailyBrief());

    const data = await act(() => result.current.generate());

    expect(mockFetch).toHaveBeenCalledWith(BRIEF_URL, { method: 'POST' });
    expect(mutate).toHaveBeenCalledWith(payload, false);
    expect(data).toEqual(payload);
  });

  it('generate throws with status on non-ok response', async () => {
    mockUseSWR.mockReturnValue({ data: { cached: false }, isLoading: false, mutate: vi.fn() } as any);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: vi.fn().mockResolvedValueOnce({ message: 'AI not configured' }),
    });

    const { result } = renderHook(() => useDailyBrief());

    await expect(result.current.generate()).rejects.toThrow('AI not configured');
  });

  it('generate surfaces the 502 provider envelope as an attributed error with providerError', async () => {
    mockUseSWR.mockReturnValue({ data: { cached: false }, isLoading: false, mutate: vi.fn() } as any);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: vi.fn().mockResolvedValueOnce(
        JSON.stringify({
          statusCode: 502,
          error: 'ProviderUpstreamError',
          provider: 'openrouter',
          providerName: 'OpenRouter',
          kind: 'auth',
          upstreamStatus: 401,
          message: 'OpenRouter rejected the API key (HTTP 401): User not found.',
        })
      ),
    });

    const { result } = renderHook(() => useDailyBrief());

    let caught: any;
    await result.current.generate().catch((e) => (caught = e));
    expect(caught.message).toBe('OpenRouter rejected the API key (HTTP 401): User not found.');
    expect(caught.status).toBe(502);
    expect(caught.providerError).toMatchObject({ providerName: 'OpenRouter', kind: 'auth' });
  });
});
