import { describe, it, expect, vi } from 'vitest';
import { RedditProvider } from './social.adapter';

const makeProvider = (children: any[], capture?: (url: string) => void) => {
  const provider = new RedditProvider();
  (provider as any).fetch = vi.fn(async (url: string) => {
    capture?.(url);
    return {
      json: async () => ({ data: { children } }),
    } as any;
  });
  return provider;
};

const child = (data: Record<string, unknown>) => ({ kind: 't3', data });

const jsonResponse = (payload: unknown) =>
  ({ json: async () => payload } as any);

const t1 = (data: Record<string, unknown>) => ({ kind: 't1', data });

describe('RedditProvider.fetchComments', () => {
  it('returns replies nested deeper than the old depth cap', async () => {
    const deepChain = (level: number): any => {
      const node = t1({
        id: `c${level}`,
        parent_id: level === 1 ? 't3_post' : `t1_c${level - 1}`,
        author: `user${level}`,
        body: `comment ${level}`,
        created_utc: 1,
        replies: { data: { children: [] as any[] } },
      });
      if (level < 15) {
        node.data.replies.data.children = [deepChain(level + 1)];
      }
      return node;
    };

    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('/api/info')) {
        return jsonResponse({ data: { children: [{ data: { subreddit: 'test' } }] } });
      }
      return jsonResponse([
        {},
        { data: { children: [deepChain(1)], after: null } },
      ]);
    });

    const result = await provider.fetchComments('id', 'token', 'post-1', undefined, {} as any);

    expect(result.comments).toHaveLength(15);
    expect(result.comments.map((c) => c.platformCommentId)).toContain('c15');
    expect(result.complete).toBe(true);
  });

  it('expands "more" placeholders through /api/morechildren', async () => {
    const moreCalls: string[] = [];
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string, options?: any) => {
      if (url.includes('/api/info')) {
        return jsonResponse({ data: { children: [{ data: { subreddit: 'test' } }] } });
      }
      if (url.includes('/api/morechildren')) {
        const children = (options.body as URLSearchParams).get('children') || '';
        moreCalls.push(children);
        return jsonResponse({
          json: {
            data: {
              things: [
                t1({
                  id: 'hidden-1',
                  parent_id: 't1_root',
                  author: 'hidden',
                  body: 'hidden comment',
                  created_utc: 1,
                  replies: { data: { children: [] } },
                }),
              ],
            },
          },
        });
      }
      return jsonResponse([
        {},
        {
          data: {
            children: [
              t1({
                id: 'root',
                parent_id: 't3_post',
                author: 'root',
                body: 'root comment',
                created_utc: 1,
                replies: {
                  data: {
                    children: [
                      { kind: 'more', data: { children: ['hidden-1'], count: 1 } },
                    ],
                  },
                },
              }),
            ],
            after: null,
          },
        },
      ]);
    });

    const result = await provider.fetchComments('id', 'token', 'post-1', undefined, {} as any);

    expect(moreCalls).toEqual(['hidden-1']);
    expect(result.comments.map((c) => c.platformCommentId)).toEqual(
      expect.arrayContaining(['root', 'hidden-1'])
    );
    expect(result.complete).toBe(true);
  });

  it('marks the traversal incomplete when a more placeholder hides unlisted ids', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('/api/info')) {
        return jsonResponse({ data: { children: [{ data: { subreddit: 'test' } }] } });
      }
      if (url.includes('/api/morechildren')) {
        return jsonResponse({ json: { data: { things: [] } } });
      }
      return jsonResponse([
        {},
        {
          data: {
            children: [
              t1({
                id: 'root',
                parent_id: 't3_post',
                author: 'root',
                body: 'root',
                created_utc: 1,
                replies: {
                  data: {
                    children: [
                      { kind: 'more', data: { children: ['only-one'], count: 5 } },
                    ],
                  },
                },
              }),
            ],
            after: null,
          },
        },
      ]);
    });

    const result = await provider.fetchComments('id', 'token', 'post-1', undefined, {} as any);

    expect(result.complete).toBe(false);
  });

  it('marks the traversal incomplete when Reddit returns an id-less "continue this thread" stub', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('/api/info')) {
        return jsonResponse({ data: { children: [{ data: { subreddit: 'test' } }] } });
      }
      return jsonResponse([
        {},
        {
          data: {
            children: [
              t1({
                id: 'root',
                parent_id: 't3_post',
                author: 'root',
                body: 'root',
                created_utc: 1,
                replies: {
                  data: {
                    children: [
                      { kind: 'more', data: { id: '_', count: 0, children: [] } },
                    ],
                  },
                },
              }),
            ],
            after: null,
          },
        },
      ]);
    });

    const result = await provider.fetchComments('id', 'token', 'post-1', undefined, {} as any);

    expect(result.complete).toBe(false);
  });

  it('marks the traversal incomplete when morechildren returns an error payload', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.includes('/api/info')) {
        return jsonResponse({ data: { children: [{ data: { subreddit: 'test' } }] } });
      }
      if (url.includes('/api/morechildren')) {
        return jsonResponse({ json: { errors: [['RATELIMIT', 'try again', 'ratelimit']] } });
      }
      return jsonResponse([
        {},
        {
          data: {
            children: [
              t1({
                id: 'root',
                parent_id: 't3_post',
                author: 'root',
                body: 'root',
                created_utc: 1,
                replies: {
                  data: {
                    children: [
                      { kind: 'more', data: { children: ['hidden-1'], count: 1 } },
                    ],
                  },
                },
              }),
            ],
            after: null,
          },
        },
      ]);
    });

    const result = await provider.fetchComments('id', 'token', 'post-1', undefined, {} as any);

    expect(result.complete).toBe(false);
  });
});

describe('RedditProvider.postAnalytics', () => {
  it('aggregates all children of a multi-subreddit post (sum score/comments, average ratio)', async () => {
    let calledUrl = '';
    const provider = makeProvider(
      [
        child({ score: 300, upvote_ratio: 0.9, num_comments: 10 }),
        child({ score: 200, upvote_ratio: 0.8, num_comments: 5 }),
      ],
      (url) => (calledUrl = url)
    );

    const result = await provider.postAnalytics('int', 'token', 't3_aaa,bbb', 0);

    // Per-id t3_ prefixing: already-prefixed kept, bare id prefixed.
    expect(calledUrl).toContain('id=t3_aaa,t3_bbb');

    const byLabel = Object.fromEntries(
      result.map((r) => [r.label, r.data[0].total])
    );
    expect(byLabel['Score']).toBe('500');
    expect(byLabel['Comments']).toBe('15');
    expect(byLabel['Upvote Ratio']).toBe('0.85');
  });

  it('handles a single-child post identically to before', async () => {
    const provider = makeProvider([
      child({ score: 42, upvote_ratio: 0.95, num_comments: 3 }),
    ]);

    const result = await provider.postAnalytics('int', 'token', 't3_solo', 0);
    const byLabel = Object.fromEntries(
      result.map((r) => [r.label, r.data[0].total])
    );
    expect(byLabel['Score']).toBe('42');
    expect(byLabel['Comments']).toBe('3');
    expect(byLabel['Upvote Ratio']).toBe('0.95');
  });

  it('returns [] when no children are present', async () => {
    const provider = makeProvider([]);
    const result = await provider.postAnalytics('int', 'token', 't3_none', 0);
    expect(result).toEqual([]);
  });
});
