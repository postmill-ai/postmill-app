import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
  oauthOptions: [] as any[],
}));

// Partially mock the kernel so `safeFetch` is a spy while SocialAbstract / the
// BadBody Proxy / setSocialFetchPorts (all needed to construct + throw) stay real.
vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, safeFetch: vi.fn() };
});

vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: vi.fn(function OAuth2Mock(options: any) {
        h.oauthOptions.push(options);
        return {
          options,
          setCredentials: vi.fn(),
          refreshAccessToken: vi.fn().mockResolvedValue({
            credentials: {
              access_token: 'access-token',
              expiry_date: Date.now() + 3600000,
            },
          }),
          getToken: vi.fn().mockResolvedValue({
            tokens: {
              access_token: 'access-token',
              expiry_date: Date.now() + 3600000,
            },
          }),
          getTokenInfo: vi.fn().mockResolvedValue({
            scopes: [
              'https://www.googleapis.com/auth/userinfo.profile',
              'https://www.googleapis.com/auth/userinfo.email',
              'https://www.googleapis.com/auth/youtube',
              'https://www.googleapis.com/auth/youtube.force-ssl',
              'https://www.googleapis.com/auth/youtube.readonly',
              'https://www.googleapis.com/auth/youtube.upload',
              'https://www.googleapis.com/auth/youtubepartner',
              'https://www.googleapis.com/auth/yt-analytics.readonly',
            ],
          }),
          generateAuthUrl: vi.fn().mockReturnValue('https://auth.example'),
        };
      }),
    },
    youtube: vi.fn(),
    oauth2: vi.fn().mockImplementation(() => ({
      userinfo: {
        get: vi.fn().mockResolvedValue({
          data: { id: 'u1', name: 'User', picture: '' },
        }),
      },
    })),
    youtubeAnalytics: vi.fn().mockImplementation(() => ({
      reports: { query: vi.fn() },
    })),
  },
  youtube_v3: {},
}));

