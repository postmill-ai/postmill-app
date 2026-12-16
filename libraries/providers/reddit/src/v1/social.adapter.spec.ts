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
    RefreshTokenError: class extends Error {},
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

  it('skips an id that no longer resolves and keeps the live one', async () => {
    const provider = providerWith((url) => {
      if (url.includes('/api/info')) {
        return { data: { children: [postChild('aaa', 'one')] } };
      }
      return listing([commentChild('c1', 't3_aaa')]);
    });

    const result = await provider.fetchComments(
      'int',
      'token',
      'aaa,bbb',
      undefined,
      {} as any
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual(['c1']);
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
      expect(sockets[0].close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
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

describe('RedditProvider.createComment', () => {
  it('comments on the link post (t3_) instead of a comment (t1_)', async () => {
    const provider = new RedditProvider();
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        json: {
          data: {
            things: [
              { data: { id: 'c1', author: 'bob', created_utc: 1000 } },
            ],
          },
        },
      }),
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
    expect(result.platformCommentId).toBe('c1');
    expect(result.parentPlatformCommentId).toBeUndefined();
  });
});
