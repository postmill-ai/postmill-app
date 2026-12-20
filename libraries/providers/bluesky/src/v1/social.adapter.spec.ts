import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BlueskyDto } from '@postmill-ai/provider-kernel';

// Bluesky provider remediation tests:
// - Agent and media HTTP uses the channel-aware SocialAbstract transport.
// - POLL-07: video blob polling is capped and fails terminally when the cap is hit.

const h = vi.hoisted(() => ({
  getJobStatusMock: vi.fn(),
  getPostThreadMock: vi.fn(),
  postArgs: [] as any[],
  loginArgs: [] as any[],
  loginMock: vi.fn(),
  agentOpts: [] as any[],
  serviceAuthArgs: [] as any[],
  getAuthorFeedMock: vi.fn(),
  deleteLikeMock: vi.fn(),
}));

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
      return h.loginMock(args);
    }
    async getProfile() {
      return {
        data: { displayName: 'User', handle: 'me.bsky.social', avatar: '' },
      };
    }
    async getPostThread(args: any) {
      return (
        (await h.getPostThreadMock(args)) ?? {
          data: { thread: { post: { likeCount: 0 } } },
        }
      );
    }
    async searchActors() {
      return { data: { actors: [] as any[] } };
    }
    async post(record: any) {
      h.postArgs.push(record);
      return { cid: 'cid-1', uri: 'at://did:plc:abc/app.bsky.feed.post/xyz' };
    }
    async uploadBlob() {
      return { data: { blob: { $link: 'blob-ref' } } };
    }
    async deleteLike(uri: string) {
      return h.deleteLikeMock(uri);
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
      h.agentOpts.push(opts);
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
  override name = 'BadBodyError';
  constructor(
    public provider: string,
    public body: string,
    public raw: unknown,
    public reason: string,
    public status?: number
  ) {
    super(reason);
  }
}

class TestRefreshToken extends Error {
  override name = 'RefreshTokenError';
  constructor(public provider = 'bluesky') {
    super('refresh token expired');
  }
}

