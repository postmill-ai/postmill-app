import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('twitter-api-v2', () => ({ TwitterApi: vi.fn() }));

import { TwitterApi } from 'twitter-api-v2';
import dayjs from 'dayjs';
import { XProvider } from './social.adapter';

const MockedTwitterApi = vi.mocked(TwitterApi);

describe('XProvider analytics daily attribution', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.DISABLE_X_ANALYTICS;
  });

  it('stores a tweet lifetime total on its creation day and replaces it on later sweeps', async () => {
    const createdAt = dayjs().subtract(1, 'day').hour(12).toISOString();
    let impressions = 100;

    const client = {
      v2: {
        userTimeline: vi.fn().mockResolvedValue({
          data: {
            data: [{ id: 'tweet-1', created_at: createdAt }],
          },
          meta: {},
        }),
        tweets: vi.fn(async () => ({
          data: [
            {
              id: 'tweet-1',
              created_at: createdAt,
              public_metrics: {
                impression_count: impressions,
                bookmark_count: 0,
                like_count: 0,
                quote_count: 0,
                reply_count: 0,
                retweet_count: 0,
              },
            },
          ],
        })),
      },
    };
    MockedTwitterApi.mockImplementation(function () {
      return client as any;
    });

    const provider = new XProvider();
    const [first] = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });
    impressions = 150;
    const [second] = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    const expectedDate = dayjs(createdAt).format('YYYY-MM-DD');
    expect(first.label).toBe('IMPRESSION');
    expect(first.data).toHaveLength(8);
    expect(first.data.find((point) => point.date === expectedDate)).toEqual({
      total: '100',
      date: expectedDate,
    });
    expect(
      first.data
        .filter((point) => point.date !== expectedDate)
        .every((point) => point.total === '0')
    ).toBe(true);
    expect(second.data.find((point) => point.date === expectedDate)).toEqual({
      total: '150',
      date: expectedDate,
    });
  });

  it('starts the timeline window at the start of the oldest day', async () => {
    const userTimeline = vi.fn().mockResolvedValue({
      data: { data: [] },
      meta: {},
    });
    MockedTwitterApi.mockImplementation(function () {
      return { v2: { userTimeline } } as any;
    });

    const provider = new XProvider();
    await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(userTimeline.mock.calls[0][1].start_time).toBe(
      dayjs().subtract(7, 'day').startOf('day').format('YYYY-MM-DDTHH:mm:ssZ')
    );
  });

  it('emits zeroes for window days without posts', async () => {
    const createdAt = dayjs().subtract(1, 'day').hour(12).toISOString();
    const client = {
      v2: {
        userTimeline: vi.fn().mockResolvedValue({
          data: { data: [{ id: 'tweet-1', created_at: createdAt }] },
          meta: {},
        }),
        tweets: vi.fn(async () => ({
          data: [
            {
              id: 'tweet-1',
              created_at: createdAt,
              public_metrics: {
                impression_count: 100,
                bookmark_count: 0,
                like_count: 0,
                quote_count: 0,
                reply_count: 0,
                retweet_count: 0,
              },
            },
          ],
        })),
      },
    };
    MockedTwitterApi.mockImplementation(function () {
      return client as any;
    });

    const provider = new XProvider();
    const [impressions] = await provider.analytics(
      'user-1',
      'token:secret',
      1,
      {
        client_id: 'app-key',
        client_secret: 'app-secret',
        instanceUrl: 'https://example.com',
      }
    );

    expect(impressions.data).toEqual([
      { total: '100', date: dayjs(createdAt).format('YYYY-MM-DD') },
      { total: '0', date: dayjs().format('YYYY-MM-DD') },
    ]);
  });

  it('emits zeroes for every day when the window has no posts', async () => {
    MockedTwitterApi.mockImplementation(function () {
      return {
        v2: {
          userTimeline: vi.fn().mockResolvedValue({
            data: { data: [] },
            meta: {},
          }),
        },
      } as any;
    });

    const provider = new XProvider();
    const [impressions] = await provider.analytics(
      'user-1',
      'token:secret',
      1,
      {
        client_id: 'app-key',
        client_secret: 'app-secret',
        instanceUrl: 'https://example.com',
      }
    );

    expect(impressions.data).toEqual([
      { total: '0', date: dayjs().subtract(1, 'day').format('YYYY-MM-DD') },
      { total: '0', date: dayjs().format('YYYY-MM-DD') },
    ]);
  });
});
