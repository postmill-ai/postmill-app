import { describe, it, expect, vi, beforeEach } from 'vitest';

// Bluesky provider remediation tests:
// - FETCH-05: image downloads route through safeFetch (SSRF/public-URL validation).
// - POLL-07: video blob polling is capped and fails terminally when the cap is hit.

const h = vi.hoisted(() => ({
  getJobStatusMock: vi.fn(),
  postArgs: [] as any[],
  loginArgs: [] as any[],
  agentOpts: [] as any[],
  serviceAuthArgs: [] as any[],
  getAuthorFeedMock: vi.fn(),
}));

vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    safeFetch: vi.fn(async () => new Response('ok', { status: 200 })),
  };
});

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedDecryption: () =>
      JSON.stringify({
        service: 'https://bsky.social',
        identifier: 'me.bsky.social',
        password: 'app-password',
      }),
  },
}));

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    metadata: vi.fn().mockResolvedValue({ width: 100, height: 100 }),
    resize: vi.fn(function (this: any) {
      return this;
    }),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from('resized-image')),
  })),
}));

vi.mock('@atproto/api', () => ({
  BskyAgent: class {
    dispatchUrl = new URL('https://bsky.social');
    session = { did: 'did:plc:abc', handle: 'me.bsky.social' };
    constructor(public opts: any) {
      h.agentOpts.push(opts);
    }
    async login(args: any) {
      h.loginArgs.push(args);
      return {
        data: {
          accessJwt: 'access-jwt',
          refreshJwt: 'refresh-jwt',
          handle: 'me.bsky.social',
          did: 'did:plc:abc',
        },
      };
    }
    async getProfile() {
      return {
        data: { displayName: 'User', handle: 'me.bsky.social', avatar: '' },
      };
    }
    async post(record: any) {
      h.postArgs.push(record);
      return { cid: 'cid-1', uri: 'at://did:plc:abc/app.bsky.feed.post/xyz' };
    }
    async uploadBlob() {
      return { data: { blob: { $link: 'blob-ref' } } };
    }
    app = {
      bsky: {
        feed: {
          getAuthorFeed: h.getAuthorFeedMock,
        },
      },
    };
    com = {
      atproto: {
        server: {
          getServiceAuth: async (args: any) => {
            h.serviceAuthArgs.push(args);
            return {
              data: { token: 'service-token' },
            };
          },
        },
      },
    };
  },
  AtpAgent: class {
    service: string;
    constructor(opts: any) {
      this.service = opts.service;
    }
    app = {
      bsky: {
        video: {
          getJobStatus: h.getJobStatusMock,
        },
      },
    };
  },
  RichText: class {
    text: string;
    facets: any[] = [];
    constructor(o: any) {
      this.text = o.text;
    }
    async detectFacets() {}
  },
  AppBskyEmbedVideo: {},
  AppBskyVideoDefs: {},
  BlobRef: class {},
}));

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

