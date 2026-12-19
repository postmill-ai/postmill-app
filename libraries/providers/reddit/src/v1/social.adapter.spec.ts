import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn(async () => {}),
}));

const { FakeWebSocket, sockets } = vi.hoisted(() => {
  const sockets: any[] = [];
  class FakeWebSocket {
    handlers: Record<string, (...args: any[]) => void> = {};
    close = vi.fn();
    constructor(public url: string) {
      sockets.push(this);
    }
    on(event: string, handler: (...args: any[]) => void) {
      this.handlers[event] = handler;
      return this;
    }
    emit(event: string, ...args: any[]) {
      this.handlers[event]?.(...args);
    }
  }
  return { FakeWebSocket, sockets };
});

vi.mock('ws', () => ({ default: FakeWebSocket }));

import {
  SocialCommentAmbiguousError,
  SocialCommentPartialError,
  SocialPostPartialError,
  SocialRateLimitError,
  setSocialFetchPorts,
} from '@postmill-ai/provider-kernel';
import { RedditProvider } from './social.adapter';

class NonRetriableBadBodyError extends Error {
  override name = 'BadBodyError';
  constructor(
    _identifier: string,
    _json: string,
    _body: unknown,
    message = '',
    public status?: number
  ) {
    super(message);
  }
}

class NonRetriableRefreshTokenError extends Error {
  override name = 'RefreshTokenError';
  constructor(
    _identifier: string,
    _json: string,
    _body: unknown,
    message = ''
  ) {
    super(message);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function setupPorts(undiciFetch: (url: string) => Promise<Response>) {
  setSocialFetchPorts({
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async () => true,
    undiciFetch: undiciFetch as any,
    RefreshTokenError: NonRetriableRefreshTokenError,
    BadBodyError: NonRetriableBadBodyError,
    timer: vi.fn(async () => {}),
    sharp: undefined as any,
    readOrFetch: vi.fn(async () => Buffer.from('')),
    safeFetch: vi.fn() as any,
  } as any);
}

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
  it('aggregates all children of a multi-subreddit post (sum score/comments, average ratio in percent)', async () => {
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
    expect(byLabel['Upvote Ratio']).toBe('85');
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
    // 0.95 (fraction) → 95 (percent), matching the percent KPI formatters.
    expect(byLabel['Upvote Ratio']).toBe('95');
  });

  it('returns [] when no children are present', async () => {
    const provider = makeProvider([]);
    const result = await provider.postAnalytics('int', 'token', 't3_none', 0);
    expect(result).toEqual([]);
  });
});

describe('RedditProvider.post — multiple subreddits in one call', () => {
  const details = [
    {
      id: 'post-1',
      message: 'hello',
      media: [],
      settings: {
        subreddit: [
          { value: { type: 'self', title: 'one', subreddit: '/r/one' } },
          { value: { type: 'self', title: 'two', subreddit: '/r/two' } },
        ],
      },
    },
  ] as any;

  it('does not let a throttled later submit become retriable', async () => {
    let submits = 0;
    setupPorts(async (url) => {
      if (url.includes('/api/submit')) {
        submits += 1;
        if (submits === 1) {
          return jsonResponse({
            json: {
              data: {
                id: 'aaa',
                name: 't3_aaa',
                url: 'https://redd.it/aaa',
              },
            },
          });
        }
        return jsonResponse(
          {
            error: { code: 4, message: 'Application request limit reached' },
          },
          400
        );
      }
      return jsonResponse({});
    });

    const provider = new RedditProvider();
    const error = await provider
      .post('post-1', 'token', details)
      .catch((err) => err);

    // The first subreddit submits once; the second's four attempts are the
    // only retries.
    expect(submits).toBe(5);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
  });
});

