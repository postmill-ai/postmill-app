import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';

const search = vi.hoisted(() => vi.fn());

vi.mock('twitter-api-v2', () => ({
  TwitterApi: vi.fn(function () {
    return { v2: { search } };
  }),
}));

import { XProvider } from './social.adapter';

describe('XProvider.fetchComments', () => {
  it('treats a direct reply to the post as top-level and keeps reply-to-reply nesting', async () => {
    search.mockResolvedValue({
      data: {
        data: [
          {
            id: 'r1',
            author_id: 'u1',
            text: 'direct reply',
            created_at: '2026-01-01T00:00:00.000Z',
            referenced_tweets: [{ type: 'replied_to', id: 'post-id' }],
          },
          {
            id: 'r2',
            author_id: 'u1',
            text: 'nested reply',
            created_at: '2026-01-01T00:01:00.000Z',
            referenced_tweets: [{ type: 'replied_to', id: 'r1' }],
          },
        ],
      },
      includes: {
        users: [{ id: 'u1', name: 'Ada', username: 'ada' }],
      },
    });

    const provider = new XProvider();
    const result = await provider.fetchComments(
      'user-1',
      'token:secret',
      'post-id',
      undefined,
      {} as any,
      { client_id: 'app-key', client_secret: 'app-secret' } as any,
    );

    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBe('r1');
  });
});
