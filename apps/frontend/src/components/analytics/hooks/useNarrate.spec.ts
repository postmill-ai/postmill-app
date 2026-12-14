import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const mockFetchFn = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

import { useNarrate, NarrateError } from './useNarrate';

describe('useNarrate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('POSTs the narrate route with the range and returns the backend narrative', async () => {
    // Mirrors AnalyticsInsightsService.narrate's real response shape.
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ narrative: 'A good week.' }) });
    const { result } = renderHook(() => useNarrate());
    const text = await result.current('2024-01-01', '2024-01-31');
    expect(text).toBe('A good week.');
    expect(mockFetchFn.mock.calls[0][0]).toContain('/public/v1/analytics/narrate?');
    expect(mockFetchFn.mock.calls[0][0]).toContain('from=2024-01-01');
    expect(mockFetchFn.mock.calls[0][1]).toEqual({ method: 'POST' });
  });

  it('forwards the active channel and campaign scope', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ text: 'Scoped.' }) });
    const { result } = renderHook(() => useNarrate());
    await result.current('2024-01-01', '2024-01-31', ['i1', 'i2'], ['c1']);
    const url = mockFetchFn.mock.calls[0][0] as string;
    expect(url).toContain('integrations=i1%2Ci2');
    expect(url).toContain('campaigns=c1');
  });

  it('omits empty filters so the request stays unscoped', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ text: 'All.' }) });
    const { result } = renderHook(() => useNarrate());
    await result.current('2024-01-01', '2024-01-31', [], []);
    const url = mockFetchFn.mock.calls[0][0] as string;
    expect(url).not.toContain('integrations=');
    expect(url).not.toContain('campaigns=');
  });

  it('accepts a raw string body', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => 'plain narration' });
    const { result } = renderHook(() => useNarrate());
    expect(await result.current('a', 'b')).toBe('plain narration');
  });

  it('keeps legacy text/narration fields working', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ text: 'legacy text' }) });
    const textHook = renderHook(() => useNarrate());
    expect(await textHook.result.current('a', 'b')).toBe('legacy text');
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ narration: 'legacy narration' }) });
    const narrationHook = renderHook(() => useNarrate());
    expect(await narrationHook.result.current('a', 'b')).toBe('legacy narration');
  });

  it('returns an empty string for a genuine empty narrative', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: true, json: async () => ({ narrative: '' }) });
    const { result } = renderHook(() => useNarrate());
    expect(await result.current('a', 'b')).toBe('');
  });

  it('throws a NarrateError with the status for AI-off (503) / budget (429)', async () => {
    mockFetchFn.mockResolvedValueOnce({ ok: false, status: 503 });
    const { result } = renderHook(() => useNarrate());
    await expect(result.current('a', 'b')).rejects.toMatchObject({ code: 503 });
    mockFetchFn.mockResolvedValueOnce({ ok: false, status: 429 });
    await expect(result.current('a', 'b')).rejects.toBeInstanceOf(NarrateError);
  });
});
