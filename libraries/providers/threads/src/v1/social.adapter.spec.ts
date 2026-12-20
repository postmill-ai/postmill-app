import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { ThreadsProvider, threadsSocialModule } from './social.adapter';

class NonRetriableBadBodyError extends Error {
  override name = 'BadBodyError';
}

describe('ThreadsProvider OAuth deletion scope', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('requests threads_delete for the advertised deletePost capability', async () => {
    vi.stubEnv('FRONTEND_URL', 'https://app.example.com');
    const provider = new ThreadsProvider();

    const { url } = await provider.generateAuthUrl({
      client_id: 'client-id',
    } as any);

    expect(new URL(url).searchParams.get('scope')?.split(',')).toContain(
      'threads_delete'
    );
    expect(threadsSocialModule.manifest.capabilities).toMatchObject({
      deletePost: true,
    });
  });
});

describe('ThreadsProvider.handleErrors', () => {
  it('maps any Graph code-190 OAuthException body to refresh-token', () => {
    const provider = new ThreadsProvider();
    const body = JSON.stringify({
      error: {
        code: 190,
        type: 'OAuthException',
        message: 'Invalid OAuth access token - Cannot parse access token',
      },
    });

    expect(provider.handleErrors(body)).toEqual({
      type: 'refresh-token',
      value: 'Threads access token expired',
    });
  });

  it('keeps the legacy text match for non-JSON bodies', () => {
    const provider = new ThreadsProvider();

    expect(
      provider.handleErrors(
        '{"error":{"message":"Error validating access token: Session has expired"}}'
      )
    ).toEqual({
      type: 'refresh-token',
      value: 'Threads access token expired',
    });
  });
});

describe('ThreadsProvider.checkLoaded', () => {
  let provider: ThreadsProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    provider = new ThreadsProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockFetchForStatuses = (statuses: string[]) => {
    let index = 0;
    return vi.fn(async () => ({
      json: async () => ({
        status: statuses[index++] || 'PENDING',
        id: 'err-id',
        error_message: 'boom',
      }),
    }));
  };

  it('returns true once the container status becomes FINISHED', async () => {
    (provider as any).fetch = mockFetchForStatuses(['PENDING', 'FINISHED']);

    const promise = (provider as any).checkLoaded('container-1', 'token');
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(promise).resolves.toBe(true);
    expect((provider as any).fetch).toHaveBeenCalledTimes(2);
  });

  it('throws the container id when the API reports ERROR', async () => {
    (provider as any).fetch = mockFetchForStatuses(['ERROR']);

    await expect(
      (provider as any).checkLoaded('container-2', 'token')
    ).rejects.toThrow('err-id');
  });

  it('terminates after a bounded number of attempts when status stays PENDING', async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ status: 'PENDING', id: 'err-id' }),
    }));
    (provider as any).fetch = fetchMock;

    // Attach the catch handler before advancing timers so the rejection is never
    // observed as unhandled.
    const promise = (provider as any)
      .checkLoaded('container-3', 'token')
      .then(
        () => {
          throw new Error('checkLoaded should have rejected');
        },
        (err: Error) => err
      );

    // 60 attempts × 2200 ms plus a small buffer — enough for every sleep.
    await vi.advanceTimersByTimeAsync(60 * 2200 + 1000);

    const err = await promise;
    expect(err.message).toMatch(
      /Threads media container container-3 did not finish processing after 60 attempts/
    );
    expect(fetchMock).toHaveBeenCalledTimes(60);
  });
});

describe('ThreadsProvider.post — follow-up lookup after publish', () => {
  beforeEach(() => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: vi.fn(),
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    } as any);
  });

  it('returns the published thread id when the permalink lookup times out', async () => {
    const provider = new ThreadsProvider();
    (provider as any).checkLoaded = vi.fn(async () => true);

    const undiciFetch = vi.fn(async (url: string) => {
      if (url.includes('/threads_publish')) {
        return new Response(JSON.stringify({ id: 'thread-1' }), {
          status: 200,
        });
      }
      if (url.includes('fields=id,permalink')) {
        throw Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
        });
      }
      return new Response(JSON.stringify({ id: 'creation-1' }), {
        status: 200,
      });
    });
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch,
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    } as any);

    const responses = await provider.post('user-1', 'token', [
      { id: 'post-1', message: 'hello', settings: {}, media: [] },
    ] as any);

    const publishCalls = undiciFetch.mock.calls.filter(([url]) =>
      String(url).includes('/threads_publish')
    );
    expect(publishCalls).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      id: 'post-1',
      postId: 'thread-1',
      releaseURL: '',
      status: 'success',
    });
  });
});

