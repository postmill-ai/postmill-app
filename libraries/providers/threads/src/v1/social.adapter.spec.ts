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
  it('maps owned threads and resolves carousel media from the children field', async () => {
    const provider = new ThreadsProvider();
    const fetchMock = vi.fn(async () => ({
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
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/children?')) {
        throw new Error('children unavailable');
      }
      return {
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
      };
    });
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
