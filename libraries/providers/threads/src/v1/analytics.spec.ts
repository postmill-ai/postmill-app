import { beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import {
  THREADS_ANALYTICS_MAX_WINDOW_DAYS,
  ThreadsProvider,
} from './social.adapter';

class MockRefreshTokenError extends Error {}

describe('ThreadsProvider analytics daily attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests total-value metrics as one-day windows and dates each point by its day', async () => {
    const provider = new ThreadsProvider();
    const yesterday = dayjs().subtract(1, 'day').startOf('day');
    const today = dayjs().startOf('day');

    const fetchMock = vi.fn(async (url: string) => {
      const since = Number(new URL(url).searchParams.get('since'));
      const day = dayjs.unix(since);
      return {
        json: async () => ({
          data: [
            {
              name: 'views',
              total_value: {
                value: day.isSame(yesterday, 'day') ? 7 : 11,
              },
            },
          ],
        }),
      } as any;
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('threads-1', 'token', 1);
    const views = result.find((metric) => metric.label === 'Views');

    expect(views).toBeDefined();
    expect(views!.data).toEqual([
      { total: '7', date: yesterday.format('YYYY-MM-DD') },
      { total: '11', date: today.format('YYYY-MM-DD') },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('advertises a bounded analytics window and caps large requests', async () => {
    const provider = new ThreadsProvider();
    expect(provider.analyticsMaxWindowDays).toBe(
      THREADS_ANALYTICS_MAX_WINDOW_DAYS
    );

    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      return { json: async () => ({ data: [] }) } as any;
    });
    (provider as any).fetch = fetchMock;

    await provider.analytics('threads-1', 'token', 400);

    // One request per day, today inclusive, capped at the max window.
    expect(urls).toHaveLength(THREADS_ANALYTICS_MAX_WINDOW_DAYS + 1);
    const firstSince = dayjs.unix(
      Number(new URL(urls[0]).searchParams.get('since'))
    );
    const lastSince = dayjs.unix(
      Number(new URL(urls[urls.length - 1]).searchParams.get('since'))
    );
    expect(firstSince.isSame(dayjs().subtract(THREADS_ANALYTICS_MAX_WINDOW_DAYS, 'day'), 'day')).toBe(true);
    expect(lastSince.isSame(dayjs(), 'day')).toBe(true);
  });

  it('shifts offset windows backward from today', async () => {
    const provider = new ThreadsProvider();
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      return { json: async () => ({ data: [] }) } as any;
    });
    (provider as any).fetch = fetchMock;

    await provider.analytics('threads-1', 'token', 30, undefined, {
      offsetDays: 30,
    });

    expect(urls).toHaveLength(31);
    const firstSince = dayjs.unix(
      Number(new URL(urls[0]).searchParams.get('since'))
    );
    const lastSince = dayjs.unix(
      Number(new URL(urls[urls.length - 1]).searchParams.get('since'))
    );
    expect(firstSince.isSame(dayjs().subtract(60, 'day'), 'day')).toBe(true);
    expect(lastSince.isSame(dayjs().subtract(30, 'day'), 'day')).toBe(true);
  });

  it('returns partial analytics results when a day request fails non-auth', async () => {
    const provider = new ThreadsProvider();
    const firstDay = dayjs().subtract(3, 'day').startOf('day');
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          json: async () => ({
            data: [{ name: 'likes', total_value: { value: 5 } }],
          }),
        } as any;
      }
      throw new Error('temporary upstream failure');
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('threads-1', 'token', 3);

    expect(result.find((entry) => entry.label === 'Likes')?.data).toEqual([
      { total: '5', date: firstDay.format('YYYY-MM-DD') },
    ]);
    // Stopped after the failed day instead of hammering the rest of the window.
    expect(calls).toBe(2);
  });

  it('propagates refresh-token errors instead of returning partial results', async () => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: vi.fn(),
      RefreshTokenError: MockRefreshTokenError,
      BadBodyError: class extends Error {},
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    } as any);

    const provider = new ThreadsProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new MockRefreshTokenError('Threads access token expired');
    });

    await expect(
      provider.analytics('threads-1', 'token', 1)
    ).rejects.toBeInstanceOf(MockRefreshTokenError);
  });

  it('redacts the access token from analytics failure warnings', async () => {
    const provider = new ThreadsProvider();
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);
    (provider as any).fetch = vi.fn(async (url: string) => {
      throw new Error(`transport failed: ${url}`);
    });

    const result = await provider.analytics('threads-1', 'SECRET_TOKEN', 1);

    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Threads analytics daily request failed',
      expect.objectContaining({ integrationId: 'threads-1' })
    );
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('SECRET_TOKEN');
    expect(logged).toContain('[REDACTED]');
    warn.mockRestore();
  });
});