describe('ThreadsProvider.listPublishedPosts', () => {
  it('maps owned threads and resolves carousel media from the children field', async () => {
    const provider = new ThreadsProvider();
    const fetchMock = vi.fn(async (_url: string) => ({
      json: async () => ({
        data: [
          {
            id: 'thread-1',
            text: 'carousel',
            media_type: 'CAROUSEL_ALBUM',
            permalink: 'https://threads.net/@user/post/thread-1',
            timestamp: '2026-02-15T12:00:00.000Z',
            children: {
              data: [
                { id: 'child-1', media_type: 'VIDEO', media_url: 'https://cdn.example.com/video.mp4', thumbnail_url: 'https://cdn.example.com/poster.jpg' },
                { id: 'child-2', media_type: 'IMAGE', media_url: 'https://cdn.example.com/image.jpg' },
              ],
            },
          },
          {
            id: 'old-1',
            text: 'old',
            media_type: 'TEXT',
            permalink: 'https://threads.net/@user/post/old-1',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/user-1/threads?fields=');
    expect(fetchMock.mock.calls[0][0]).toContain('children{id,media_type,media_url,thumbnail_url}');
    expect(result).toEqual([{
      id: 'thread-1',
      url: 'https://threads.net/@user/post/thread-1',
      text: 'carousel',
      publishedAt: '2026-02-15T12:00:00.000Z',
      media: [
        { type: 'video', path: 'https://cdn.example.com/video.mp4', thumbnail: 'https://cdn.example.com/poster.jpg' },
        { type: 'image', path: 'https://cdn.example.com/image.jpg', thumbnail: undefined },
      ],
    }]);
  });

  it('logs missing carousel children and imports the remaining posts', async () => {
    const provider = new ThreadsProvider();
    const loggerWarn = vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: [
          {
            id: 'carousel-1',
            text: 'carousel without children',
            media_type: 'CAROUSEL_ALBUM',
            permalink: 'https://threads.net/@user/post/carousel-1',
            timestamp: '2026-02-15T12:00:00.000Z',
          },
          {
            id: 'image-1',
            text: 'image',
            media_type: 'IMAGE',
            media_url: 'https://cdn.example.com/image.jpg',
            permalink: 'https://threads.net/@user/post/image-1',
            timestamp: '2026-02-15T11:00:00.000Z',
          },
        ],
      }),
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      'Threads carousel carousel-1 has no children data; importing post without media'
    );
    expect(result).toEqual([
      {
        id: 'carousel-1',
        url: 'https://threads.net/@user/post/carousel-1',
        text: 'carousel without children',
        publishedAt: '2026-02-15T12:00:00.000Z',
        media: [],
      },
      {
        id: 'image-1',
        url: 'https://threads.net/@user/post/image-1',
        text: 'image',
        publishedAt: '2026-02-15T11:00:00.000Z',
        media: [{ type: 'image', path: 'https://cdn.example.com/image.jpg', thumbnail: undefined }],
      },
    ]);
  });

  it('logs empty carousel children and imports the post without media', async () => {
    const provider = new ThreadsProvider();
    const loggerWarn = vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => {});
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        data: [{
          id: 'carousel-empty',
          text: 'empty carousel',
          media_type: 'CAROUSEL_ALBUM',
          permalink: 'https://threads.net/@user/post/carousel-empty',
          timestamp: '2026-02-15T12:00:00.000Z',
          children: { data: [] },
        }],
      }),
    }));

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(loggerWarn).toHaveBeenCalledWith(
      'Threads carousel carousel-empty has no children data; importing post without media'
    );
    expect(result).toEqual([{
      id: 'carousel-empty',
      url: 'https://threads.net/@user/post/carousel-empty',
      text: 'empty carousel',
      publishedAt: '2026-02-15T12:00:00.000Z',
      media: [],
    }]);
  });

  it('retries without the children field when the API rejects it', async () => {
    const provider = new ThreadsProvider();
    const loggerWarn = vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Invalid parameter'), {
        status: 400,
        json: JSON.stringify({
          error: {
            message: '(#100) Tried accessing nonexisting field (children)',
            type: 'OAuthException',
            code: 100,
          },
        }),
      }))
      .mockResolvedValueOnce({
        json: async () => ({
          data: [
            {
              id: 'carousel-1',
              text: 'carousel',
              media_type: 'CAROUSEL_ALBUM',
              permalink: 'https://threads.net/@user/post/carousel-1',
              timestamp: '2026-02-15T12:00:00.000Z',
            },
            {
              id: 'text-1',
              text: 'text',
              media_type: 'TEXT_POST',
              permalink: 'https://threads.net/@user/post/text-1',
              timestamp: '2026-02-15T11:00:00.000Z',
            },
          ],
        }),
      });
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('children{id,media_type,media_url,thumbnail_url}');
    expect(fetchMock.mock.calls[1][0]).not.toContain('children{');
    expect(loggerWarn).toHaveBeenCalledWith(
      'Threads published-post query rejected the children field; retrying without carousel children: Invalid parameter'
    );
    expect(result.map((post) => post.id)).toEqual(['carousel-1', 'text-1']);
    expect(result[0].media).toEqual([]);
  });

  it('does not retry on a 400 that is not a field rejection', async () => {
    const provider = new ThreadsProvider();
    const error = Object.assign(new Error('Application request limit reached'), {
      status: 400,
      json: JSON.stringify({
        error: {
          message: '(#4) Application request limit reached',
          type: 'OAuthException',
          code: 4,
        },
      }),
    });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ json: async () => ({ data: [] }) });
    (provider as any).fetch = fetchMock;

    await expect(provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    )).rejects.toBe(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the published-post query fails for another reason', async () => {
    const provider = new ThreadsProvider();
    const error = Object.assign(new Error('Invalid access token'), { status: 401 });
    const fetchMock = vi.fn().mockRejectedValueOnce(error);
    (provider as any).fetch = fetchMock;

    await expect(provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    )).rejects.toBe(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns an empty list for an empty authoritative response', async () => {
    const provider = new ThreadsProvider();
    (provider as any).fetch = vi.fn(async () => ({ json: async () => ({ data: [] }) }));

    await expect(provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    )).resolves.toEqual([]);
  });

  it('follows paging cursors past reply-heavy pages until root posts are collected', async () => {
    const replies = Array.from({ length: 50 }, (_, index) => ({
      id: `reply-${index}`,
      text: `reply ${index}`,
      media_type: 'TEXT',
      permalink: `https://threads.net/@user/post/reply-${index}`,
      timestamp: '2026-02-15T12:00:00.000Z',
      reply_to: 'parent-1',
    }));
    const fetchMock = vi.fn(async (url: string) => ({
      json: async () => url.includes('after=page-2')
        ? {
            data: [
              {
                id: 'thread-1',
                text: 'first root',
                media_type: 'TEXT',
                permalink: 'https://threads.net/@user/post/thread-1',
                timestamp: '2026-02-14T12:00:00.000Z',
              },
              {
                id: 'thread-2',
                text: 'second root',
                media_type: 'TEXT',
                permalink: 'https://threads.net/@user/post/thread-2',
                timestamp: '2026-02-13T12:00:00.000Z',
              },
            ],
          }
        : {
            data: replies,
            paging: { cursors: { after: 'page-2' } },
          },
    }));
    const provider = new ThreadsProvider();
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('after=page-2');
    expect(result.map((post) => post.id)).toEqual(['thread-1', 'thread-2']);
  });

  it('stops paging after collecting the requested number of root posts', async () => {
    const posts = Array.from({ length: 2 }, (_, index) => ({
      id: `thread-${index}`,
      text: `root ${index}`,
      media_type: 'TEXT',
      permalink: `https://threads.net/@user/post/thread-${index}`,
      timestamp: '2026-02-15T12:00:00.000Z',
    }));
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: posts,
        paging: { cursors: { after: 'page-2' } },
      }),
    }));
    const provider = new ThreadsProvider();
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      2
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.map((post) => post.id)).toEqual(['thread-0', 'thread-1']);
  });

  it('stops paging once a page reaches the import window boundary', async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        data: [
          {
            id: 'thread-1',
            text: 'recent root',
            media_type: 'TEXT',
            permalink: 'https://threads.net/@user/post/thread-1',
            timestamp: '2026-02-15T12:00:00.000Z',
          },
          {
            id: 'old-1',
            text: 'old root',
            media_type: 'TEXT',
            permalink: 'https://threads.net/@user/post/old-1',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        ],
        paging: { cursors: { after: 'page-2' } },
      }),
    }));
    const provider = new ThreadsProvider();
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.map((post) => post.id)).toEqual(['thread-1']);
  });
});

