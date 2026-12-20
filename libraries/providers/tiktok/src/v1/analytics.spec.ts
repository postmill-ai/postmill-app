import { beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn(async () => undefined),
}));
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: vi.fn(async () => Buffer.from([1, 2, 3, 4])),
}));
vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, safeFetch: vi.fn() };
});

import { TiktokProvider } from './social.adapter';

describe('TiktokProvider analytics daily attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('paginates past 20 videos and attributes each video lifetime total to its creation day', async () => {
    const provider = new TiktokProvider();
    const yesterday = dayjs().subtract(1, 'day').startOf('day');
    const today = dayjs().startOf('day');
    const yesterdayVideos = Array.from({ length: 20 }, (_, i) => ({
      id: `v${i}`,
      create_time: String(yesterday.add(12, 'hour').unix()),
      like_count: 1,
      comment_count: 2,
      share_count: 3,
      view_count: 4,
    }));
    const todayVideo = {
      id: 'v20',
      create_time: String(today.add(12, 'hour').unix()),
      like_count: 5,
      comment_count: 6,
      share_count: 7,
      view_count: 8,
    };
    const byId = new Map(
      [...yesterdayVideos, todayVideo].map((video) => [video.id, video]),
    );
    let listCalls = 0;
    let queryCalls = 0;

    const fetchMock = vi.fn(async (url: string, init?: any) => {
      if (url.includes('/user/info/')) {
        return {
          json: async () => ({
            data: { user: { follower_count: 100, likes_count: 500 } },
          }),
        } as any;
      }
      if (url.includes('/video/list/')) {
        listCalls++;
        return {
          json: async () =>
            listCalls === 1
              ? {
                  data: {
                    videos: yesterdayVideos.map((v) => ({
                      id: v.id,
                      create_time: v.create_time,
                    })),
                    cursor: 'next-page',
                    has_more: true,
                  },
                }
              : {
                  data: {
                    videos: [
                      {
                        id: todayVideo.id,
                        create_time: todayVideo.create_time,
                      },
                    ],
                    has_more: false,
                  },
                },
        } as any;
      }
      if (url.includes('/video/query/')) {
        queryCalls++;
        const body = JSON.parse(init.body);
        return {
          json: async () => ({
            data: {
              videos: body.filters.video_ids.map((id: string) => byId.get(id)),
            },
          }),
        } as any;
      }
      throw new Error(`unexpected URL ${url}`);
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('user-1', 'token', 1);
    const views = result.find((metric) => metric.label === 'Views');

    expect(listCalls).toBe(2);
    expect(queryCalls).toBe(2);
    expect(views).toBeDefined();
    expect(views!.data).toEqual([
      { total: '80', date: yesterday.format('YYYY-MM-DD') },
      { total: '8', date: today.format('YYYY-MM-DD') },
    ]);
  });

  it('emits zeroes for window days without videos', async () => {
    const provider = new TiktokProvider();
    const today = dayjs().startOf('day');
    const video = {
      id: 'v1',
      create_time: String(today.add(12, 'hour').unix()),
      like_count: 5,
      comment_count: 6,
      share_count: 7,
      view_count: 8,
    };

    const fetchMock = vi.fn(async (url: string, init?: any) => {
      if (url.includes('/user/info/')) {
        return {
          json: async () => ({ data: { user: {} } }),
        } as any;
      }
      if (url.includes('/video/list/')) {
        return {
          json: async () => ({
            data: {
              videos: [{ id: video.id, create_time: video.create_time }],
              has_more: false,
            },
          }),
        } as any;
      }
      if (url.includes('/video/query/')) {
        JSON.parse(init.body);
        return {
          json: async () => ({ data: { videos: [video] } }),
        } as any;
      }
      throw new Error(`unexpected URL ${url}`);
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('user-1', 'token', 2);
    const views = result.find((metric) => metric.label === 'Views');

    expect(views!.data).toEqual([
      { total: '0', date: dayjs().subtract(2, 'day').format('YYYY-MM-DD') },
      { total: '0', date: dayjs().subtract(1, 'day').format('YYYY-MM-DD') },
      { total: '8', date: today.format('YYYY-MM-DD') },
    ]);
  });

  it('returns an incomplete outcome when another page remains after the 50-page cap', async () => {
    const provider = new TiktokProvider();
    const today = dayjs().startOf('day');
    const video = {
      id: 'v1',
      create_time: String(today.add(12, 'hour').unix()),
      like_count: 5,
      comment_count: 6,
      share_count: 7,
      view_count: 8,
    };
    let listCalls = 0;

    const fetchMock = vi.fn(async (url: string, init?: any) => {
      if (url.includes('/user/info/')) {
        return {
          json: async () => ({ data: { user: { follower_count: 100 } } }),
        } as any;
      }
      if (url.includes('/video/list/')) {
        listCalls++;
        return {
          json: async () => ({
            data: {
              videos: [{ id: video.id, create_time: video.create_time }],
              cursor: `cursor-${listCalls}`,
              has_more: true,
            },
          }),
        } as any;
      }
      if (url.includes('/video/query/')) {
        const body = JSON.parse(init.body);
        return {
          json: async () => ({
            data: {
              videos: body.filters.video_ids.map(() => video),
            },
          }),
        } as any;
      }
      throw new Error(`unexpected URL ${url}`);
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('user-1', 'token', 1);

    expect(listCalls).toBe(50);
    expect(result.complete).toBe(false);
    expect(result.incompleteReason).toContain('50');
    expect(result).toHaveLength(0);
  });

  it('returns a complete window when the 50th page has no next page', async () => {
    const provider = new TiktokProvider();
    const today = dayjs().startOf('day');
    const video = {
      id: 'v1',
      create_time: String(today.add(12, 'hour').unix()),
      like_count: 5,
      comment_count: 6,
      share_count: 7,
      view_count: 8,
    };
    let listCalls = 0;

    const fetchMock = vi.fn(async (url: string, init?: any) => {
      if (url.includes('/user/info/')) {
        return {
          json: async () => ({ data: { user: {} } }),
        } as any;
      }
      if (url.includes('/video/list/')) {
        listCalls++;
        return {
          json: async () => ({
            data: {
              videos: [{ id: video.id, create_time: video.create_time }],
              cursor: listCalls < 50 ? `cursor-${listCalls}` : undefined,
              has_more: listCalls < 50,
            },
          }),
        } as any;
      }
      if (url.includes('/video/query/')) {
        const body = JSON.parse(init.body);
        return {
          json: async () => ({
            data: {
              videos: body.filters.video_ids.map(() => video),
            },
          }),
        } as any;
      }
      throw new Error(`unexpected URL ${url}`);
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('user-1', 'token', 1);

    expect(listCalls).toBe(50);
    expect(result.complete).not.toBe(false);
    expect(result.find((metric) => metric.label === 'Views')).toBeDefined();
  });
});
