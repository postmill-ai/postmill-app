import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
  oauthOptions: [] as any[],
}));

// Every OAuth2Client instance created by the adapter; used by the credential
// isolation regression tests to assert requests never share a client.
const { oauthClients } = vi.hoisted(() => ({
  oauthClients: [] as Array<{
    options: any;
    credentials: Record<string, any>;
  }>,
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
        const instance: any = {
          options,
          credentials: {},
          setCredentials: vi.fn((creds: Record<string, any>) => {
            instance.credentials = { ...instance.credentials, ...creds };
          }),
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
        oauthClients.push(instance);
        return instance;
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

import {
  safeFetch,
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
} from '@postmill-ai/provider-kernel';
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
    this.name = 'BadBodyError';
  }
}

class TestRefreshTokenError extends Error {
  constructor(
    public provider?: string,
    public json?: string,
    public body?: unknown,
    message = ''
  ) {
    super(message);
    this.name = 'RefreshTokenError';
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

  it('returns the uploaded video when the thumbnail fetch fails after the upload', async () => {
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === 'https://cdn.example.com/thumb.jpg') {
        return new Response('not found', {
          status: 404,
          statusText: 'Not Found',
        });
      }
      return new Response('video-bytes', { status: 200 });
    });
    mockInsert.mockResolvedValue({ data: { id: 'video-3' } });

    const provider = new YoutubeProvider();
    const result = await provider.post(
      'id',
      'access-token',
      makePostDetails(
        'https://cdn.example.com/video.mp4',
        'https://cdn.example.com/thumb.jpg'
      )
    );

    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockSet).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        id: 'p1',
        releaseURL: 'https://www.youtube.com/watch?v=video-3',
        postId: 'video-3',
        status: 'success',
      },
    ]);
  });

  it('returns the uploaded video when the thumbnail upload fails after the insert', async () => {
    (safeFetch as any).mockImplementation(
      async (url: string) => new Response(`${url}-bytes`, { status: 200 })
    );
    mockInsert.mockResolvedValue({ data: { id: 'video-4' } });
    mockSet.mockRejectedValue(new Error('thumbnail upload failed'));

    const provider = new YoutubeProvider();
    const result = await provider.post(
      'id',
      'access-token',
      makePostDetails(
        'https://cdn.example.com/video.mp4',
        'https://cdn.example.com/thumb.jpg'
      )
    );

    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(result[0].postId).toBe('video-4');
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

describe('YoutubeProvider credential isolation (KAN-1082)', () => {
  // Bind a fake youtube/v3 client to the auth object it was constructed with and
  // record the bearer token seen at request time, exactly like googleapis does.
  const installAuthBoundYoutubeMock = () => {
    const inserts: Array<{ title: string; token: string | undefined }> = [];
    (google.youtube as any).mockImplementation((opts: any) => ({
      videos: {
        insert: vi.fn(async (req: any) => {
          inserts.push({
            title: req.requestBody?.snippet?.title,
            token: opts?.auth?.credentials?.access_token,
          });
          return { data: { id: `video-${inserts.length}` } };
        }),
        list: vi.fn(),
      },
      thumbnails: { set: vi.fn() },
      commentThreads: { list: vi.fn() },
      comments: { insert: vi.fn() },
    }));
    return inserts;
  };

  const makePostDetails = (title: string, mediaUrl: string) =>
    [
      {
        id: `p-${title}`,
        message: `message-${title}`,
        media: [{ path: mediaUrl }],
        settings: {
          title,
          type: 'public',
          selfDeclaredMadeForKids: 'no',
        },
      },
    ] as any;

  beforeEach(() => {
    vi.clearAllMocks();
    h.oauthOptions.length = 0;
    oauthClients.length = 0;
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

  it('keeps each concurrent upload bound to its own channel token across the media wait', async () => {
    const inserts = installAuthBoundYoutubeMock();
    const provider = new YoutubeProvider();

    // Channel A's media download is gated so channel B's whole post runs in
    // between A's setCredentials-equivalent and A's videos.insert.
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === 'https://cdn.example.com/a.mp4') {
        await gateA;
      }
      return new Response(`${url}-bytes`, { status: 200 });
    });

    const postA = provider.post(
      'id-a',
      'token-A',
      makePostDetails('A-title', 'https://cdn.example.com/a.mp4')
    );
    const postB = provider.post(
      'id-b',
      'token-B',
      makePostDetails('B-title', 'https://cdn.example.com/b.mp4')
    );

    await postB;
    expect(inserts).toEqual([{ title: 'B-title', token: 'token-B' }]);

    releaseA();
    await postA;
    expect(inserts).toEqual([
      { title: 'B-title', token: 'token-B' },
      { title: 'A-title', token: 'token-A' },
    ]);

    // Each concurrent post must build its own OAuth2Client (never a shared one).
    expect(oauthClients.length).toBe(2);
  });

  it('binds analytics to the initiating channel token', async () => {
    const queries: Array<string | undefined> = [];
    (google as any).youtubeAnalytics.mockImplementation((opts: any) => ({
      reports: {
        query: vi.fn(async () => {
          queries.push(opts?.auth?.credentials?.access_token);
          return { data: { columnHeaders: [], rows: [] } };
        }),
      },
    }));

    const provider = new YoutubeProvider();
    await Promise.all([
      provider.analytics('id-a', 'token-A', 7),
      provider.analytics('id-b', 'token-B', 7),
    ]);

    expect(queries.sort()).toEqual(['token-A', 'token-B']);
    expect(oauthClients.length).toBe(2);
  });

  it('binds concurrent deletions to their own channel tokens', async () => {
    const deletions: Array<{ id: string; token: string | undefined }> = [];
    (google.youtube as any).mockImplementation((opts: any) => ({
      videos: {
        delete: vi.fn(async (req: any) => {
          // googleapis reads the auth credentials when the request runs.
          await new Promise((resolve) => setTimeout(resolve, 0));
          deletions.push({
            id: req.id,
            token: opts?.auth?.credentials?.access_token,
          });
          return { status: 204 };
        }),
      },
      comments: { delete: vi.fn() },
    }));

    const provider = new YoutubeProvider();
    await Promise.all([
      provider.deletePost('id-a', 'token-A', {
        id: 'post-a',
        releaseId: 'video-a',
      }),
      provider.deletePost('id-b', 'token-B', {
        id: 'post-b',
        releaseId: 'video-b',
      }),
    ]);

    expect(deletions).toEqual([
      { id: 'video-a', token: 'token-A' },
      { id: 'video-b', token: 'token-B' },
    ]);
    expect(oauthClients.length).toBe(2);
  });

  it('refreshes each channel on its own OAuth client', async () => {
    const provider = new YoutubeProvider();
    await Promise.all([
      provider.refreshToken('refresh-A'),
      provider.refreshToken('refresh-B'),
    ]);

    expect(oauthClients.map((c) => c.credentials.refresh_token)).toEqual([
      'refresh-A',
      'refresh-B',
    ]);
    expect(oauthClients.length).toBe(2);
  });

  it("builds the upload client from the channel's per-org OAuth app", async () => {
    (safeFetch as any).mockResolvedValue(
      new Response('media-bytes', { status: 200 })
    );
    installAuthBoundYoutubeMock();
    const provider = new YoutubeProvider();

    await provider.post(
      'id',
      'access-token',
      makePostDetails('A-title', 'https://cdn.example.com/a.mp4'),
      undefined,
      { client_id: 'org-client-id', client_secret: 'org-client-secret' } as any
    );

    expect(h.oauthOptions).toEqual([
      expect.objectContaining({
        clientId: 'org-client-id',
        clientSecret: 'org-client-secret',
      }),
    ]);
  });
});

describe('YoutubeProvider.createComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: TestRefreshTokenError,
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({
        metadata: async () => ({ width: 100, height: 100 }),
      })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response('media-bytes')) as any,
    } as any);
  });

  it('creates a new comment thread with the video id instead of a parent comment', async () => {
    const mockThreadInsert = vi.fn().mockResolvedValue({
      data: {
        id: 'thread-1',
        snippet: {
          topLevelComment: {
            snippet: {
              authorChannelId: { value: 'channel-1' },
              authorDisplayName: 'Author',
              authorChannelUrl: 'https://youtube.com/@author',
              authorProfileImageUrl: 'https://img.example/a.png',
              textOriginal: 'hello',
              publishedAt: '2026-01-01T00:00:00.000Z',
            },
          },
        },
      },
    });
    const mockCommentInsert = vi.fn();
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: mockCommentInsert },
    });

    const provider = new YoutubeProvider();
    const result = await provider.createComment(
      'id',
      'access-token',
      'video-1',
      'hello',
      {} as any
    );

    expect(mockThreadInsert).toHaveBeenCalledWith({
      part: ['snippet'],
      requestBody: {
        snippet: {
          videoId: 'video-1',
          topLevelComment: { snippet: { textOriginal: 'hello' } },
        },
      },
    });
    expect(mockCommentInsert).not.toHaveBeenCalled();
    expect(result.platformCommentId).toBe('thread-1');
    expect(result).not.toHaveProperty('parentPlatformCommentId');
  });

  it('throws instead of returning an empty id when YouTube omits the created thread id', async () => {
    const mockThreadInsert = vi.fn().mockResolvedValue({
      data: { snippet: { topLevelComment: { snippet: { textOriginal: 'hello' } } } },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);
    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toBe(
      'YouTube may have posted the comment, but the response could not be confirmed. Check YouTube before retrying to avoid posting a duplicate.'
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('missing comment id')
    );
  });

  it('converts a definite pre-write 4xx rejection into a sanitized BadBody error', async () => {
    const rejection = Object.assign(
      new Error(
        'YouTube rejected the request: https://www.googleapis.com/youtube/v3/commentThreads?access_token=secret-token'
      ),
      { response: { status: 400, data: { error: { message: 'bad content' } } } }
    );
    const mockThreadInsert = vi.fn().mockRejectedValue(rejection);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBe(rejection);
    expect(error.message).toBe(
      'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.'
    );
    expect(error.message).not.toContain('secret-token');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('access_token=[REDACTED]')
    );
  });

  it('maps a 401 pre-write rejection to RefreshTokenError', async () => {
    const rejection = Object.assign(new Error('Unauthorized'), {
      response: { status: 401 },
    });
    const mockThreadInsert = vi.fn().mockRejectedValue(rejection);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).toBe(
      'Token expired or invalid, please reconnect your YouTube account.'
    );
  });

  it('maps a 403 comments-disabled rejection to BadBody without asking to reconnect', async () => {
    const rejection = Object.assign(
      new Error(
        'YouTube rejected the request: https://www.googleapis.com/youtube/v3/commentThreads?access_token=secret-token'
      ),
      {
        response: {
          status: 403,
          data: {
            error: {
              code: 403,
              message: 'The video has comments disabled.',
              errors: [{ reason: 'commentsDisabled' }],
            },
          },
        },
      }
    );
    const mockThreadInsert = vi.fn().mockRejectedValue(rejection);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).not.toMatch(/reconnect/i);
    expect(error.message).not.toContain('secret-token');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('access_token=[REDACTED]')
    );
  });

  it('maps a 403 insufficient-permission rejection to BadBody without asking to reconnect', async () => {
    const rejection = Object.assign(new Error('Forbidden'), {
      response: {
        status: 403,
        data: {
          error: {
            code: 403,
            message: 'Request had insufficient authentication scopes.',
            errors: [{ reason: 'insufficientPermissions' }],
          },
        },
      },
    });
    const mockThreadInsert = vi.fn().mockRejectedValue(rejection);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).not.toMatch(/reconnect/i);
  });

  it('maps a recognized refresh-token rejection to RefreshTokenError', async () => {
    const rejection = Object.assign(new Error('invalid_grant'), {
      response: { status: 400, data: { error: 'invalid_grant' } },
    });
    const mockThreadInsert = vi.fn().mockRejectedValue(rejection);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).toBe('Please re-authenticate your YouTube account');
  });

  it('rethrows an already-typed BadBody error unchanged', async () => {
    const typed = new TestBadBody('youtube', '{}', '{}', 'already typed');
    const mockThreadInsert = vi.fn().mockRejectedValue(
      Object.assign(typed, { response: { status: 400 } })
    );
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    await expect(
      provider.createComment('id', 'access-token', 'video-1', 'hello', {} as any)
    ).rejects.toBe(typed);
  });

  it('treats a 5xx response after the insert as ambiguous and tells the user to check YouTube', async () => {
    const failure = Object.assign(new Error('Backend Error'), {
      response: { status: 503 },
    });
    const mockThreadInsert = vi.fn().mockRejectedValue(failure);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);
    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check YouTube before retrying');
  });

  it('treats a network failure without a response as ambiguous and redacts logged credentials', async () => {
    const failure = new Error(
      'request to https://www.googleapis.com/youtube/v3/commentThreads?access_token=secret-token failed'
    );
    const mockThreadInsert = vi.fn().mockRejectedValue(failure);
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: mockThreadInsert },
      comments: { insert: vi.fn() },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .createComment('id', 'access-token', 'video-1', 'hello', {} as any)
      .catch((err) => err);
    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check YouTube before retrying');
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('access_token=[REDACTED]');
    expect(logged).not.toContain('secret-token');
  });
});

