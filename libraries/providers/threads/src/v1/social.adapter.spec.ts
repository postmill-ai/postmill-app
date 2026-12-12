import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ThreadsProvider, threadsSocialModule } from './social.adapter';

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

describe('ThreadsProvider.listPublishedPosts', () => {
  it('maps owned threads and resolves carousel media', async () => {
    const provider = new ThreadsProvider();
    const fetchMock = vi.fn(async (url: string) => ({
      json: async () => url.includes('/children?')
        ? {
            data: [
              { id: 'child-1', media_type: 'VIDEO', media_url: 'https://cdn.example.com/video.mp4', thumbnail_url: 'https://cdn.example.com/poster.jpg' },
              { id: 'child-2', media_type: 'IMAGE', media_url: 'https://cdn.example.com/image.jpg' },
            ],
          }
        : {
            data: [
              {
                id: 'thread-1',
                text: 'carousel',
                media_type: 'CAROUSEL',
                permalink: 'https://threads.net/@user/post/thread-1',
                timestamp: '2026-02-15T12:00:00.000Z',
              },
              {
                id: 'old-1',
                text: 'old',
                media_type: 'TEXT',
                permalink: 'https://threads.net/@user/post/old-1',
                timestamp: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
    }));
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'user-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/user-1/threads?fields=');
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