describe('ThreadsProvider.listPublishedPosts paging cap', () => {
  it('stops paging after the hard page cap when every page has a new cursor', async () => {
    let page = 0;
    const fetchMock = vi.fn(async () => {
      page += 1;
      return {
        json: async () => ({
          data: [
            {
              id: `reply-${page}`,
              text: `reply ${page}`,
              media_type: 'TEXT',
              permalink: `https://threads.net/@user/post/reply-${page}`,
              timestamp: '2026-02-15T12:00:00.000Z',
              reply_to: 'parent-1',
            },
          ],
          paging: { cursors: { after: `cursor-${page}` } },
        }),
      };
    });
    const provider = new ThreadsProvider();
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(100);
    expect(result).toEqual([]);
  });
});

describe('ThreadsProvider.replyToComment', () => {
  let provider: ThreadsProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    provider = new ThreadsProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const ok = (body: unknown) => ({ json: async () => body });

  it('creates and publishes a reply container instead of calling the read endpoint', async () => {
    const calls: Array<{ url: string; init?: any }> = [];
    (provider as any).fetch = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, init });

      if (url.includes('/threads_publish?')) {
        return ok({ id: 'reply-1' });
      }
      if (url.includes('fields=status,error_message')) {
        return ok({ status: 'FINISHED' });
      }
      if (url.includes('fields=id,permalink')) {
        return ok({
          id: 'reply-1',
          permalink: 'https://www.threads.net/@me/post/reply-1',
        });
      }
      if (init?.method === 'POST' && url.endsWith('/threads')) {
        return ok({ id: 'container-1' });
      }

      throw new Error(`Unexpected Threads request: ${url}`);
    });

    const promise = provider.replyToComment(
      'user-1',
      'access-token',
      'post-1',
      'comment-1',
      'hello there',
      {
        internalId: 'user-1',
        name: 'Me',
        profile: 'me',
        picture: 'https://cdn.example.com/me.jpg',
      } as any
    );
    await vi.advanceTimersByTimeAsync(2500);
    const result = await promise;

    expect(result).toMatchObject({
      platformCommentId: 'reply-1',
      parentPlatformCommentId: 'comment-1',
      content: 'hello there',
      author: {
        id: 'user-1',
        name: 'Me',
        username: 'me',
        picture: 'https://cdn.example.com/me.jpg',
      },
    });

    const createCall = calls.find(
      ({ url, init }) => init?.method === 'POST' && url.endsWith('/threads')
    );
    expect(createCall?.url).toBe(
      'https://graph.threads.net/v1.0/user-1/threads'
    );
    const body = createCall?.init?.body as FormData;
    expect(body.get('media_type')).toBe('TEXT');
    expect(body.get('text')).toBe('hello there');
    expect(body.get('reply_to_id')).toBe('comment-1');
    expect(body.get('access_token')).toBe('access-token');

    expect(
      calls.some(({ url }) => url.includes('/threads_publish?creation_id=container-1'))
    ).toBe(true);
    expect(
      calls.some(({ url }) => url.includes('/post-1/replies'))
    ).toBe(false);
  });

  it('returns the published reply id without fetching its permalink', async () => {
    const calls: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string, init?: any) => {
      calls.push(url);

      if (url.includes('/threads_publish?')) {
        return ok({ id: 'reply-1' });
      }
      if (url.includes('fields=status,error_message')) {
        return ok({ status: 'FINISHED' });
      }
      if (init?.method === 'POST' && url.endsWith('/threads')) {
        return ok({ id: 'container-1' });
      }

      throw new Error(`Unexpected Threads request: ${url}`);
    });

    const promise = provider.replyToComment(
      'user-1',
      'access-token',
      'post-1',
      'comment-1',
      'hello there',
      {} as any
    );
    await vi.advanceTimersByTimeAsync(2500);
    const result = await promise;

    expect(result.platformCommentId).toBe('reply-1');
    expect(
      calls.some((url) => url.includes('fields=id,permalink'))
    ).toBe(false);
  });

  it('propagates a failed container publish instead of returning a fabricated comment', async () => {
    (provider as any).fetch = vi.fn(async (url: string, init?: any) => {
      if (url.includes('fields=status,error_message')) {
        return ok({ status: 'ERROR', id: 'container-1' });
      }
      if (init?.method === 'POST' && url.endsWith('/threads')) {
        return ok({ id: 'container-1' });
      }

      throw new Error(`Unexpected Threads request: ${url}`);
    });

    await expect(
      provider.replyToComment(
        'user-1',
        'access-token',
        'post-1',
        'comment-1',
        'hello there',
        {} as any
      )
    ).rejects.toThrow('container-1');
  });
});