import { safeFetch, setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { google } from 'googleapis';
import { YoutubeProvider } from './social.adapter';

class TestBadBody extends Error {
  constructor(
    public provider: string,
    public body: string,
    public raw: unknown,
    public reason: string
  ) {
    super(reason);
  }
}

describe('YoutubeProvider.post (FETCH-04)', () => {
  const mockInsert = vi.fn();
  const mockSet = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    h.oauthOptions.length = 0;
    mockInsert.mockReset();
    mockSet.mockReset();

    (google.youtube as any).mockReturnValue({
      videos: { insert: mockInsert, list: vi.fn() },
      thumbnails: { set: mockSet },
      commentThreads: { list: vi.fn() },
      comments: { insert: vi.fn() },
    });

    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({
        metadata: async () => ({ width: 100, height: 100 }),
      })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response('media-bytes')) as any,
    } as any);
  });

  const makePostDetails = (mediaUrl: string, thumbnailUrl?: string) =>
    [
      {
        id: 'p1',
        message: 'Hello YouTube',
        media: [{ path: mediaUrl }],
        settings: {
          title: 'Video title',
          type: 'public',
          selfDeclaredMadeForKids: 'no',
          ...(thumbnailUrl ? { thumbnail: { path: thumbnailUrl } } : {}),
        },
      },
    ] as any;

  it('downloads media and thumbnail through safeFetch', async () => {
    // Return a fresh Response per URL so each body stream is only consumed once.
    (safeFetch as any).mockImplementation(async (url: string) =>
      new Response(`${url}-bytes`, { status: 200 })
    );
    mockInsert.mockResolvedValue({ data: { id: 'video-1' } });
    mockSet.mockResolvedValue({});

    const provider = new YoutubeProvider();
    const result = await provider.post(
      'id',
      'access-token',
      makePostDetails(
        'https://cdn.example.com/video.mp4',
        'https://cdn.example.com/thumb.jpg'
      )
    );

    expect(safeFetch).toHaveBeenCalledWith('https://cdn.example.com/video.mp4', {
      timeoutMs: 300_000,
    });
    expect(safeFetch).toHaveBeenCalledWith('https://cdn.example.com/thumb.jpg', {
      timeoutMs: 300_000,
    });
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledWith(expect.anything(), {
      timeout: 300_000,
    });
    expect(mockSet).toHaveBeenCalledWith(expect.anything(), {
      timeout: 300_000,
    });

    const insertMediaBody = mockInsert.mock.calls[0][0].media.body;
    expect(insertMediaBody).toBeDefined();
    expect(typeof insertMediaBody.on).toBe('function'); // Node Readable

    const setMediaBody = mockSet.mock.calls[0][0].media.body;
    expect(setMediaBody).toBeDefined();
    expect(typeof setMediaBody.on).toBe('function');

    expect(result).toEqual([
      {
        id: 'p1',
        releaseURL: 'https://www.youtube.com/watch?v=video-1',
        postId: 'video-1',
        status: 'success',
      },
    ]);
  });

  it('rejects non-2xx media responses instead of uploading them', async () => {
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === 'https://cdn.example.com/video.mp4') {
        return new Response('not found', {
          status: 404,
          statusText: 'Not Found',
        });
      }
      return new Response('thumb-bytes', { status: 200 });
    });

    const provider = new YoutubeProvider();

    await expect(
      provider.post(
        'id',
        'access-token',
        makePostDetails(
          'https://cdn.example.com/video.mp4',
          'https://cdn.example.com/thumb.jpg'
        )
      )
    ).rejects.toThrow('Failed to fetch media: 404 Not Found');

    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('rejects private-IP media URLs propagated by safeFetch', async () => {
    (safeFetch as any).mockRejectedValue(new Error('Blocked URL'));

    const provider = new YoutubeProvider();

    await expect(
      provider.post(
        'id',
        'access-token',
        makePostDetails('http://192.168.1.1/video.mp4')
      )
    ).rejects.toThrow('Blocked URL');

    expect(safeFetch).toHaveBeenCalledWith('http://192.168.1.1/video.mp4', {
      timeoutMs: 300_000,
    });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('includes Views in channel analytics output (KAN-1140)', async () => {
    const query = vi.fn().mockResolvedValue({
      data: {
        columnHeaders: [
          { name: 'day' },
          { name: 'views' },
          { name: 'estimatedMinutesWatched' },
          { name: 'averageViewDuration' },
          { name: 'averageViewPercentage' },
          { name: 'subscribersGained' },
          { name: 'likes' },
          { name: 'subscribersLost' },
        ],
        rows: [['2026-01-02', 1234, 56, 1.5, 48, 4, 7, 1]],
      },
    });
    (google.youtubeAnalytics as any).mockImplementation(() => ({
      reports: { query },
    }));

    const provider = new YoutubeProvider();
    const rows = await provider.analytics('id', 'access-token', 30);

    const views = rows.find((row) => row.label === 'Views');
    expect(views).toBeDefined();
    expect(views!.data).toEqual([{ total: 1234, date: '2026-01-02' }]);
    // The requested views metric must not be silently dropped.
    expect(rows.map((row) => row.label)).toEqual([
      'Estimated Minutes Watched',
      'Average View Duration',
      'Average View Percentage',
      'Subscribers Gained',
      'Subscribers Lost',
      'Likes',
      'Views',
    ]);
  });

  it('uploads a video without a thumbnail when none is supplied', async () => {
    (safeFetch as any).mockResolvedValue(
      new Response('media-bytes', { status: 200 })
    );
    mockInsert.mockResolvedValue({ data: { id: 'video-2' } });

    const provider = new YoutubeProvider();
    const result = await provider.post(
      'id',
      'access-token',
      makePostDetails('https://cdn.example.com/video.mp4')
    );

    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockSet).not.toHaveBeenCalled();
    expect(result[0].postId).toBe('video-2');
  });

  it('translates OAuth and identity requests to the raw channel transport', async () => {
    const provider = new YoutubeProvider();
    const raw = vi.spyOn(provider as any, 'fetchRaw');
    const result = await provider.authenticate(
      { code: 'oauth-code', codeVerifier: 'verifier' },
      {
        client_id: 'client-id',
        client_secret: 'client-secret',
        instanceUrl: '',
      }
    );

    expect(result.accessToken).toBe('access-token');
    const fetchImpl =
      h.oauthOptions[0].transporterOptions.fetchImplementation;
    expect(fetchImpl).toBe((provider as any).googleFetch);
    expect((google.oauth2 as any).mock.calls[0][0].auth.options).toBe(
      h.oauthOptions[0]
    );

    const body = Readable.from(['video-bytes']);
    const headers = { 'Content-Type': 'video/mp4' };
    const { signal } = new AbortController();
    const response = new Response('{"error":"invalid_grant"}', {
      status: 400,
    });
    raw.mockResolvedValue(response);

    await expect(
      fetchImpl(new URL('https://oauth2.googleapis.com/token'), {
        method: 'POST',
        headers,
        body,
        signal,
        agent: { mustNotLeak: true },
      })
    ).resolves.toBe(response);
    expect(raw).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/token',
      { method: 'POST', headers, body, signal, duplex: 'half' },
      'youtube'
    );

    await expect(
      fetchImpl('https://www.googleapis.com/upload/youtube/v3/videos', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        timeout: 300_000,
      })
    ).resolves.toBe(response);
    expect(raw).toHaveBeenCalledWith(
      'https://www.googleapis.com/upload/youtube/v3/videos',
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: undefined,
        signal: undefined,
        timeoutMs: 300_000,
      },
      'youtube'
    );
  });

  it('uses the controlled transporter for YouTube Data and Analytics clients', async () => {
    (safeFetch as any).mockResolvedValue(
      new Response('media-bytes', { status: 200 })
    );
    mockInsert.mockResolvedValue({ data: { id: 'video-3' } });
    const raw = vi
      .spyOn(YoutubeProvider.prototype as any, 'fetchRaw')
      .mockResolvedValue(new Response('{"error":"denied"}', { status: 400 }));
    const provider = new YoutubeProvider();

    await provider.post(
      'id',
      'access-token',
      makePostDetails('https://cdn.example.com/video.mp4')
    );
    await provider.analytics('id', 'access-token', 7);

    const apiClients = [
      ...(google.youtube as any).mock.calls,
      ...(google.youtubeAnalytics as any).mock.calls,
    ].map((call) => call[0].auth);
    expect(apiClients).toHaveLength(2);
    for (const client of apiClients) {
      expect(client.options.transporterOptions.fetchImplementation).toEqual(
        expect.any(Function)
      );
    }

    const response = await apiClients[0].options.transporterOptions.fetchImplementation(
      'https://www.googleapis.com/youtube/v3/videos',
      { method: 'GET', headers: { Accept: 'application/json' } }
    );
    expect(response.status).toBe(400);
    expect(raw).toHaveBeenCalledWith(
      'https://www.googleapis.com/youtube/v3/videos',
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        body: undefined,
        signal: undefined,
      },
      'youtube'
    );

    await apiClients[0].options.transporterOptions.fetchImplementation(
      'https://www.googleapis.com/upload/youtube/v3/videos',
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
        timeout: 300_000,
      }
    );
    expect(raw).toHaveBeenCalledWith(
      'https://www.googleapis.com/upload/youtube/v3/videos',
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: undefined,
        signal: undefined,
        timeoutMs: 300_000,
      },
      'youtube'
    );
    raw.mockRestore();
  });
});