describe('RedditProvider.post — 200 responses with json.errors', () => {
  const details = (subreddits: string[]) =>
    [
      {
        id: 'post-1',
        message: 'hello',
        media: [],
        settings: {
          subreddit: subreddits.map((name) => ({
            value: { type: 'self', title: name, subreddit: `/r/${name}` },
          })),
        },
      },
    ] as any;

  it('maps a first-submit RATELIMIT body to a retriable rate-limit error', async () => {
    let submits = 0;
    setupPorts(async (url) => {
      if (url.includes('/api/submit')) {
        submits += 1;
        return jsonResponse({
          json: {
            errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
          },
        });
      }
      return jsonResponse({});
    });

    const error = await new RedditProvider()
      .post('post-1', 'token', details(['one']))
      .catch((err) => err);

    expect(submits).toBe(1);
    expect(error).toBeInstanceOf(SocialRateLimitError);
  });

  it('does not resubmit the first subreddit when a later one is ratelimited', async () => {
    let submits = 0;
    setupPorts(async (url) => {
      if (url.includes('/api/submit')) {
        submits += 1;
        if (submits === 1) {
          return jsonResponse({
            json: {
              data: { id: 'aaa', name: 't3_aaa', url: 'https://redd.it/aaa' },
            },
          });
        }
        return jsonResponse({
          json: {
            errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
          },
        });
      }
      return jsonResponse({});
    });

    const error = await new RedditProvider()
      .post('post-1', 'token', details(['one', 'two']))
      .catch((err) => err);

    expect(submits).toBe(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
  });
});

describe('RedditProvider.fetchComments', () => {
  const commentChild = (id: string, parentId: string) => ({
    kind: 't1',
    data: {
      id,
      parent_id: parentId,
      author: 'alice',
      body: `${id} body`,
      created_utc: 1,
      score: 1,
      replies: { data: { children: [] } },
    },
  });

  const listing = (children: any[], after: string | null = null) => [
    {},
    { data: { children, after } },
  ];

  const postChild = (id: string, subreddit: string) => ({
    kind: 't3',
    data: { id, subreddit },
  });

  const providerWith = (
    handler: (url: string) => any
  ): RedditProvider => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async (url: string) => ({
      json: async () => handler(url),
    }));
    return provider;
  };

  it('reads comments from every subreddit post, never a joined id', async () => {
    const urls: string[] = [];
    const provider = providerWith((url) => {
      urls.push(url);
      if (url.includes('/api/info')) {
        return {
          data: {
            children: [postChild('aaa', 'one'), postChild('bbb', 'two')],
          },
        };
      }
      if (url.includes('/r/one/comments/aaa')) {
        return listing([commentChild('c1', 't3_aaa')]);
      }
      if (url.includes('/r/two/comments/bbb')) {
        return listing([commentChild('c2', 't3_bbb')]);
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const result = await provider.fetchComments(
      'int',
      'token',
      'aaa,bbb',
      undefined,
      {} as any
    );

    expect(urls[0]).toBe(
      'https://oauth.reddit.com/api/info?id=t3_aaa,t3_bbb'
    );
    expect(urls.some((url) => url.includes('/comments/aaa,bbb'))).toBe(false);
    expect(urls.some((url) => url.includes('/r/one/comments/aaa'))).toBe(true);
    expect(urls.some((url) => url.includes('/r/two/comments/bbb'))).toBe(true);
    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      'c1',
      'c2',
    ]);
    expect(result.nextCursor).toBeUndefined();
  });

  it('paginates each subreddit post independently', async () => {
    const urls: string[] = [];
    let page = 1;
    const provider = providerWith((url) => {
      urls.push(url);
      if (url.includes('/api/info')) {
        return {
          data: {
            children: [postChild('aaa', 'one'), postChild('bbb', 'two')],
          },
        };
      }
      if (url.includes('/r/one/comments/aaa')) {
        return page === 1
          ? listing([commentChild('c1', 't3_aaa')], 'a1')
          : listing([commentChild('c3', 't3_aaa')]);
      }
      if (url.includes('/r/two/comments/bbb')) {
        return page === 1
          ? listing([commentChild('c2', 't3_bbb')], 'b1')
          : listing([commentChild('c4', 't3_bbb')]);
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const first = await provider.fetchComments(
      'int',
      'token',
      'aaa,bbb',
      undefined,
      {} as any
    );
    expect(first.comments.map((c) => c.platformCommentId)).toEqual([
      'c1',
      'c2',
    ]);
    expect(JSON.parse(first.nextCursor as string)).toEqual({
      aaa: 'a1',
      bbb: 'b1',
    });

    page = 2;
    const second = await provider.fetchComments(
      'int',
      'token',
      'aaa,bbb',
      first.nextCursor,
      {} as any
    );

    expect(urls.some((url) => url.includes('after=a1'))).toBe(true);
    expect(urls.some((url) => url.includes('after=b1'))).toBe(true);
    expect(second.comments.map((c) => c.platformCommentId)).toEqual([
      'c3',
      'c4',
    ]);
    expect(second.nextCursor).toBeUndefined();
  });

  it('keeps the live post comments and marks the lookup incomplete when one of two requested ids has no metadata', async () => {
    const urls: string[] = [];
    const provider = providerWith((url) => {
      urls.push(url);
      if (url.includes('/api/info')) {
        return { data: { children: [postChild('aaa', 'one')] } };
      }
      if (url.includes('/r/one/comments/aaa')) {
        return listing([commentChild('c1', 't3_aaa')]);
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const result = await provider.fetchComments(
      'int',
      'token',
      'aaa,bbb',
      undefined,
      {} as any
    );

    expect(urls[0]).toBe(
      'https://oauth.reddit.com/api/info?id=t3_aaa,t3_bbb'
    );
    expect(urls.some((url) => url.includes('/comments/bbb'))).toBe(false);
    expect(result.comments.map((c) => c.platformCommentId)).toEqual(['c1']);
    // Missing metadata for bbb must disable deletion reconciliation rather
    // than treating its stored comments as deleted.
    expect(result.complete).toBe(false);
  });

  it('throws when no post id resolves on the first page', async () => {
    const provider = providerWith(() => ({ data: { children: [] } }));

    await expect(
      provider.fetchComments('int', 'token', 'aaa,bbb', undefined, {} as any)
    ).rejects.toThrow('Reddit post metadata response is malformed');
  });

  it('throws when a later page lookup resolves no post', async () => {
    const provider = providerWith(() => ({ data: { children: [] } }));

    await expect(
      provider.fetchComments(
        'int',
        'token',
        'aaa,bbb',
        JSON.stringify({ aaa: 'a1' }),
        {} as any
      )
    ).rejects.toThrow('Reddit post metadata response is malformed');
  });
});

describe('RedditProvider.post — submit websocket', () => {
  const details = [
    {
      id: 'post-1',
      message: 'hello',
      media: [],
      settings: {
        subreddit: [
          { value: { type: 'self', title: 'one', subreddit: '/r/one' } },
        ],
      },
    },
  ] as any;

  const mockWebsocketSubmit = () =>
    setupPorts(async (url) => {
      if (url.includes('/api/submit')) {
        return jsonResponse({
          json: { data: { websocket_url: 'wss://reddit.test/submit' } },
        });
      }
      return jsonResponse({});
    });

  beforeEach(() => {
    sockets.length = 0;
    vi.useRealTimers();
  });

  const mockSubmitWithSubmittedLookup = (
    submittedChildren: any[],
    urls: string[] = []
  ) =>
    setupPorts(async (url) => {
      urls.push(url);
      if (url.includes('/api/submit')) {
        return jsonResponse({
          json: { data: { websocket_url: 'wss://reddit.test/submit' } },
        });
      }
      if (url.includes('/api/v1/me')) {
        return jsonResponse({ name: 'alice' });
      }
      if (url.includes('/user/alice/submitted')) {
        return jsonResponse({ data: { children: submittedChildren } });
      }
      return jsonResponse({});
    });

  it('resolves with the fallback when the socket never sends a message', async () => {
    mockWebsocketSubmit();
    vi.useFakeTimers();
    try {
      const promise = new RedditProvider().post('post-1', 'token', details);

      await vi.advanceTimersByTimeAsync(30_000);
      const [response] = await promise;

      expect(sockets).toHaveLength(1);
      expect(sockets[0].url).toBe('wss://reddit.test/submit');
      expect(response.postId).toBe('');
      expect(response.releaseURL).toBe('');
      expect(response.status).toBe('outcome_unknown');
      expect(sockets[0].close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers the published id from the submitted listing when the socket stays silent', async () => {
    const urls: string[] = [];
    const submitTime = 1_766_150_400;
    mockSubmitWithSubmittedLookup(
      [
        child({
          id: 'older',
          title: 'one',
          subreddit: 'one',
          created_utc: submitTime - 3600,
          permalink: '/r/one/comments/older/a_title/',
        }),
        child({
          id: 'abc123',
          title: 'one',
          subreddit: 'one',
          created_utc: submitTime + 2,
          permalink: '/r/one/comments/abc123/a_title/',
        }),
        child({
          id: 'wrong-title',
          title: 'two',
          subreddit: 'one',
          created_utc: submitTime + 3,
          permalink: '/r/one/comments/wrong-title/a_title/',
        }),
        child({
          id: 'wrong-subreddit',
          title: 'one',
          subreddit: 'two',
          created_utc: submitTime + 4,
          permalink: '/r/two/comments/wrong-subreddit/a_title/',
        }),
      ],
      urls
    );
    vi.useFakeTimers();
    try {
      vi.setSystemTime(submitTime * 1000);
      const promise = new RedditProvider().post('post-1', 'token', details);

      await vi.advanceTimersByTimeAsync(30_000);
      const [response] = await promise;

      expect(urls.some((url) => url.includes('/user/alice/submitted'))).toBe(true);
      expect(response.postId).toBe('abc123');
      expect(response.releaseURL).toBe(
        'https://www.reddit.com/r/one/comments/abc123/a_title/'
      );
      expect(response.status).toBe('published');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an older same-title same-subreddit post and reports outcome_unknown', async () => {
    const submitTime = 1_766_150_400;
    mockSubmitWithSubmittedLookup([
      child({
        id: 'previous-post',
        title: 'one',
        subreddit: 'one',
        created_utc: submitTime - 3600,
        permalink: '/r/one/comments/previous-post/a_title/',
      }),
    ]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(submitTime * 1000);
      const promise = new RedditProvider().post('post-1', 'token', details);

      await vi.advanceTimersByTimeAsync(30_000);
      const [response] = await promise;

      expect(response.status).toBe('outcome_unknown');
      expect(response.postId).toBe('');
      expect(response.releaseURL).toBe('');
      expect(response.error).toContain('Publish outcome unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports outcome_unknown when the submitted-listing lookup finds no match', async () => {
    const submitTime = 1_766_150_400;
    mockSubmitWithSubmittedLookup([
      child({
        id: 'other',
        title: 'unrelated title',
        subreddit: 'one',
        created_utc: submitTime + 2,
        permalink: '/r/one/comments/other/a_title/',
      }),
      child({
        id: 'wrong-subreddit',
        title: 'one',
        subreddit: 'two',
        created_utc: submitTime + 3,
        permalink: '/r/two/comments/wrong-subreddit/a_title/',
      }),
    ]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(submitTime * 1000);
      const promise = new RedditProvider().post('post-1', 'token', details);

      await vi.advanceTimersByTimeAsync(30_000);
      const [response] = await promise;

      expect(response.status).toBe('outcome_unknown');
      expect(response.postId).toBe('');
      expect(response.releaseURL).toBe('');
      expect(response.error).toContain('Publish outcome unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports outcome_unknown without throwing when the submitted lookup fails', async () => {
    const provider = new RedditProvider();
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => {});
    setupPorts(async (url) => {
      if (url.includes('/api/submit')) {
        return jsonResponse({
          json: { data: { websocket_url: 'wss://reddit.test/submit' } },
        });
      }
      if (url.includes('/api/v1/me')) {
        throw new Error('lookup unavailable https://oauth.reddit.com/?token=secret');
      }
      return jsonResponse({});
    });

    const promise = provider.post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].emit('close');
    const [response] = await promise;

    expect(response.status).toBe('outcome_unknown');
    expect(response.postId).toBe('');
    expect(response.releaseURL).toBe('');
  });

  it('resolves with the fallback without throwing when the socket errors', async () => {
    mockWebsocketSubmit();
    const provider = new RedditProvider();
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => {});

    const promise = provider.post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0].emit('error', new Error('boom'));
    const [response] = await promise;

    expect(response.postId).toBe('');
    expect(response.releaseURL).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('errored: boom'));
    expect(sockets[0].close).toHaveBeenCalled();
  });

  it('resolves with the fallback when the socket closes without a redirect', async () => {
    mockWebsocketSubmit();
    const provider = new RedditProvider();
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => {});

    const promise = provider.post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0].emit('close');
    const [response] = await promise;

    expect(response.postId).toBe('');
    expect(response.releaseURL).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('closed'));
  });

  it('rejects with the non-retriable BadBody when Reddit reports a failed post', async () => {
    mockWebsocketSubmit();

    const promise = new RedditProvider().post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // PRAW's fixture for this frame is `{"payload": {}, "type": "failed"}`.
    sockets[0].emit(
      'message',
      Buffer.from(JSON.stringify({ payload: {}, type: 'failed' }))
    );
    const error = await promise.catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('Reddit failed to process the post');
    expect(sockets[0].close).toHaveBeenCalled();
  });

  it('includes the reason when the failure frame carries one', async () => {
    mockWebsocketSubmit();

    const promise = new RedditProvider().post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0].emit(
      'message',
      Buffer.from(
        JSON.stringify({
          payload: { error: 'media file is corrupt' },
          type: 'failed',
        })
      )
    );
    const error = await promise.catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('media file is corrupt');
  });

  it('resolves with the post id when a redirect message arrives', async () => {
    mockWebsocketSubmit();
    const redirect =
      'https://www.reddit.com/r/test/comments/abc123/a_title/';

    const promise = new RedditProvider().post('post-1', 'token', details);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0].emit(
      'message',
      Buffer.from(JSON.stringify({ payload: { redirect } }))
    );
    const [response] = await promise;

    expect(response.postId).toBe('abc123');
    expect(response.releaseURL).toBe(redirect);
    expect(sockets[0].close).toHaveBeenCalled();
  });
});

describe('RedditProvider.uploadFileToReddit', () => {
  it('sends the real MIME type and filename for a media URL with a query string', async () => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: class extends Error {},
      timer: async () => undefined,
      sharp: (() => ({})) as any,
      readOrFetch: async () => Buffer.from('x'),
      safeFetch: (async (url: string) =>
        url.startsWith('https://host/')
          ? new Response(Buffer.from('png-bytes'))
          : new Response('<Location>https://reddit.test/asset</Location>')) as any,
    });

    const provider = new RedditProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return {
        json: async () => ({
          args: {
            action: '//reddit-uploaded-media.test/upload',
            fields: [{ name: 'key', value: 'abc' }],
          },
        }),
      } as any;
    });

    const location = await (provider as any).uploadFileToReddit(
      'token',
      'https://host/pic.png?x=1'
    );

    expect(form?.get('mimetype')).toBe('image/png');
    expect(form?.get('filepath')).toBe('pic.png');
    expect(location).toBe('https://reddit.test/asset');
  });
});
describe('RedditProvider.comment — 200 responses with json.errors', () => {
  const details = [
    {
      id: 'comment-1',
      message: 'a reply',
      settings: {},
    },
  ] as any;

  const mockComment = (body: unknown) =>
    setupPorts(async (url) => {
      if (url.includes('/api/comment')) {
        return jsonResponse(body);
      }
      return jsonResponse({});
    });

  const comment = (provider: RedditProvider) =>
    provider.comment(
      'int',
      't3_abc123',
      undefined,
      'token',
      details,
      undefined as any
    );

  it('returns the created comment on a success body', async () => {
    mockComment({
      json: {
        data: {
          things: [
            {
              data: {
                id: 'c1',
                permalink: '/r/test/comments/abc123/a_title/c1/',
              },
            },
          ],
        },
      },
    });

    const [response] = await comment(new RedditProvider());

    expect(response).toEqual({
      postId: 'c1',
      releaseURL: 'https://www.reddit.com/r/test/comments/abc123/a_title/c1/',
      id: 'comment-1',
      status: 'published',
    });
  });

  it('maps a RATELIMIT body to a retriable rate-limit error', async () => {
    mockComment({
      json: {
        errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
      },
    });

    const error = await comment(new RedditProvider()).catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
  });

  it('maps a permanent rejection to a non-retriable error with the platform message', async () => {
    mockComment({
      json: {
        errors: [['THREAD_LOCKED', 'The thread is locked', 'thread']],
      },
    });

    const error = await comment(new RedditProvider()).catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
    expect(error.message).toContain('The thread is locked');
  });
});

