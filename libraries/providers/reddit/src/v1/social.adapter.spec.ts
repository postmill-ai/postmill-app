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