describe('YoutubeProvider.deletePost', () => {
  const deleteVideo = vi.fn();
  const deleteComment = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (google.youtube as any).mockReturnValue({
      videos: { delete: deleteVideo },
      comments: { delete: deleteComment },
    });
  });

  it('deletes a video by its stored id', async () => {
    deleteVideo.mockResolvedValue({ status: 204 });
    const provider = new YoutubeProvider();

    const result = await provider.deletePost('channel', 'token', {
      id: 'post-1',
      releaseId: 'video-1',
    });

    expect(deleteVideo).toHaveBeenCalledWith({ id: 'video-1' });
    expect(deleteComment).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'deleted' });
  });

  it('deletes a reply through comments.delete', async () => {
    deleteComment.mockResolvedValue({ status: 204 });
    const provider = new YoutubeProvider();

    const result = await provider.deletePost('channel', 'token', {
      id: 'post-2',
      releaseId: 'comment-1',
      parentReleaseId: 'video-1',
    });

    expect(deleteComment).toHaveBeenCalledWith({ id: 'comment-1' });
    expect(deleteVideo).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'deleted' });
  });

  it('maps a missing video to already_deleted', async () => {
    deleteVideo.mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    const provider = new YoutubeProvider();

    const result = await provider.deletePost('channel', 'token', {
      id: 'post-1',
      releaseId: 'video-1',
    });

    expect(result).toEqual({ status: 'already_deleted' });
  });
});

describe('YoutubeProvider.pages pagination', () => {
  it('follows nextPageToken and returns every owned channel', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          items: [{ id: 'c1', snippet: { title: 'One' } }],
          nextPageToken: 'page-2',
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [{ id: 'c2', snippet: { title: 'Two' } }],
          nextPageToken: 'page-3',
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [{ id: 'c3', snippet: { title: 'Three' } }],
        },
      });

    (google.youtube as any).mockReturnValue({
      channels: { list },
    });

    const provider = new YoutubeProvider();
    const result = await provider.pages('access-token');

    expect(result.map((channel) => channel.id)).toEqual(['c1', 'c2', 'c3']);
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[0][0]).toMatchObject({
      mine: true,
      maxResults: 50,
    });
    expect(list.mock.calls[0][0]).not.toHaveProperty('pageToken');
    expect(list.mock.calls[1][0]).toMatchObject({ pageToken: 'page-2' });
    expect(list.mock.calls[2][0]).toMatchObject({ pageToken: 'page-3' });
  });

  it('stops when the provider repeats a page token', async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        items: [{ id: 'c1', snippet: { title: 'One' } }],
        nextPageToken: 'same-token',
      },
    });

    (google.youtube as any).mockReturnValue({
      channels: { list },
    });

    const provider = new YoutubeProvider();
    const result = await provider.pages('access-token');

    expect(result.map((channel) => channel.id)).toEqual(['c1']);
    // First page plus exactly one retry, then the repeated cursor stops it.
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('caps pagination at 100 pages when the provider keeps issuing fresh tokens', async () => {
    let call = 0;
    const list = vi.fn().mockImplementation(async () => {
      call += 1;
      return {
        data: {
          items: [{ id: `c${call}`, snippet: { title: `Channel ${call}` } }],
          nextPageToken: `page-${call}`,
        },
      };
    });

    (google.youtube as any).mockReturnValue({
      channels: { list },
    });

    const provider = new YoutubeProvider();
    const result = await provider.pages('access-token');

    expect(list).toHaveBeenCalledTimes(100);
    expect(result).toHaveLength(100);
  });
});