import {
  safeFetch,
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { BlueskyProvider } from './social.adapter';

beforeEach(() => {
  vi.clearAllMocks();
  h.postArgs.length = 0;
  h.loginArgs.length = 0;
  h.loginMock.mockReset();
  h.loginMock.mockResolvedValue({
    data: {
      accessJwt: 'access-jwt',
      refreshJwt: 'refresh-jwt',
      handle: 'me.bsky.social',
      did: 'did:plc:abc',
    },
  });
  h.agentOpts.length = 0;
  h.serviceAuthArgs.length = 0;
  h.getJobStatusMock.mockReset();
  h.getAuthorFeedMock.mockReset();
  h.getPostThreadMock.mockReset();
  h.getPostThreadMock.mockResolvedValue({
    data: { thread: { post: { likeCount: 0 } } },
  });
  h.deleteLikeMock.mockReset();

  installPorts();
});

function installPorts(
  isSafePublicHttpsUrl: (url: string) => Promise<boolean> = async () => true,
  getVpnDispatcher: () => any = () => undefined,
  undiciFetch: any = async (): Promise<any> => new Response()
) {
  setSocialFetchPorts({
    getVpnDispatcher,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl,
    undiciFetch,
    RefreshTokenError: TestRefreshToken,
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
}

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

describe('BlueskyProvider.authenticate (S-19)', () => {
  it('accepts a valid callback payload and injects the channel transport', async () => {
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response('{}'));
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
    expect(h.agentOpts[0]).toEqual({
      service: 'https://bsky.social',
      fetch: expect.any(Function),
    });
    await h.agentOpts[0].fetch('https://bsky.social/xrpc/test');
    expect(transport).toHaveBeenCalledWith(
      'https://bsky.social/xrpc/test',
      undefined,
      'bluesky'
    );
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
  it('declares the settings DTO so thread-finisher settings survive sanitization', () => {
    const provider = new BlueskyProvider();

    expect(provider.dto).toBe(BlueskyDto);
  });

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

  it('injects the channel transport into every account and public agent', async () => {
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response('{}'));
    const integration = { customInstanceDetails: 'encrypted' } as any;

    await provider.post(
      'me.bsky.social',
      'unused-access-token',
      [{ id: 'p1', message: 'hello', media: [], settings: {} } as any],
      integration
    );
    await provider.autoRepostPost(integration, 'at://post/1', {
      likesAmount: '1',
    });
    await provider.autoPlugPost(integration, 'at://post/1', {
      likesAmount: '1',
      post: 'follow up',
    });
    await provider.mention('token', { query: 'user' }, 'integration', integration);
    (provider as any).getPublicAgent();

    expect(h.agentOpts).toHaveLength(5);
    for (const [index, options] of h.agentOpts.entries()) {
      expect(options.fetch).toBe((provider as any).agentFetch);
      await options.fetch(`https://bsky.social/xrpc/test-${index}`, {
        method: 'GET',
      });
      expect(transport).toHaveBeenNthCalledWith(
        index + 1,
        `https://bsky.social/xrpc/test-${index}`,
        { method: 'GET' },
        'bluesky'
      );
    }
  });

  it('routes image downloads through the channel transport', async () => {
    const imageUrl = 'https://cdn.example.com/image.png';
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: string) => {
        if (url === imageUrl) {
          return new Response(new ArrayBuffer(8), { status: 200 });
        }
        return new Response(null, { status: 404 });
      });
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

    expect(transport).toHaveBeenCalledWith(
      imageUrl,
      { validateRedirects: true },
      'bluesky'
    );
    expect(h.agentOpts[0]).toEqual({
      service: 'https://bsky.social',
      fetch: expect.any(Function),
    });
    expect(h.postArgs[0].text).toBe('hello bluesky world');
  });

  it('rejects a non-HTTPS image URL before calling the transport', async () => {
    installPorts(async (url) => url.startsWith('https://'));
    const imageUrl = 'http://cdn.example.com/image.png';
    const provider = new BlueskyProvider();
    const transport = vi.spyOn(provider, 'fetch');

    await expect(
      provider.post(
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
      )
    ).rejects.toThrow('Blocked URL');

    expect(transport.mock.calls.some(([url]) => url === imageUrl)).toBe(false);
  });

  it('rejects a non-HTTPS video URL before calling the transport', async () => {
    installPorts(async (url) => url.startsWith('https://'));
    const videoUrl = 'http://cdn.example.com/video.mp4';
    const provider = new BlueskyProvider();
    const transport = vi.spyOn(provider, 'fetch');

    await expect(
      provider.post(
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
    ).rejects.toThrow('Blocked URL');

    expect(transport.mock.calls.some(([url]) => url === videoUrl)).toBe(false);
  });

  it.each(['image', 'video'] as const)(
    'rejects an unsafe %s redirect before dispatching it over VPN',
    async (mediaType) => {
      const mediaUrl = `https://cdn.example.com/media.${mediaType === 'image' ? 'png' : 'mp4'}`;
      const redirectUrl = 'http://127.0.0.1/private';
      const vpnDispatcher = { vpn: true };
      const isSafePublicHttpsUrl = vi.fn(async (url: string) =>
        url.startsWith('https://')
      );
      const undiciFetch = vi.fn(async (url: string, _init?: any) => {
        if (url.startsWith('https://plc.directory/')) {
          return new Response(null, { status: 404 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: redirectUrl },
        });
      });
      installPorts(
        isSafePublicHttpsUrl,
        () => vpnDispatcher,
        undiciFetch
      );
      const provider = new BlueskyProvider();

      await expect(
        provider.post(
          'me.bsky.social',
          'unused-access-token',
          [
            {
              id: 'p1',
              message: `${mediaType} post`,
              media: [{ path: mediaUrl }],
              settings: {},
            } as any,
          ],
          { customInstanceDetails: 'encrypted' } as any
        )
      ).rejects.toThrow('Blocked URL');

      const mediaCalls = undiciFetch.mock.calls.filter(
        ([url]) => url === mediaUrl
      );
      expect(mediaCalls).toHaveLength(1);
      expect(mediaCalls[0][1]).toMatchObject({
        dispatcher: vpnDispatcher,
        redirect: 'manual',
      });
      expect(
        undiciFetch.mock.calls.some(([url]) => url === redirectUrl)
      ).toBe(false);
    }
  );

  it('POLL-07: caps video blob polling and fails terminally after max attempts', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: string) => {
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

    expect(transport).toHaveBeenCalledWith(
      videoUrl,
      { validateRedirects: true },
      'bluesky'
    );
    expect(h.agentOpts.at(-1)).toEqual({
      service: 'https://video.bsky.app',
      fetch: (provider as any).agentFetch,
    });
    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toBe(
      'Could not upload video, blob processing timed out'
    );
    expect(h.getJobStatusMock).toHaveBeenCalledTimes(20);
    expect(h.getJobStatusMock).toHaveBeenLastCalledWith({ jobId: 'job-1' });
  });

  it('strips the query string from the video upload name', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4?x=1';
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: string) => {
        if (url.includes('app.bsky.video.uploadVideo')) {
          return new Response(JSON.stringify({ jobId: 'job-1' }), {
            status: 200,
          });
        }
        return new Response('media-bytes', { status: 200 });
      });

    h.getJobStatusMock.mockResolvedValue({
      data: {
        jobStatus: {
          state: 'JOB_STATE_COMPLETED',
          blob: { $link: 'vid-blob' },
        },
      },
    });

    await provider.post(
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

    const uploadCall = transport.mock.calls.find(([url]) =>
      String(url).includes('app.bsky.video.uploadVideo')
    );
    expect(new URL(String(uploadCall![0])).searchParams.get('name')).toBe(
      'video.mp4'
    );
    expect(transport).toHaveBeenCalledWith(
      videoUrl,
      { validateRedirects: true },
      'bluesky'
    );
  });

  it('resolves the service-auth audience from the account PDS DID doc', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    const provider = new BlueskyProvider();
    const transport = vi
      .spyOn(provider, 'fetch')
      .mockImplementation(async (url: string) => {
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

    expect(transport).toHaveBeenCalledWith(
      'https://plc.directory/did:plc:abc',
      undefined,
      'bluesky'
    );
    expect(transport).toHaveBeenCalledWith(
      expect.stringContaining('app.bsky.video.uploadVideo'),
      expect.objectContaining({ method: 'POST', timeoutMs: 300_000 }),
      'bluesky'
    );
    expect(h.serviceAuthArgs[0].aud).toBe(
      'did:web:discina.us-west.host.bsky.network'
    );
    expect(result[0].status).toBe('completed');
  });

  it('surfaces the real reason when the video service rejects the upload (200 + error payload)', async () => {
    const videoUrl = 'https://cdn.example.com/video.mp4';
    const provider = new BlueskyProvider();
    vi.spyOn(provider, 'fetch').mockImplementation(async (url: string) => {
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


describe('BlueskyProvider.fetchComments', () => {
  it('marks the connected account own replies as own and leaves third-party replies unchanged', async () => {
    const root = 'at://did:plc:abc/app.bsky.feed.post/root';
    const customer = `${root}/customer`;
    h.getPostThreadMock.mockResolvedValue({
      data: {
        thread: {
          replies: [
            {
              post: {
                uri: `${root}/own-follow-up`,
                author: { did: 'did:plc:abc', handle: 'me.bsky.social' },
                record: {
                  text: 'Part 2 of the thread',
                  createdAt: '2026-12-12T10:00:00.000Z',
                  reply: { parent: { uri: root } },
                },
                indexedAt: '2026-12-12T10:00:01.000Z',
              },
            },
            {
              post: {
                uri: customer,
                author: { did: 'did:plc:customer', handle: 'customer.bsky.social' },
                record: {
                  text: 'A customer question',
                  createdAt: '2026-12-12T10:01:00.000Z',
                  reply: { parent: { uri: root } },
                },
                indexedAt: '2026-12-12T10:01:01.000Z',
              },
              replies: [
                {
                  post: {
                    uri: `${root}/own-answer`,
                    author: { did: 'did:plc:abc', handle: 'me.bsky.social' },
                    record: {
                      text: 'Our answer',
                      createdAt: '2026-12-12T10:02:00.000Z',
                      reply: { parent: { uri: customer } },
                    },
                    indexedAt: '2026-12-12T10:02:01.000Z',
                  },
                },
              ],
            },
          ],
        },
      },
    });

    const provider = new BlueskyProvider();
    const result = await provider.fetchComments(
      'did:plc:abc',
      'token',
      root,
      undefined,
      { internalId: 'did:plc:abc', customInstanceDetails: 'encrypted' } as any,
    );

    expect(result.comments).toHaveLength(3);
    expect(result.comments[0]).toMatchObject({
      platformCommentId: `${root}/own-follow-up`,
      content: 'Part 2 of the thread',
      isOwn: true,
    });
    expect(result.comments[1]).toMatchObject({
      platformCommentId: customer,
      content: 'A customer question',
    });
    expect(result.comments[1].isOwn).toBeUndefined();
    expect(result.comments[2]).toMatchObject({
      platformCommentId: `${root}/own-answer`,
      content: 'Our answer',
      isOwn: true,
    });
  });
});

describe('BlueskyProvider.deletePost', () => {
  it('deletes the stored AT URI through the authenticated agent', async () => {
    const deletePost = vi.fn().mockResolvedValue(undefined);
    const provider = new BlueskyProvider();
    (provider as any).getAgent = vi.fn().mockResolvedValue({ deletePost });

    const result = await provider.deletePost(
      'did:plc:abc',
      'token',
      { id: 'post-1', releaseId: 'at://did:plc:abc/app.bsky.feed.post/abc' },
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(deletePost).toHaveBeenCalledWith('at://did:plc:abc/app.bsky.feed.post/abc');
    expect(result).toEqual({ status: 'deleted' });
  });

  it('maps a missing record to already_deleted', async () => {
    const deletePost = vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    const provider = new BlueskyProvider();
    (provider as any).getAgent = vi.fn().mockResolvedValue({ deletePost });

    const result = await provider.deletePost(
      'did:plc:abc',
      'token',
      { id: 'post-1', releaseId: 'at://did:plc:abc/app.bsky.feed.post/abc' },
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(result).toEqual({ status: 'already_deleted' });
    expect(result).toEqual({ status: 'already_deleted' });
  });
});

describe('BlueskyProvider.listPublishedPosts', () => {
  it('maps the author feed and preserves video posters without importing media', async () => {
    h.getAuthorFeedMock.mockResolvedValue({
      data: {
        cursor: 'beyond-date-boundary',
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

    expect(h.getAuthorFeedMock).toHaveBeenCalledTimes(1);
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

  it('follows cursors past reposts until enough original posts are collected', async () => {
    h.getAuthorFeedMock
      .mockResolvedValueOnce({
        data: {
          cursor: 'page-2',
          feed: [
            {
              post: {
                uri: 'at://did:plc:abc/app.bsky.feed.post/post-1',
                author: { did: 'did:plc:abc' },
                record: { text: 'first', createdAt: '2026-02-15T12:00:00.000Z' },
              },
            },
            {
              reason: { $type: 'app.bsky.feed.defs#reasonRepost' },
              post: {
                uri: 'at://did:plc:abc/app.bsky.feed.post/repost',
                record: { text: 'repost', createdAt: '2026-02-15T11:00:00.000Z' },
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          feed: [{
            post: {
              uri: 'at://did:plc:abc/app.bsky.feed.post/post-2',
              author: { did: 'did:plc:abc' },
              record: { text: 'second', createdAt: '2026-02-15T10:00:00.000Z' },
            },
          }],
        },
      });
    const provider = new BlueskyProvider();

    const result = await provider.listPublishedPosts(
      'did:plc:abc',
      'unused',
      new Date('2026-02-01T00:00:00.000Z'),
      2,
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(h.getAuthorFeedMock).toHaveBeenCalledTimes(2);
    expect(h.getAuthorFeedMock).toHaveBeenNthCalledWith(2, {
      actor: 'did:plc:abc',
      limit: 2,
      filter: 'posts_no_replies',
      cursor: 'page-2',
    });
    expect(result.map((post) => post.id)).toEqual([
      'at://did:plc:abc/app.bsky.feed.post/post-1',
      'at://did:plc:abc/app.bsky.feed.post/post-2',
    ]);
  });

  it('stops paging at a repost older than since', async () => {
    const cursors = ['page-2', 'page-3', 'page-4', 'page-5', undefined];
    let page = 0;
    h.getAuthorFeedMock.mockImplementation(async () => {
      const cursor = cursors[page++];
      return {
        data: {
          cursor,
          feed: [{
            reason: {
              $type: 'app.bsky.feed.defs#reasonRepost',
              indexedAt: '2026-01-01T00:00:00.000Z',
            },
            post: {
              uri: 'at://did:plc:abc/app.bsky.feed.post/repost',
              record: { text: 'repost', createdAt: '2026-02-15T11:00:00.000Z' },
            },
          }],
        },
      };
    });
    const provider = new BlueskyProvider();

    const result = await provider.listPublishedPosts(
      'did:plc:abc',
      'unused',
      new Date('2026-02-01T00:00:00.000Z'),
      50,
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(h.getAuthorFeedMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual([]);
  });
});

describe('BlueskyProvider.likeComment unlike viewer state (KAN-1226)', () => {
  const integration = { customInstanceDetails: 'encrypted' } as any;

  it('deletes the account like reported by the authenticated thread view', async () => {
    h.getPostThreadMock.mockResolvedValueOnce({
      data: {
        thread: { post: { viewer: { like: 'at://like/mine' } } },
      },
    });

    const provider = new BlueskyProvider();
    const result = await provider.likeComment(
      'me.bsky.social',
      'tok',
      'at://post/1',
      'at://comment/1',
      false,
      integration
    );

    expect(result).toEqual({ liked: false });
    expect(h.getPostThreadMock).toHaveBeenCalledWith({
      uri: 'at://comment/1',
      depth: 0,
      parentHeight: 0,
    });
    expect(h.deleteLikeMock).toHaveBeenCalledWith('at://like/mine');
  });

  it('reports an unlike when Bluesky confirms the account has no like', async () => {
    h.getPostThreadMock.mockResolvedValueOnce({
      data: { thread: { post: { viewer: {} } } },
    });

    const provider = new BlueskyProvider();
    const result = await provider.likeComment(
      'me.bsky.social',
      'tok',
      'at://post/1',
      'at://comment/1',
      false,
      integration
    );

    expect(result).toEqual({ liked: false });
    expect(h.deleteLikeMock).not.toHaveBeenCalled();
  });

  it('rejects when deleteLike fails instead of reporting a successful unlike', async () => {
    h.getPostThreadMock.mockResolvedValueOnce({
      data: {
        thread: { post: { viewer: { like: 'at://like/mine' } } },
      },
    });
    h.deleteLikeMock.mockRejectedValueOnce(new Error('delete failed'));

    const provider = new BlueskyProvider();
    await expect(
      provider.likeComment(
        'me.bsky.social',
        'tok',
        'at://post/1',
        'at://comment/1',
        false,
        integration
      )
    ).rejects.toThrow('delete failed');
  });
});

describe('BlueskyProvider plug metadata', () => {
  it('uses corrected repost and auto-plug copy', () => {
    const plugs = Reflect.getMetadata(
      'custom:plug',
      BlueskyProvider.prototype
    ) as any[];
    const repost = plugs.find((p) => p.methodName === 'autoRepostPost');
    const plug = plugs.find((p) => p.methodName === 'autoPlugPost');

    expect(repost.description).toBe(
      'When a post reaches a certain number of likes, repost it to increase engagement (1 week old posts)'
    );
    expect(plug.description).toBe(
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion'
    );
    expect(
      plug.fields.find((field: any) => field.name === 'likesAmount').description
    ).toBe('The amount of likes to trigger the plug');
  });
});

describe('BlueskyProvider custom fields', () => {
  const parseValidation = (validation: string) => {
    const match = validation.match(/^\/(.*)\/([a-z]*)$/);
    if (!match) throw new Error(`Unparseable validation: ${validation}`);
    return new RegExp(match[1], match[2]);
  };

  it('accepts service URLs with top-level domains longer than six characters', async () => {
    const fields = await new BlueskyProvider().customFields();
    const service = fields.find((field) => field.key === 'service')!;
    const regex = parseValidation(service.validation);

    expect(regex.test('https://bsky.social')).toBe(true);
    expect(regex.test('https://pds.technology')).toBe(true);
    expect(regex.test('https://pds.example.software')).toBe(true);
    expect(regex.test(`https://pds.${'a'.repeat(63)}`)).toBe(true);
    expect(regex.test(`https://pds.${'a'.repeat(64)}`)).toBe(false);
    expect(regex.test('not a url')).toBe(false);
  });
});

describe('BlueskyProvider.fetchComments', () => {
  it('requests the maximum thread depth and keeps replies deeper than six levels', async () => {
    const node = (level: number): any => ({
      post: {
        uri: `at://did:plc:abc/app.bsky.feed.post/reply-${level}`,
        cid: `cid-${level}`,
        author: { did: 'did:plc:abc', handle: 'me.bsky.social', displayName: 'User' },
        record: {
          text: `reply ${level}`,
          createdAt: '2024-01-01T00:00:00.000Z',
          ...(level > 1
            ? {
                reply: {
                  parent: {
                    uri: `at://did:plc:abc/app.bsky.feed.post/reply-${level - 1}`,
                  },
                },
              }
            : {}),
        },
        likeCount: 0,
        replyCount: 0,
      },
      replies: level < 8 ? [node(level + 1)] : [],
    });

    h.getPostThreadMock.mockResolvedValue({
      data: { thread: { replies: [node(1)] } },
    });

    const provider = new BlueskyProvider();
    const result = await provider.fetchComments(
      'id',
      'token',
      'at://did:plc:abc/app.bsky.feed.post/root',
      undefined,
      { customInstanceDetails: 'encrypted' } as any
    );

    expect(h.getPostThreadMock).toHaveBeenCalledWith(
      expect.objectContaining({
        uri: 'at://did:plc:abc/app.bsky.feed.post/root',
        depth: 1000,
      })
    );
    expect(result.comments).toHaveLength(8);
    expect(result.comments.map((c) => c.platformCommentId)).toContain(
      'at://did:plc:abc/app.bsky.feed.post/reply-8'
    );
    expect(result.complete).toBe(true);
  });
});

describe('BlueskyProvider.replyToComment outcomes', () => {
  const integration = {
    customInstanceDetails: 'encrypted',
    internalId: 'did:plc:abc',
  } as any;

  const reply = (provider: BlueskyProvider) =>
    provider.replyToComment(
      'me.bsky.social',
      'unused-token',
      'at://did:plc:abc/app.bsky.feed.post/root',
      'at://did:plc:abc/app.bsky.feed.post/parent',
      'hello',
      integration
    );

  const makeAgent = (
    overrides: Record<string, any> = {}
  ) => ({
    session: { did: 'did:plc:abc', handle: 'me.bsky.social' },
    getPostThread: vi.fn().mockResolvedValue({
      data: {
        thread: {
          post: {
            cid: 'parent-cid',
            record: {
              reply: {
                root: {
                  uri: 'at://did:plc:abc/app.bsky.feed.post/root',
                  cid: 'root-cid',
                },
              },
            },
          },
        },
      },
    }),
    post: vi.fn().mockResolvedValue({
      uri: 'at://did:plc:abc/app.bsky.feed.post/reply-1',
      cid: 'reply-cid',
    }),
    getProfile: vi.fn().mockResolvedValue({
      data: { displayName: 'User', avatar: 'https://cdn.example.com/avatar.png' },
    }),
    ...overrides,
  });

  const providerWithAgent = (agent: any) => {
    const provider = new BlueskyProvider();
    (provider as any).getAgent = vi.fn(async () => agent);
    return provider;
  };

  it('returns the created reply id and author profile', async () => {
    const provider = providerWithAgent(makeAgent());

    const result = await reply(provider);

    expect(result).toMatchObject({
      platformCommentId: 'at://did:plc:abc/app.bsky.feed.post/reply-1',
      parentPlatformCommentId:
        'at://did:plc:abc/app.bsky.feed.post/parent',
      author: {
        id: 'did:plc:abc',
        name: 'User',
        username: 'me.bsky.social',
        picture: 'https://cdn.example.com/avatar.png',
      },
      content: 'hello',
    });
  });

  it('classifies missing stored credentials as a definite reconnect BadBody error', async () => {
    const provider = new BlueskyProvider();

    const error = await provider
      .replyToComment(
        'me.bsky.social',
        'unused-token',
        'at://did:plc:abc/app.bsky.feed.post/root',
        'at://did:plc:abc/app.bsky.feed.post/parent',
        'hello',
        { customInstanceDetails: '', internalId: 'did:plc:abc' } as any
      )
      .catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBody);
    expect((error as TestBadBody).status).toBe(400);
    expect((error as Error).message).toContain('no stored credentials');
    expect((error as Error).message).toContain('reconnect the channel');
  });

  it.each([
    [
      'malformed decrypted JSON',
      () => 'not-json',
    ],
    [
      'undecryptable credentials',
      () => {
        throw new Error('not v2:-encrypted');
      },
    ],
    [
      'missing required credential fields',
      () =>
        JSON.stringify({
          service: 'https://bsky.social',
          identifier: 'me.bsky.social',
        }),
    ],
  ])(
    'classifies %s as a definite reconnect BadBody error',
    async (_label, decrypted) => {
      vi.spyOn(AuthService, 'fixedDecryption').mockImplementationOnce(
        decrypted as any
      );
      const provider = new BlueskyProvider();

      const error = await reply(provider).catch((err) => err);

      expect(error).toBeInstanceOf(TestBadBody);
      expect((error as TestBadBody).status).toBe(400);
      expect((error as Error).message).toContain('reconnect the channel');
    }
  );

  it('rethrows a login rate-limit error unchanged', async () => {
    const rateLimit = new SocialRateLimitError(
      'bluesky',
      429,
      'Bluesky is rate-limiting requests'
    );
    h.loginMock.mockRejectedValueOnce(
      Object.assign(new Error('Rate limited'), {
        status: 429,
        cause: rateLimit,
      })
    );
    const provider = new BlueskyProvider();

    await expect(reply(provider)).rejects.toBe(rateLimit);
  });

  it('treats a lost login response as ambiguous', async () => {
    h.loginMock.mockRejectedValueOnce(
      Object.assign(new Error('socket hang up'), {
        cause: new Error('socket hang up'),
      })
    );
    const provider = new BlueskyProvider();

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain(
      'Bluesky did not confirm whether the reply was posted'
    );
  });

  it('treats a login 5xx response as ambiguous and preserves the status', async () => {
    h.loginMock.mockRejectedValueOnce(
      new TestBadBody('bluesky', '{}', {}, 'server error', 502)
    );
    const provider = new BlueskyProvider();

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(502);
  });

  it('rethrows a login refresh-token error unchanged', async () => {
    const refreshError = new TestRefreshToken('bluesky');
    h.loginMock.mockRejectedValueOnce(refreshError);
    const provider = new BlueskyProvider();

    await expect(reply(provider)).rejects.toBe(refreshError);
  });

  it('rethrows a definite login 4xx rejection unchanged', async () => {
    const rejection = new TestBadBody(
      'bluesky',
      '{}',
      {},
      'Invalid identifier or password',
      400
    );
    h.loginMock.mockRejectedValueOnce(rejection);
    const provider = new BlueskyProvider();

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('rethrows a definite 403 BadBody error unchanged', async () => {
    const rejection = new TestBadBody(
      'bluesky',
      '{}',
      {},
      'Bluesky rejected the reply',
      403
    );
    const provider = providerWithAgent(
      makeAgent({ post: vi.fn().mockRejectedValue(rejection) })
    );

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('unwraps a definite 403 XRPC error to its typed BadBody cause', async () => {
    const rejection = new TestBadBody(
      'bluesky',
      '{}',
      {},
      'Bluesky rejected the reply',
      403
    );
    const wrapped = Object.assign(new Error('Forbidden'), {
      status: 403,
      cause: rejection,
    });
    const provider = providerWithAgent(
      makeAgent({ post: vi.fn().mockRejectedValue(wrapped) })
    );

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('rethrows a rate-limit error unchanged', async () => {
    const rateLimit = new SocialRateLimitError(
      'bluesky',
      429,
      'Bluesky is rate-limiting requests'
    );
    const provider = providerWithAgent(
      makeAgent({ post: vi.fn().mockRejectedValue(rateLimit) })
    );

    await expect(reply(provider)).rejects.toBe(rateLimit);
  });

  it('rethrows a refresh-token error unchanged', async () => {
    const refreshError = new TestRefreshToken('bluesky');
    const provider = providerWithAgent(
      makeAgent({ post: vi.fn().mockRejectedValue(refreshError) })
    );

    await expect(reply(provider)).rejects.toBe(refreshError);
  });

  it('treats a 5xx BadBody error as ambiguous and preserves the status', async () => {
    const provider = providerWithAgent(
      makeAgent({
        post: vi.fn().mockRejectedValue(
          new TestBadBody('bluesky', '{}', {}, 'Unknown Error', 502)
        ),
      })
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(502);
    expect(error.message).toContain(
      'Bluesky did not confirm whether the reply was posted'
    );
    expect(error.message).toContain(
      'Check the comment on Bluesky before trying again'
    );
  });

  it('treats a lost response as ambiguous', async () => {
    const provider = providerWithAgent(
      makeAgent({
        post: vi.fn().mockRejectedValue(new Error('socket hang up')),
      })
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain(
      'Check the comment on Bluesky before trying again'
    );
  });

  it('treats a successful post without a uri as ambiguous', async () => {
    const provider = providerWithAgent(
      makeAgent({ post: vi.fn().mockResolvedValue({}) })
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain(
      'Check the comment on Bluesky before trying again'
    );
  });

  it('returns the reply id when getProfile fails after the post succeeds', async () => {
    const agent = makeAgent({
      getProfile: vi.fn().mockRejectedValue(new Error('profile unavailable')),
    });
    const provider = providerWithAgent(agent);

    const result = await reply(provider);

    expect(agent.post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      platformCommentId: 'at://did:plc:abc/app.bsky.feed.post/reply-1',
      parentPlatformCommentId:
        'at://did:plc:abc/app.bsky.feed.post/parent',
      author: {
        id: 'did:plc:abc',
        name: 'me.bsky.social',
        username: 'me.bsky.social',
      },
      content: 'hello',
    });
  });
});