describe('YoutubeProvider.replyToComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: TestRefreshTokenError,
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({
        metadata: async () => ({ width: 100, height: 100 }),
      })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response('media-bytes')) as any,
    } as any);
  });

  it('inserts a reply and returns the created comment id', async () => {
    const mockCommentInsert = vi.fn().mockResolvedValue({
      data: {
        id: 'reply-1',
        snippet: {
          authorChannelId: { value: 'channel-1' },
          authorDisplayName: 'Author',
          authorChannelUrl: 'https://youtube.com/@author',
          authorProfileImageUrl: 'https://img.example/a.png',
          textOriginal: 'hello',
          publishedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: mockCommentInsert },
    });
    const provider = new YoutubeProvider();
    const result = await provider.replyToComment(
      'id',
      'access-token',
      'video-1',
      'parent-1',
      'hello',
      {} as any
    );

    expect(mockCommentInsert).toHaveBeenCalledWith({
      part: ['snippet'],
      requestBody: {
        snippet: { parentId: 'parent-1', textOriginal: 'hello' },
      },
    });
    expect(result).toMatchObject({
      platformCommentId: 'reply-1',
      parentPlatformCommentId: 'parent-1',
    });
  });

  it('throws typed ambiguity instead of returning an empty id when YouTube omits the reply id', async () => {
    const mockCommentInsert = vi.fn().mockResolvedValue({
      data: { snippet: { textOriginal: 'hello' } },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: mockCommentInsert },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toBe(
      'YouTube may have posted the comment, but the response could not be confirmed. Check YouTube before retrying to avoid posting a duplicate.'
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('missing comment id')
    );
  });

  it('treats a 5xx reply response as typed ambiguity', async () => {
    const failure = Object.assign(new Error('Backend Error'), {
      response: { status: 503 },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(failure) },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);
    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check YouTube before retrying');
  });

  it('treats a lost reply response as typed ambiguity', async () => {
    const failure = new Error(
      'request to https://www.googleapis.com/youtube/v3/comments?access_token=secret-token failed'
    );
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(failure) },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);
    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check YouTube before retrying');
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('access_token=[REDACTED]');
    expect(logged).not.toContain('secret-token');
  });

  it('converts a definite pre-write 4xx reply rejection into a sanitized BadBody error', async () => {
    const rejection = Object.assign(
      new Error(
        'YouTube rejected the request: https://www.googleapis.com/youtube/v3/comments?access_token=secret-token'
      ),
      { response: { status: 400, data: { error: { message: 'bad content' } } } }
    );
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(rejection) },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBe(rejection);
    expect(error.message).toBe(
      'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.'
    );
    expect(error.message).not.toContain('secret-token');
  });

  it('maps a 401 reply rejection to RefreshTokenError', async () => {
    const rejection = Object.assign(new Error('Unauthorized'), {
      response: { status: 401 },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(rejection) },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).toBe(
      'Token expired or invalid, please reconnect your YouTube account.'
    );
  });

  it('maps a 403 comments-disabled reply rejection to BadBody without asking to reconnect', async () => {
    const rejection = Object.assign(
      new Error(
        'YouTube rejected the request: https://www.googleapis.com/youtube/v3/comments?access_token=secret-token'
      ),
      {
        response: {
          status: 403,
          data: {
            error: {
              code: 403,
              message: 'The video has comments disabled.',
              errors: [{ reason: 'commentsDisabled' }],
            },
          },
        },
      }
    );
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(rejection) },
    });
    const provider = new YoutubeProvider();
    const logSpy = vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).not.toMatch(/reconnect/i);
    expect(error.message).not.toContain('secret-token');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('access_token=[REDACTED]')
    );
  });

  it('maps a 403 insufficient-permission reply rejection to BadBody without asking to reconnect', async () => {
    const rejection = Object.assign(new Error('Forbidden'), {
      response: {
        status: 403,
        data: {
          error: {
            code: 403,
            message: 'Request had insufficient authentication scopes.',
            errors: [{ reason: 'insufficientPermissions' }],
          },
        },
      },
    });
    (google.youtube as any).mockReturnValue({
      commentThreads: { insert: vi.fn() },
      comments: { insert: vi.fn().mockRejectedValue(rejection) },
    });
    const provider = new YoutubeProvider();
    vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

    const error = await provider
      .replyToComment('id', 'access-token', 'video-1', 'parent-1', 'hello', {} as any)
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect(error).not.toBeInstanceOf(TestRefreshTokenError);
    expect(error.message).not.toMatch(/reconnect/i);
  });
});

describe('YoutubeProvider comment likes capability', () => {
  it('advertises likes as unsupported and exposes no likeComment stub', () => {
    const provider = new YoutubeProvider();

    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
    });
    expect((provider as any).likeComment).toBeUndefined();
  });
});
