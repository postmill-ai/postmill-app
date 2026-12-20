import { beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { InstagramProvider } from './social.adapter';

describe('InstagramProvider analytics daily attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests total-value metrics as one-day windows and dates each point by its day', async () => {
    const provider = new InstagramProvider();
    const yesterday = dayjs().subtract(1, 'day').startOf('day');
    const today = dayjs().startOf('day');

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('metric=follower_count,reach')) {
        return {
          json: async () => ({ data: [] }),
        } as any;
      }

      const since = Number(new URL(url).searchParams.get('since'));
      const day = dayjs.unix(since);
      const total = day.isSame(yesterday, 'day') ? 7 : 11;
      return {
        json: async () => ({
          data: [{ name: 'likes', total_value: { value: total } }],
        }),
      } as any;
    });
    (provider as any).fetch = fetchMock;

    const result = await provider.analytics('ig-1', 'token___user', 1);
    const likes = result.find((metric) => metric.label === 'Likes');

    expect(likes).toBeDefined();
    expect(likes!.data).toEqual([
      { total: '7', date: yesterday.format('YYYY-MM-DD') },
      { total: '11', date: today.format('YYYY-MM-DD') },
    ]);
    // One series request for follower_count/reach plus one total_value request
    // per day in the requested window.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
