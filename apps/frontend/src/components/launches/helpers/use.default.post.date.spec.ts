import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const mockFetchFn = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));
vi.mock('swr', () => ({ default: vi.fn() }));

import useSWR from 'swr';
import { useDefaultPostDate } from './use.default.post.date';

const mockUseSWR = vi.mocked(useSWR);

describe('useDefaultPostDate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('timezone', 'Asia/Manila');
    mockUseSWR.mockReturnValue({ data: undefined } as any);
  });

  it('requests a slot for the selected channels in the stored user zone', () => {
    renderHook(() => useDefaultPostDate(true, ['int-1', 'int-2']));

    const key = mockUseSWR.mock.calls[0][0] as string;
    expect(key).toContain('integrations=int-1%2Cint-2');
    expect(key).toContain('tz=Asia%2FManila');
  });

  it('does not fetch when an explicit date disables automatic resolution', () => {
    renderHook(() => useDefaultPostDate(false, ['int-1']));
    expect(mockUseSWR.mock.calls[0][0]).toBeNull();
  });

  it('loads and validates the response', async () => {
    renderHook(() => useDefaultPostDate(true, []));
    const load = mockUseSWR.mock.calls[0][1] as () => Promise<any>;

    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ date: '2026-06-01T01:20:00' }),
    });
    expect(await load()).toEqual({ date: '2026-06-01T01:20:00' });
    expect(mockFetchFn.mock.calls[0][0]).toContain('/posts/find-slot?');

    mockFetchFn.mockResolvedValueOnce({ ok: false });
    await expect(load()).rejects.toThrow('Failed to find a publishing slot');
  });
});
