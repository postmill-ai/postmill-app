import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const mockFetchFn = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

import { useDefaultPostDate } from './use.default.post.date';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('useDefaultPostDate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('timezone', 'Asia/Manila');
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('requests a slot for the selected channels in the stored user zone', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ date: '2026-06-01T01:20:00' }),
    });

    const { result } = renderHook(() => useDefaultPostDate(true, ['int-1', 'int-2']));

    await waitFor(() =>
      expect(result.current.data).toEqual({ date: '2026-06-01T01:20:00' })
    );
    const url = mockFetchFn.mock.calls[0][0] as string;
    expect(url).toContain('/posts/find-slot?');
    expect(url).toContain('integrations=int-1%2Cint-2');
    expect(url).toContain('tz=Asia%2FManila');
  });

  it('requests automatic slots in an explicit calendar client zone', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ date: '2026-06-01T01:20:00' }),
    });

    const { result } = renderHook(() =>
      useDefaultPostDate(true, ['int-1'], 'Australia/Sydney')
    );

    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(mockFetchFn.mock.calls[0][0]).toContain('tz=Australia%2FSydney');
  });

  it('does not fetch when an explicit date disables automatic resolution', () => {
    renderHook(() => useDefaultPostDate(false, ['int-1']));
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  it('fetches a fresh slot after reopening with the same channels', async () => {
    mockFetchFn.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ date: '2026-06-01T01:20:00' }),
    });
    const first = renderHook(() => useDefaultPostDate(true, ['int-1']));
    await waitFor(() =>
      expect(first.result.current.data?.date).toBe('2026-06-01T01:20:00')
    );
    first.unmount();

    const secondRequest = deferred<{
      ok: boolean;
      json: () => Promise<{ date: string }>;
    }>();
    mockFetchFn.mockImplementationOnce(() => secondRequest.promise);
    const second = renderHook(() => useDefaultPostDate(true, ['int-1']));

    expect(second.result.current.data).toBeUndefined();
    expect(mockFetchFn).toHaveBeenCalledTimes(2);

    secondRequest.resolve({
      ok: true,
      json: async () => ({ date: '2026-06-02T01:20:00' }),
    });
    await waitFor(() =>
      expect(second.result.current.data?.date).toBe('2026-06-02T01:20:00')
    );
  });

  it('ignores a late response after the channel selection changes', async () => {
    const firstRequest = deferred<{
      ok: boolean;
      json: () => Promise<{ date: string }>;
    }>();
    const secondRequest = deferred<{
      ok: boolean;
      json: () => Promise<{ date: string }>;
    }>();
    mockFetchFn
      .mockImplementationOnce(() => firstRequest.promise)
      .mockImplementationOnce(() => secondRequest.promise);

    const { result, rerender } = renderHook(
      ({ ids }) => useDefaultPostDate(true, ids),
      { initialProps: { ids: ['int-1'] } }
    );
    rerender({ ids: ['int-2'] });

    firstRequest.resolve({
      ok: true,
      json: async () => ({ date: '2026-06-01T01:20:00' }),
    });
    await Promise.resolve();
    expect(result.current.data).toBeUndefined();

    secondRequest.resolve({
      ok: true,
      json: async () => ({ date: '2026-06-03T06:10:00' }),
    });
    await waitFor(() =>
      expect(result.current.data?.date).toBe('2026-06-03T06:10:00')
    );
  });

  it('validates failed responses', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: false });

    const { result } = renderHook(() => useDefaultPostDate(true, []));

    await waitFor(() =>
      expect(result.current.error?.message).toBe('Failed to find a publishing slot')
    );
    expect(result.current.data).toBeUndefined();
  });
});