describe('ThreadsProvider plug metadata', () => {
  it('uses corrected auto-plug copy and field labels', () => {
    const plugs = Reflect.getMetadata(
      'custom:plug',
      ThreadsProvider.prototype
    ) as any[];
    const plug = plugs.find((p) => p.methodName === 'autoPlugPost');

    expect(plug.description).toBe(
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion'
    );
    expect(
      plug.fields.find((field: any) => field.name === 'likesAmount').description
    ).toBe('The amount of likes to trigger the plug');
  });
});

describe('ThreadsProvider.replyToComment — KAN-2449', () => {
  const portsWith = (undiciFetch: any) =>
    ({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch,
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    }) as any;

  const timeoutError = () =>
    Object.assign(new Error('The operation was aborted'), {
      name: 'TimeoutError',
    });

  const replyCases: Array<{
    stage: string;
    matches: (url: string, init?: RequestInit) => boolean;
  }> = [
    {
      stage: 'container creation',
      matches: (url, init) =>
        init?.method === 'POST' && url.endsWith('/threads'),
    },
    {
      stage: 'container status check',
      matches: (url) => url.includes('fields=status,error_message'),
    },
    {
      stage: 'container publish',
      matches: (url) => url.includes('/threads_publish?'),
    },
  ];

  it.each(replyCases)(
    'passes a credential-free identifier through $stage so timeout errors cannot leak the token',
    async ({ matches }) => {
      vi.useFakeTimers();
      try {
        const undiciFetch = vi.fn(async (url: string, init?: RequestInit) => {
          if (matches(url, init)) {
            throw timeoutError();
          }
          if (url.includes('fields=status,error_message')) {
            return new Response(JSON.stringify({ status: 'FINISHED' }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ id: 'container-1' }), {
            status: 200,
          });
        });
        setSocialFetchPorts(portsWith(undiciFetch));
        const provider = new ThreadsProvider();
        const loggerError = vi.spyOn((provider as any).logger, 'error');

        const promise = provider
          .replyToComment(
            'user-1',
            'secret-token',
            'post-1',
            'comment-1',
            'hi',
            {} as any
          )
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(2500);
        const err = await promise;

        expect(undiciFetch).toHaveBeenCalled();
        expect(err).toBeInstanceOf(Error);
        expect(err.name).toBe('TimeoutError');
        expect(err.message).toContain('Outbound request to threads timed out');
        expect(err.message).not.toContain('secret-token');
        expect(loggerError).toHaveBeenCalledTimes(1);
        expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('redacts credentials in logged errors and rethrows the original error', async () => {
    const provider = new ThreadsProvider();
    const original = new Error(
      'request failed: https://graph.threads.net/v1.0/container-1?access_token=secret-token'
    );
    (provider as any).fetch = vi.fn(async () => {
      throw original;
    });
    const loggerError = vi.spyOn((provider as any).logger, 'error');

    const err = await provider
      .replyToComment(
        'user-1',
        'secret-token',
        'post-1',
        'comment-1',
        'hi',
        {} as any
      )
      .catch((e) => e);

    expect(err).toBe(original);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
    expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
  });
});

describe('ThreadsProvider media container timeout redaction', () => {
  const timeoutError = () =>
    Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });

  const installFetch = (undiciFetch: any) => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch,
      RefreshTokenError: class RefreshTokenError extends Error {} as any,
      BadBodyError: class BadBodyError extends Error {} as any,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    });
  };

  it('does not leak the access token when a single-media container request times out', async () => {
    installFetch(vi.fn(async () => { throw timeoutError(); }));
    const provider = new ThreadsProvider();

    const err = await (provider as any)
      .createSingleMediaContent('user-1', 'SECRET_ACCESS_TOKEN', { path: 'https://cdn.example.com/a.jpg' }, 'hello')
      .catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Outbound request to threads timed out after/);
    expect(err.message).not.toContain('SECRET_ACCESS_TOKEN');
    expect(err.message).not.toContain('access_token');
  });

  it('does not leak the access token when a carousel container request times out', async () => {
    const undiciFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'child-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'child-2' }), { status: 200 }))
      .mockRejectedValueOnce(timeoutError());
    installFetch(undiciFetch);
    const provider = new ThreadsProvider();
    (provider as any).checkLoaded = vi.fn(async () => true);

    const err = await (provider as any)
      .createCarouselContent(
        'user-1',
        'SECRET_ACCESS_TOKEN',
        [{ path: 'https://cdn.example.com/a.jpg' }, { path: 'https://cdn.example.com/b.jpg' }],
        'hello'
      )
      .catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Outbound request to threads timed out after/);
    expect(err.message).not.toContain('SECRET_ACCESS_TOKEN');
    expect(err.message).not.toContain('access_token');
  });
});
