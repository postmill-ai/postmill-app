import { beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { ThreadsProvider } from './social.adapter';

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
});
