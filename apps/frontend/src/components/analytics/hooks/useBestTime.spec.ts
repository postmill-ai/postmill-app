import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const mockFetchFn = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));
vi.mock('swr', () => ({ default: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  getTimezone: () => 'Asia/Shanghai',
}));

import useSWR from 'swr';
import { useBestTime } from './useBestTime';

const mockUseSWR = vi.mocked(useSWR);

describe('useBestTime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.localStorage.setItem('isUS', 'US');
    mockUseSWR.mockReturnValue({ data: undefined, error: undefined, isLoading: false } as any);
  });

  it('keys SWR by the integrations filter and exposes label catalogs', () => {
    const { result } = renderHook(() => useBestTime(['i1', 'i2']));
    expect(mockUseSWR.mock.calls[0][0]).toContain('integrations=i1%2Ci2');
    expect(result.current.DAY_LABELS).toHaveLength(7);
    expect(result.current.HOUR_LABELS).toHaveLength(24);
    expect(result.current.HOUR_LABELS[0]).toEqual({ key: 'hour_label_clock_0', fallback: '12a' });
    expect(result.current.HOUR_LABELS[12]).toEqual({ key: 'hour_label_clock_12', fallback: '12p' });
  });

  it('uses compact 24-hour header labels outside the US rule', () => {
    window.localStorage.setItem('isUS', 'GLOBAL');
    const { result } = renderHook(() => useBestTime());
    expect(result.current.HOUR_LABELS[0]).toEqual({ key: 'hour_label_clock_0', fallback: '00' });
    expect(result.current.HOUR_LABELS[16]).toEqual({ key: 'hour_label_clock_16', fallback: '16' });
  });

  it('always sends the browser IANA timezone (6.4)', () => {
    renderHook(() => useBestTime());
    expect(mockUseSWR.mock.calls[0][0]).toContain('tz=');
  });

  it('uses an explicit calendar client zone when provided', () => {
    renderHook(() => useBestTime(['i1'], undefined, true, 'Australia/Sydney'));

    expect(mockUseSWR.mock.calls[0][0]).toContain('tz=Australia%2FSydney');
  });

  it('a single-channel selection sends `integration` and not `integrations` (6.4)', () => {
    renderHook(() => useBestTime(['i1', 'i2'], 'i1'));
    const key = mockUseSWR.mock.calls[0][0] as string;
    expect(key).toContain('integration=i1');
    expect(key).not.toContain('integrations=');
  });

  it('load fetcher hits the best-time endpoint and throws on failure', async () => {
    renderHook(() => useBestTime());
    const load = mockUseSWR.mock.calls[0][1] as () => Promise<any>;

    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ heatmap: [] as never[] }) });
    expect(await load()).toEqual({ heatmap: [] });
    expect(mockFetchFn.mock.calls[0][0]).toContain('/public/v1/analytics/best-time');

    mockFetchFn.mockResolvedValueOnce({ ok: false });
    await expect(load()).rejects.toThrow('Failed to load best time');
  });
});
