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
    expect(first.data).toEqual([{ total: '100', date: expectedDate }]);
    expect(second.data).toEqual([{ total: '150', date: expectedDate }]);
  });
});
