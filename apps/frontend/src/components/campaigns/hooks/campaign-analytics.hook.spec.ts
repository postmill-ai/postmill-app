import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

const mockFetch = vi.fn();
const mockT = (key: string, fallback: string) => fallback;
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

import {
  useCampaignAnalytics,
  useOrgEntities,
  resolveCampaignAnalyticsRange,
  CAMPAIGN_SNAPSHOT_WINDOW_DAYS,
} from './campaign.hooks';

describe('resolveCampaignAnalyticsRange', () => {
  const today = dayjs.utc().format('YYYY-MM-DD');

  it('ongoing campaign (no endDate) → start date through today', () => {
    const { from, to } = resolveCampaignAnalyticsRange('2020-01-01', null);
    expect(to).toBe(today);
    expect(from).toBe('2020-01-01');
  });

  it('ongoing campaign with no start date → default 90-day lookback to today', () => {
    const { from, to } = resolveCampaignAnalyticsRange(null, null);
    expect(to).toBe(today);
    expect(from).toBe(
      dayjs.utc().subtract(CAMPAIGN_SNAPSHOT_WINDOW_DAYS, 'day').format('YYYY-MM-DD')
    );
  });

  it('keeps a start earlier than 90 days (rows survive via weekly rollup)', () => {
    const { from } = resolveCampaignAnalyticsRange(
      '2000-01-01',
      dayjs.utc().add(5, 'day').format('YYYY-MM-DD')
    );
    expect(from).toBe('2000-01-01');
  });

  it('campaign ended >90 days ago → from ≤ to, not an inverted empty range', () => {
    const start = dayjs.utc().subtract(150, 'day').format('YYYY-MM-DD');
    const end = dayjs.utc().subtract(120, 'day').format('YYYY-MM-DD');
    const { from, to } = resolveCampaignAnalyticsRange(start, end);
    expect(to).toBe(end);
    expect(from).toBe(start);
    expect(dayjs(from).isAfter(dayjs(to))).toBe(false);
  });

  it('clamps from down to to when the start is after the (past) end', () => {
    // Pathological: start after end. from must collapse to to, never invert.
    const start = dayjs.utc().subtract(100, 'day').format('YYYY-MM-DD');
    const end = dayjs.utc().subtract(120, 'day').format('YYYY-MM-DD');
    const { from, to } = resolveCampaignAnalyticsRange(start, end);
    expect(to).toBe(end);
    expect(from).toBe(end);
  });

  it('clamps an end in the future down to today', () => {
    const { to } = resolveCampaignAnalyticsRange(
      dayjs.utc().subtract(10, 'day').format('YYYY-MM-DD'),
      dayjs.utc().add(30, 'day').format('YYYY-MM-DD')
    );
    expect(to).toBe(today);
  });

  it('keeps UTC campaign dates unchanged in a negative-offset browser timezone', () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-03T12:00:00Z'));
    try {
      expect(
        resolveCampaignAnalyticsRange(
          '2026-06-01T00:00:00.000Z',
          '2026-06-02T00:00:00.000Z'
        )
      ).toEqual({ from: '2026-06-01', to: '2026-06-02' });
    } finally {
      vi.useRealTimers();
      process.env.TZ = previousTimezone;
    }
  });

  it('keeps an in-window start/end unchanged', () => {
    const start = dayjs.utc().subtract(20, 'day').format('YYYY-MM-DD');
    const end = dayjs.utc().subtract(2, 'day').format('YYYY-MM-DD');
    const { from, to } = resolveCampaignAnalyticsRange(start, end);
    expect(from).toBe(start);
    expect(to).toBe(end);
  });
});

describe('useCampaignAnalytics', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fetches the campaign analytics endpoint with from/to and returns the data', async () => {
    const payload = { range: { from: '2024-01-01', to: '2024-01-07' }, kpis: [], series: {}, byChannel: [] };
    mockFetch.mockResolvedValue({ ok: true, json: async () => payload });

    const { result } = renderHook(() =>
      useCampaignAnalytics('c1', '2024-01-01', '2024-01-07')
    );

    await waitFor(() => expect(result.current.data).toEqual(payload));
    expect(mockFetch).toHaveBeenCalledWith(
      '/campaigns/c1/analytics?from=2024-01-01&to=2024-01-07'
    );
  });

  it('omits the query string when no range is passed', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ series: {} }) });
    const { result } = renderHook(() => useCampaignAnalytics('c2'));
    await waitFor(() => expect(result.current.data).toBeTruthy());
    expect(mockFetch).toHaveBeenCalledWith('/campaigns/c2/analytics');
  });

  it('does not fetch when no campaignId is given', () => {
    renderHook(() => useCampaignAnalytics(undefined));
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('useOrgEntities posts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('pages through accepted limits instead of requesting the rejected 1000-row page', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          posts: [{ id: 'p1', content: 'First post', publishDate: '2026-01-01T00:00:00.000Z' }],
          hasMore: true,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          posts: [{ id: 'p2', content: 'Second post', publishDate: '2026-01-02T00:00:00.000Z' }],
          hasMore: false,
        }),
      });

    const { result } = renderHook(() => useOrgEntities('post'));

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(mockFetch.mock.calls.map((call) => call[0])).toEqual([
      '/posts/list?state=all&limit=100&page=0',
      '/posts/list?state=all&limit=100&page=1',
    ]);
    expect(result.current.data?.[0]).toMatchObject({ id: 'p1', name: 'First post' });
    expect(result.current.data?.[1]).toMatchObject({ id: 'p2', name: 'Second post' });
  });
});