import { safeFetch, setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { BlueskyProvider } from './social.adapter';

beforeEach(() => {
  vi.clearAllMocks();
  h.postArgs.length = 0;
  h.loginArgs.length = 0;
  h.agentOpts.length = 0;
  h.serviceAuthArgs.length = 0;
  h.getJobStatusMock.mockReset();
  h.getAuthorFeedMock.mockReset();

  setSocialFetchPorts({
    getVpnDispatcher: (): any => undefined,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async (): Promise<boolean> => true,
    undiciFetch: (async (): Promise<any> => new Response()) as any,
    RefreshTokenError: class extends Error {},
    BadBodyError: TestBadBody,
    timer: (async (): Promise<any> => undefined) as any,
    sharp: (() => ({
      metadata: async () => ({ width: 100, height: 100 }),
      resize: function (this: any) {
        return this;
      },
      toBuffer: async () => Buffer.from('resized-image'),
    })) as any,
    readOrFetch: (async () => Buffer.from('x')) as any,
    safeFetch: safeFetch as any,
  } as any);
});

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

describe('BlueskyProvider.authenticate (S-19)', () => {
  it('accepts a valid callback payload', async () => {
    const provider = new BlueskyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://bsky.social',
        identifier: 'me.bsky.social',
        password: 'app-password',
      }),
      codeVerifier: 'x',
    });
    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('me.bsky.social');
  });

  it('rejects non-https service', async () => {
    const provider = new BlueskyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'http://bsky.social',
        identifier: 'me.bsky.social',
        password: 'app-password',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects localhost service', async () => {
    const provider = new BlueskyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://localhost',
        identifier: 'me.bsky.social',
        password: 'app-password',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new BlueskyProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new BlueskyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ service: 'https://bsky.social' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('BlueskyProvider remediation', () => {
  it('fails with an actionable error when the channel has no stored credentials', async () => {
    // Demo-fixture / never-connected rows have an empty customInstanceDetails.
    // The guard must fire BEFORE fixedDecryption so the log says "reconnect the
    // channel" instead of the misleading "not v2:-encrypted" throw.
    const provider = new BlueskyProvider();
    const err = await provider
      .post(
        'me.bsky.social',
        'unused-access-token',
        [{ id: 'p1', message: 'hi', media: [], settings: {} } as any],
        { customInstanceDetails: '' } as any
      )
      .then(
        () => null,
        (e) => e
      );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('no stored credentials');
  });

  it('FETCH-05: routes image downloads through safeFetch', async () => {
    const imageUrl = 'https://cdn.example.com/image.png';
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === imageUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(8),
        };
      }
      return { ok: false, status: 404 };
    });

    const provider = new BlueskyProvider();
    await provider.post(
      'me.bsky.social',
      'unused-access-token',
      [
        {
          id: 'p1',
          message: 'hello bluesky world',
          media: [{ path: imageUrl }],
          settings: {},
        } as any,
      ],
      { customInstanceDetails: 'encrypted' } as any
    );

    expect((safeFetch as any).mock.calls.some((c: any[]) => c[0] === imageUrl)).toBe(true);
    expect(h.agentOpts[0]).toEqual({ service: 'https://bsky.social' });
    expect(h.postArgs[0].text).toBe('hello bluesky world');
  });

  it('POLL-07: caps video blob polling and fails terminally after max attempts', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url.includes('app.bsky.video.uploadVideo')) {
        return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 });
      }
      return new Response('media-bytes', { status: 200 });
    });

    h.getJobStatusMock.mockResolvedValue({
      data: {
        jobStatus: { state: 'JOB_STATE_CREATED' },
      },
    });

    const provider = new BlueskyProvider();
    const err = await provider
      .post(
        'me.bsky.social',
        'unused-access-token',
        [
          {
            id: 'p1',
            message: 'video post',
            media: [{ path: videoUrl }],
            settings: {},
          } as any,
        ],
        { customInstanceDetails: 'encrypted' } as any
      )
      .then(
        () => null,
        (e) => e
      );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toBe(
      'Could not upload video, blob processing timed out'
    );
    expect(h.getJobStatusMock).toHaveBeenCalledTimes(20);
    expect(h.getJobStatusMock).toHaveBeenLastCalledWith({ jobId: 'job-1' });
  });

  it('resolves the service-auth audience from the account PDS DID doc', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url.startsWith('https://plc.directory/')) {
        // Accounts on sharded bsky.network PDSes: the entryway host
        // (bsky.social) is NOT the token audience (observed live:
        // "invalid token audience ... should be the user's PDS DID").
        return new Response(
          JSON.stringify({
            service: [
              {
                id: '#atproto_pds',
                type: 'AtprotoPersonalDataServer',
                serviceEndpoint: 'https://discina.us-west.host.bsky.network',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('app.bsky.video.uploadVideo')) {
        return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 });
      }
      return new Response('media-bytes', { status: 200 });
    });

    h.getJobStatusMock.mockResolvedValue({
      data: {
        jobStatus: { state: 'JOB_STATE_COMPLETED', blob: { $link: 'vid-blob' } },
      },
    });

    const provider = new BlueskyProvider();
    const result = await provider.post(
      'me.bsky.social',
      'unused-access-token',
      [
        {
          id: 'p1',
          message: 'video post',
          media: [{ path: videoUrl }],
          settings: {},
        } as any,
      ],
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(h.serviceAuthArgs[0].aud).toBe(
      'did:web:discina.us-west.host.bsky.network'
    );
    expect(result[0].status).toBe('completed');
  });

  it('surfaces the real reason when the video service rejects the upload (200 + error payload)', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url.includes('app.bsky.video.uploadVideo')) {
        // The video service answers rejections with HTTP 200 and an error
        // payload (observed live: unconfirmed_email surfaced downstream as a
        // misleading XRPCError "missing jobId").
        return new Response(
          JSON.stringify({ did: '', error: 'unconfirmed_email', jobId: '', state: '' }),
          { status: 200 }
        );
      }
      return new Response('media-bytes', { status: 200 });
    });

    const provider = new BlueskyProvider();
    const err = await provider
      .post(
        'me.bsky.social',
        'unused-access-token',
        [
          {
            id: 'p1',
            message: 'video post',
            media: [{ path: videoUrl }],
            settings: {},
          } as any,
        ],
        { customInstanceDetails: 'encrypted' } as any
      )
      .then(
        () => null,
        (e) => e
      );

    const text = `${(err as Error)?.message} ${(err as TestBadBody)?.reason}`;
    expect(text).toContain('unconfirmed_email');
  });
});

describe('BlueskyProvider.listPublishedPosts', () => {
  it('maps the author feed and preserves video posters without importing media', async () => {
    h.getAuthorFeedMock.mockResolvedValue({
      data: {
        feed: [
          {
            post: {
              uri: 'at://did:plc:abc/app.bsky.feed.post/post-1',
              author: { did: 'did:plc:abc' },
              record: {
                text: 'hello',
                createdAt: '2026-02-15T12:00:00.000Z',
              },
              embed: {
                $type: 'app.bsky.embed.recordWithMedia#view',
                media: {
                  $type: 'app.bsky.embed.video#view',
                  playlist: 'https://video.example.com/playlist.m3u8',
                  thumbnail: 'https://video.example.com/poster.jpg',
                },
              },
            },
          },
          {
            reason: { $type: 'app.bsky.feed.defs#reasonRepost' },
            post: {
              uri: 'at://did:plc:abc/app.bsky.feed.post/repost',
              record: { text: 'repost', createdAt: '2026-02-15T11:00:00.000Z' },
            },
          },
          {
            post: {
              uri: 'at://did:plc:abc/app.bsky.feed.post/old',
              record: { text: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
            },
          },
        ],
      },
    });
    const provider = new BlueskyProvider();

    const result = await provider.listPublishedPosts(
      'did:plc:abc',
      'unused',
      new Date('2026-02-01T00:00:00.000Z'),
      50,
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(h.getAuthorFeedMock).toHaveBeenCalledWith({
      actor: 'did:plc:abc',
      limit: 50,
      filter: 'posts_no_replies',
    });
    expect(result).toEqual([{
      id: 'at://did:plc:abc/app.bsky.feed.post/post-1',
      url: 'https://bsky.app/profile/did:plc:abc/post/post-1',
      text: 'hello',
      publishedAt: '2026-02-15T12:00:00.000Z',
      media: [{
        type: 'video',
        path: 'https://video.example.com/playlist.m3u8',
        thumbnail: 'https://video.example.com/poster.jpg',
      }],
    }]);
  });
});
