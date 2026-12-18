import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { BlueskyProvider } from './social.adapter';

describe('BlueskyProvider.fetchComments', () => {
  it('treats a direct reply to the post as top-level and keeps reply-to-reply nesting', async () => {
    const provider = new BlueskyProvider();
    (provider as any).getAgent = vi.fn(async () => ({
      getPostThread: vi.fn(async () => ({
        data: {
          thread: {
            replies: [
              {
                post: {
                  uri: 'at://did:plc:me/app.bsky.feed.post/1',
                  record: {
                    text: 'direct reply',
                    reply: { parent: { uri: 'at://did:plc:me/app.bsky.feed.post/root' } },
                  },
                  author: { did: 'did:plc:them', handle: 'them.test' },
                  indexedAt: '2026-01-01T00:00:00.000Z',
                },
                replies: [
                  {
                    post: {
                      uri: 'at://did:plc:me/app.bsky.feed.post/2',
                      record: {
                        text: 'nested reply',
                        reply: { parent: { uri: 'at://did:plc:me/app.bsky.feed.post/1' } },
                      },
                      author: { did: 'did:plc:them', handle: 'them.test' },
                      indexedAt: '2026-01-01T00:01:00.000Z',
                    },
                  },
                ],
              },
            ],
          },
        },
      })),
    }));

    const result = await provider.fetchComments(
      'id',
      'token',
      'at://did:plc:me/app.bsky.feed.post/root',
      undefined,
      {} as any,
    );

    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBe(
      'at://did:plc:me/app.bsky.feed.post/1',
    );
  });
});