describe('RedditProvider.comment — multi-subreddit post ids', () => {
  const details = [
    {
      id: 'comment-1',
      message: 'a reply',
      settings: {},
    },
  ] as any;

  const comment = (provider: RedditProvider, postId: string) =>
    provider.comment(
      'int',
      postId,
      undefined,
      'token',
      details,
      undefined as any
    );

  const successBody = (n: number) => ({
    json: {
      data: {
        things: [
          {
            data: {
              id: `c${n}`,
              permalink: `/r/test/comments/${n}/a_title/c${n}/`,
            },
          },
        ],
      },
    },
  });

  it('comments under each subreddit post and joins the returned ids', async () => {
    const thingIds: string[] = [];
    let calls = 0;
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        calls += 1;
        thingIds.push(new URLSearchParams(init.body).get('thing_id') as string);
        return jsonResponse(successBody(calls));
      }
      return jsonResponse({});
    });

    const [response] = await comment(new RedditProvider(), 'aaa,bbb');

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
    expect(thingIds).not.toContain('t3_aaa,bbb');
    expect(response.postId).toBe('c1,c2');
    expect(response.releaseURL).toBe(
      'https://www.reddit.com/r/test/comments/1/a_title/c1/,https://www.reddit.com/r/test/comments/2/a_title/c2/'
    );
  });

  it('keeps already-prefixed ids intact', async () => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        thingIds.push(new URLSearchParams(init.body).get('thing_id') as string);
        return jsonResponse(successBody(thingIds.length));
      }
      return jsonResponse({});
    });

    await comment(new RedditProvider(), 't3_aaa,t3_bbb');

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
  });

  it('rejects an empty post id instead of reporting an unwritten comment as published', async () => {
    let commentCalls = 0;
    setupPorts(async (url) => {
      if (url.includes('/api/comment')) {
        commentCalls += 1;
      }
      return jsonResponse(successBody(1));
    });

    const error = await comment(new RedditProvider(), '').catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('did not return the post id');
    expect(commentCalls).toBe(0);
  });

  it('does not repeat the first comment when a later subreddit is ratelimited', async () => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        thingIds.push(new URLSearchParams(init.body).get('thing_id') as string);
        if (thingIds.length === 1) {
          return jsonResponse(successBody(1));
        }
        return jsonResponse({
          json: {
            errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
          },
        });
      }
      return jsonResponse({});
    });

    const error = await comment(new RedditProvider(), 'aaa,bbb').catch(
      (err) => err
    );

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
    expect(error).toBeInstanceOf(SocialPostPartialError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
    expect(error.responses).toEqual([
      expect.objectContaining({ postId: 'c1' }),
    ]);
    expect(error.totalTargets).toBe(2);
    expect(error.message).toContain('later one failed');
    expect(error.message).toContain('1 of 2');
  });
});

describe('RedditProvider.comment — thread replies', () => {
  const details = [
    {
      id: 'comment-1',
      message: 'a reply',
      settings: {},
    },
  ] as any;

  const comment = (
    provider: RedditProvider,
    postId: string,
    lastCommentId?: string
  ) =>
    provider.comment(
      'int',
      postId,
      lastCommentId,
      'token',
      details,
      undefined as any
    );

  const successBody = (n: number) => ({
    json: {
      data: {
        things: [
          {
            data: {
              id: `c${n}`,
              permalink: `/r/test/comments/${n}/a_title/c${n}/`,
            },
          },
        ],
      },
    },
  });

  const captureThingIds = (bodies?: unknown[]) => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        thingIds.push(new URLSearchParams(init.body).get('thing_id') as string);
        return jsonResponse(bodies?.[thingIds.length - 1] ?? successBody(thingIds.length));
      }
      return jsonResponse({});
    });
    return thingIds;
  };

  it('replies to the previous comment', async () => {
    const thingIds = captureThingIds();

    await comment(new RedditProvider(), 't3_abc123', 'c1');

    expect(thingIds).toEqual(['t1_c1']);
  });

  it('pairs each subreddit with its previous comment', async () => {
    const thingIds = captureThingIds();

    await comment(new RedditProvider(), 'aaa,bbb', 'c1,c2');

    expect(thingIds).toEqual(['t1_c1', 't1_c2']);
  });

  it('falls back to each root post when the ids do not line up', async () => {
    const thingIds = captureThingIds();

    await comment(new RedditProvider(), 'aaa,bbb', 'c1');

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
  });

  it('fences a later reply when the first subreddit reply lands', async () => {
    const thingIds = captureThingIds([
      successBody(1),
      {
        json: {
          errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
        },
      },
    ]);

    const error = await comment(
      new RedditProvider(),
      'aaa,bbb',
      'c1,c2'
    ).catch((err) => err);

    expect(thingIds).toEqual(['t1_c1', 't1_c2']);
    expect(error).toBeInstanceOf(SocialPostPartialError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
    expect(error.responses).toEqual([
      expect.objectContaining({ postId: 'c1' }),
    ]);
    expect(error.totalTargets).toBe(2);
  });
});
describe('RedditProvider.createComment', () => {
  const successBody = (n: number) => ({
    json: {
      data: {
        things: [
          {
            data: {
              id: `c${n}`,
              author: `user${n}`,
              created_utc: 1000 + n,
            },
          },
        ],
      },
    },
  });

  it('comments on the link post (t3_) instead of a comment (t1_)', async () => {
    const provider = new RedditProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => successBody(1),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.createComment(
      'id',
      'token',
      'abc123',
      'hello',
      {} as any,
    );

    const body = fetchMock.mock.calls[0][1].body as URLSearchParams;
    expect(body.get('thing_id')).toBe('t3_abc123');
    expect(body.get('text')).toBe('hello');
    expect(result).toHaveLength(1);
    expect(result[0].platformCommentId).toBe('c1');
    expect(result[0].parentPlatformCommentId).toBeUndefined();
  });

  it('creates a separate root comment on every subreddit of a compound release id', async () => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        const body = new URLSearchParams(init.body as any);
        thingIds.push(body.get('thing_id') as string);
        expect(body.get('text')).toBe('hello');
        return jsonResponse(successBody(thingIds.length));
      }
      return jsonResponse({});
    });

    const result = await new RedditProvider().createComment(
      'id',
      'token',
      'aaa,bbb',
      'hello',
      {} as any,
    );

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
    expect(thingIds).not.toContain('t3_aaa,bbb');
    expect(result.map((comment) => comment.platformCommentId)).toEqual([
      'c1',
      'c2',
    ]);
    expect(result.map((comment) => comment.author.name)).toEqual([
      'user1',
      'user2',
    ]);
    expect(result.map((comment) => comment.content)).toEqual([
      'hello',
      'hello',
    ]);
  });

  it('keeps already-prefixed compound ids intact', async () => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        thingIds.push(
          new URLSearchParams(init.body as any).get('thing_id') as string
        );
        return jsonResponse(successBody(thingIds.length));
      }
      return jsonResponse({});
    });

    await new RedditProvider().createComment(
      'id',
      'token',
      't3_aaa,t3_bbb',
      'hello',
      {} as any,
    );

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
  });

  it('rejects an empty post id instead of submitting an invalid target', async () => {
    let commentCalls = 0;
    setupPorts(async () => {
      commentCalls += 1;
      return jsonResponse(successBody(1));
    });

    const error = await new RedditProvider()
      .createComment('id', 'token', '', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('did not return the post id');
    expect(commentCalls).toBe(0);
  });

  it('keeps a first-target rate limit retriable when no comment is live yet', async () => {
    setupPorts(async (url) => {
      if (url.includes('/api/comment')) {
        return jsonResponse({
          json: {
            errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
          },
        });
      }
      return jsonResponse({});
    });

    const error = await new RedditProvider()
      .createComment('id', 'token', 'aaa', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
    expect(error).not.toBeInstanceOf(SocialCommentPartialError);
  });

  it('does not repeat the first root comment when a later subreddit is ratelimited', async () => {
    const thingIds: string[] = [];
    setupPorts(async (url, init) => {
      if (url.includes('/api/comment')) {
        thingIds.push(
          new URLSearchParams(init.body as any).get('thing_id') as string
        );
        if (thingIds.length === 1) {
          return jsonResponse(successBody(1));
        }
        return jsonResponse({
          json: {
            errors: [
              ['RATELIMIT', 'you are doing that too much', 'ratelimit'],
            ],
          },
        });
      }
      return jsonResponse({});
    });

    const error = await new RedditProvider()
      .createComment('id', 'token', 'aaa,bbb', 'hello', {} as any)
      .catch((err) => err);

    expect(thingIds).toEqual(['t3_aaa', 't3_bbb']);
    expect(error).toBeInstanceOf(SocialCommentPartialError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
    expect(error.comments.map((c: any) => c.platformCommentId)).toEqual(['c1']);
    expect(error.totalTargets).toBe(2);
    expect(error.message).toContain('later one failed');
    expect(error.message).toContain('1 of 2');
  });

  it('carries the first created comment when a later target returns no comment id', async () => {
    let calls = 0;
    setupPorts(async (url) => {
      if (url.includes('/api/comment')) {
        calls += 1;
        if (calls === 1) {
          return jsonResponse(successBody(1));
        }
        return jsonResponse({ json: { data: { things: [] } } });
      }
      return jsonResponse({});
    });

    const error = await new RedditProvider()
      .createComment('id', 'token', 'aaa,bbb', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentPartialError);
    expect(error.comments.map((c: any) => c.platformCommentId)).toEqual(['c1']);
    expect(error.message).toContain('did not return the created comment id');
  });
});

describe('RedditProvider.replyToComment outcomes', () => {
  const reply = (provider: RedditProvider) =>
    provider.replyToComment(
      'id',
      'token',
      'post-1',
      'parent-1',
      'hello',
      {} as any
    );

  const providerWithJson = (body: unknown) => {
    const provider = new RedditProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => body,
    }));
    (provider as any).fetch = fetchMock;
    return { provider, fetchMock };
  };

  beforeEach(() => {
    setupPorts(async () => jsonResponse({}));
  });

  it('replies to the comment id and returns the created reply', async () => {
    const { provider, fetchMock } = providerWithJson({
      json: {
        data: {
          things: [
            {
              data: {
                id: 'c1',
                author: 'alice',
                author_fullname: 't2_alice',
                created_utc: 1000,
              },
            },
          ],
        },
      },
    });

    const result = await reply(provider);

    const body = fetchMock.mock.calls[0][1].body as URLSearchParams;
    expect(body.get('thing_id')).toBe('t1_parent-1');
    expect(body.get('text')).toBe('hello');
    expect(result).toMatchObject({
      platformCommentId: 'c1',
      parentPlatformCommentId: 'parent-1',
      author: { id: 't2_alice', name: 'alice', username: 'alice' },
      content: 'hello',
      createdAt: new Date(1000_000).toISOString(),
    });
  });

  it('maps a RATELIMIT body to a retriable rate-limit error, not an empty-id DTO', async () => {
    const { provider } = providerWithJson({
      json: {
        errors: [['RATELIMIT', 'you are doing that too much', 'ratelimit']],
      },
    });

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
  });

  it('maps a permanent body rejection to a definite BadBody error, not an ambiguous outcome', async () => {
    const { provider } = providerWithJson({
      json: {
        errors: [['THREAD_LOCKED', 'The thread is locked', 'thread']],
      },
    });

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(400);
    expect(error.message).toContain('The thread is locked');
  });

  it('rethrows a RefreshToken error unchanged', async () => {
    const provider = new RedditProvider();
    const refreshError = new NonRetriableRefreshTokenError(
      'reddit',
      '{}',
      '{}',
      'refresh required'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw refreshError;
    });

    await expect(reply(provider)).rejects.toBe(refreshError);
  });

  it('rethrows a definite 4xx BadBody error unchanged', async () => {
    const provider = new RedditProvider();
    const rejection = new NonRetriableBadBodyError(
      'reddit',
      '{}',
      '{}',
      'Reddit rejected the reply',
      403
    );
    (provider as any).fetch = vi.fn(async () => {
      throw rejection;
    });

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('treats a 5xx BadBody error as ambiguous and preserves the status', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new NonRetriableBadBodyError(
        'reddit',
        '{}',
        '{}',
        'Unknown Error',
        502
      );
    });

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(502);
    expect(error.message).toContain('did not confirm whether the reply was posted');
    expect(error.message).toContain('Check the comment on Reddit before trying again');
  });

  it('treats a lost response as ambiguous', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('socket hang up');
    });

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on Reddit before trying again');
  });

  it('treats a malformed response body as ambiguous', async () => {
    const provider = new RedditProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
  });

  it('treats a success body without a comment id as ambiguous', async () => {
    const { provider } = providerWithJson({
      json: { data: { things: [{ data: { id: '' } }] } },
    });

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on Reddit before trying again');
  });
});
