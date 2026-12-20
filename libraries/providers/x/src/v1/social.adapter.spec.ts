import 'reflect-metadata';
import { createHmac } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Must be hoisted above the XProvider import.
vi.mock('twitter-api-v2', () => ({
  TwitterApi: vi.fn(),
}));

// Media bytes come through readOrFetch (safeFetch for URLs, readFileSync for
// local-storage paths) — stub it at the module boundary.
const readOrFetchMock = vi.fn(async (..._args: unknown[]) => Buffer.from([1, 2, 3, 4]));
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: (...args: unknown[]) => readOrFetchMock(...args),
}));

// Keep real sharp in the image path but make it observable.
vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    resize: vi.fn(function (this: any) {
      return this;
    }),
    gif: vi.fn(function (this: any) {
      return this;
    }),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from('resized-image')),
  })),
}));

import { TwitterApi } from 'twitter-api-v2';
import sharp from 'sharp';
import {
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { XProvider } from './social.adapter';

describe('XProvider analytics pagination', () => {
  const MockedTwitterApi = vi.mocked(TwitterApi);
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.DISABLE_X_ANALYTICS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  type MockTimelinePage = {
    data?: {
      data?: Array<{ id: string; created_at?: string }>;
      meta?: { result_count?: number; next_token?: string };
    };
    meta?: { result_count?: number; next_token?: string };
  };

  function mockClient(pages: MockTimelinePage[]) {
    let callIndex = 0;
    const client = {
      v2: {
        userTimeline: vi.fn(function () {
          const page = pages[callIndex++] ?? { data: { data: [] }, meta: {} };
          return Promise.resolve(page);
        }),
        tweets: vi.fn(function (ids: string[]) {
          return Promise.resolve({
            data: ids.map((id) => ({
              id,
              public_metrics: {
                impression_count: 1,
                bookmark_count: 0,
                like_count: 0,
                quote_count: 0,
                reply_count: 0,
                retweet_count: 0,
              },
            })),
          });
        }),
      },
    };
    MockedTwitterApi.mockImplementation(function () {
      return client as any;
    });
    return client;
  }

  it('returns an incomplete outcome when another page remains at the max page depth', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '3';
    const provider = new XProvider();

    // Simulate 5 full pages of results available.
    const pages = Array.from({ length: 5 }, (_, i) => ({
      data: {
        data: Array.from({ length: 100 }, (_, j) => ({ id: `p${i}-${j}` })),
      },
      meta: { next_token: `tok-${i + 1}` },
    }));
    pages[pages.length - 1].meta.next_token = undefined;

    const client = mockClient(pages);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(3);
    expect(client.v2.userTimeline).toHaveBeenLastCalledWith(
      'user-1',
      expect.objectContaining({ pagination_token: 'tok-2' })
    );
    expect(result.complete).toBe(false);
    expect(result.incompleteReason).toContain('max page depth');
    expect(result).toHaveLength(0);
    expect(client.v2.tweets).not.toHaveBeenCalled();
  });

  it('returns an incomplete outcome when a short cap page still carries next_token', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '3';
    const provider = new XProvider();

    const pages = [
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p0-${j}` })),
        },
        meta: { next_token: 'tok-1' },
      },
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p1-${j}` })),
        },
        meta: { next_token: 'tok-2' },
      },
      {
        data: {
          data: Array.from({ length: 50 }, (_, j) => ({ id: `p2-${j}` })),
        },
        meta: { next_token: 'tok-3' },
      },
    ];

    const client = mockClient(pages);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(3);
    expect(result.complete).toBe(false);
    expect(result.incompleteReason).toContain('max page depth');
    expect(client.v2.tweets).not.toHaveBeenCalled();
  });

  it('keeps paginating past a short page while next_token is present', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '5';
    const provider = new XProvider();

    const pages = [
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p0-${j}` })),
        },
        meta: { next_token: 'tok-1' },
      },
      {
        data: {
          data: Array.from({ length: 50 }, (_, j) => ({ id: `p1-${j}` })),
        },
        meta: { next_token: 'tok-2' },
      },
      {
        data: { data: [{ id: 'last-tweet' }] },
        meta: { next_token: undefined },
      },
    ];

    const client = mockClient(pages);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(3);
    expect(client.v2.userTimeline).toHaveBeenLastCalledWith(
      'user-1',
      expect.objectContaining({ pagination_token: 'tok-2' })
    );
    expect(result.complete).not.toBe(false);
  });

  it('returns a complete window when the cap page has no next page', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '3';
    const provider = new XProvider();

    const pages = Array.from({ length: 3 }, (_, i) => ({
      data: {
        data: Array.from({ length: 100 }, (_, j) => ({ id: `p${i}-${j}` })),
      },
      meta: { next_token: i < 2 ? `tok-${i + 1}` : undefined },
    }));

    const client = mockClient(pages);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(3);
    expect(result.complete).not.toBe(false);
    expect(result).toHaveLength(6);
  });

  it('collects all tweets when fewer pages than the max depth exist', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '5';
    const provider = new XProvider();

    const pages = [
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p0-${j}` })),
        },
        meta: { next_token: 'tok-1' },
      },
      {
        data: { data: [{ id: 'last-tweet' }] },
        meta: { next_token: undefined },
      },
    ];

    const client = mockClient(pages);

    await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(2);
    expect(client.v2.tweets).toHaveBeenCalledTimes(2);
    expect(client.v2.tweets).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining(['p0-0', 'p0-99']),
      expect.anything()
    );
    expect(client.v2.tweets).toHaveBeenNthCalledWith(
      2,
      ['last-tweet'],
      expect.anything()
    );
  });

  it('chunks tweet lookups into groups of 100 and merges every response', async () => {
    delete process.env.X_ANALYTICS_MAX_PAGE_DEPTH;
    const provider = new XProvider();

    const pages = [
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p0-${j}` })),
        },
        meta: { next_token: 'tok-1' },
      },
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p1-${j}` })),
        },
        meta: { next_token: 'tok-2' },
      },
      {
        data: {
          data: Array.from({ length: 50 }, (_, j) => ({ id: `p2-${j}` })),
        },
        meta: { next_token: undefined },
      },
    ];
    const client = mockClient(pages);
    client.v2.tweets.mockImplementation(async (ids: string[]) => ({
      data: ids.map((id) => ({
        id,
        created_at: new Date().toISOString(),
        public_metrics: {
          impression_count: 1,
          bookmark_count: 1,
          like_count: 1,
          quote_count: 1,
          reply_count: 1,
          retweet_count: 1,
        },
      })),
    }));

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(
      client.v2.tweets.mock.calls.map(([ids]) => (ids as string[]).length)
    ).toEqual([100, 100, 50]);
    expect(result).toHaveLength(6);
    for (const entry of result) {
      const total = entry.data.reduce(
        (sum, point) => sum + Number(point.total),
        0
      );
      expect(total).toBe(250);
    }
  });

  it('returns no analytics when the first tweet lookup chunk fails', async () => {
    delete process.env.X_ANALYTICS_MAX_PAGE_DEPTH;
    const provider = new XProvider();

    const pages = [
      {
        data: {
          data: Array.from({ length: 100 }, (_, j) => ({ id: `p0-${j}` })),
        },
        meta: { next_token: 'tok-1' },
      },
      {
        data: {
          data: Array.from({ length: 50 }, (_, j) => ({ id: `p1-${j}` })),
        },
        meta: { next_token: undefined },
      },
    ];
    const client = mockClient(pages);
    client.v2.tweets.mockRejectedValueOnce(new Error('rate limited'));

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.tweets).toHaveBeenCalledTimes(1);
    expect(result).toEqual([]);
  });

  it('uses the default max page depth when no env var is set', async () => {
    delete process.env.X_ANALYTICS_MAX_PAGE_DEPTH;
    const provider = new XProvider();

    const pages = Array.from({ length: 12 }, (_, i) => ({
      data: {
        data: Array.from({ length: 100 }, (_, j) => ({ id: `p${i}-${j}` })),
      },
      meta: { next_token: `tok-${i + 1}` },
    }));
    pages[pages.length - 1].meta.next_token = undefined;

    const client = mockClient(pages);

    await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(10);
  });

  it('emits a zero-filled window when the first timeline page has no data array', async () => {
    const provider = new XProvider();
    const client = mockClient([
      { data: { meta: { result_count: 0, next_token: 'tok-next' } } },
    ]);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(1);
    expect(client.v2.tweets).not.toHaveBeenCalled();
    expect(result.complete).not.toBe(false);
    expect(result).toHaveLength(6);
    for (const entry of result) {
      expect(entry.data).toHaveLength(8);
      expect(entry.data.every((point) => point.total === '0')).toBe(true);
    }
  });

  it('keeps earlier pages when a later timeline page has no data array', async () => {
    const provider = new XProvider();
    const client = mockClient([
      {
        data: {
          data: [{ id: 'tweet-1', created_at: new Date().toISOString() }],
        },
        meta: { next_token: 'tok-1' },
      },
      { data: { meta: { result_count: 0, next_token: 'tok-2' } } },
    ]);

    const result = await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(client.v2.userTimeline).toHaveBeenCalledTimes(2);
    expect(client.v2.userTimeline).toHaveBeenLastCalledWith(
      'user-1',
      expect.objectContaining({ pagination_token: 'tok-1' })
    );
    expect(result.complete).not.toBe(false);
    expect(result).toHaveLength(6);
    const impressions = result.find((entry) => entry.label === 'IMPRESSION');
    expect(
      impressions!.data.reduce(
        (sum, point) => sum + Number(point.total),
        0
      )
    ).toBe(1);
  });

  it('does not install the VPN transport when no dispatcher is active', async () => {
    process.env.X_ANALYTICS_MAX_PAGE_DEPTH = '1';
    const provider = new XProvider();
    mockClient([{ data: { data: [{ id: 't1' }] }, meta: {} }]);

    await provider.analytics('user-1', 'token:secret', 7, {
      client_id: 'app-key',
      client_secret: 'app-secret',
      instanceUrl: 'https://example.com',
    });

    expect(MockedTwitterApi).toHaveBeenCalledTimes(1);
    // No second `settings` argument => the library keeps its own transport.
    expect(MockedTwitterApi.mock.calls[0]).toHaveLength(1);
  });
});


describe('XProvider.deletePost', () => {
  const MockedTwitterApi = vi.mocked(TwitterApi);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deletes the stored tweet id', async () => {
    const deleteTweet = vi.fn().mockResolvedValue({ data: { deleted: true } });
    MockedTwitterApi.mockImplementation(function () {
      return { v2: { deleteTweet } } as any;
    });
    const provider = new XProvider();

    const result = await provider.deletePost(
      'account',
      'access:secret',
      { id: 'post-1', releaseId: 'tweet-1' },
      {} as any,
      { client_id: 'app', client_secret: 'secret', instanceUrl: '' }
    );

    expect(deleteTweet).toHaveBeenCalledWith('tweet-1');
    expect(result).toEqual({ status: 'deleted' });
  });

  it('maps a missing tweet to already_deleted', async () => {
    const deleteTweet = vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    MockedTwitterApi.mockImplementation(function () {
      return { v2: { deleteTweet } } as any;
    });
    const provider = new XProvider();

    const result = await provider.deletePost(
      'account',
      'access:secret',
      { id: 'post-1', releaseId: 'tweet-1' },
      {} as any,
      { client_id: 'app', client_secret: 'secret', instanceUrl: '' }
    );

    expect(result).toEqual({ status: 'already_deleted' });
    expect(result).toEqual({ status: 'already_deleted' });
  });
});

describe('XProvider.listPublishedPosts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps owned posts and media while applying date and reply filters', async () => {
    const userTimeline = vi.fn().mockResolvedValue({
      data: {
        data: [
          {
            id: 'tweet-1',
            text: 'hello',
            created_at: '2026-02-15T12:00:00.000Z',
            attachments: { media_keys: ['media-1'] },
          },
          {
            id: 'reply-1',
            text: 'reply',
            created_at: '2026-02-15T11:00:00.000Z',
            referenced_tweets: [{ type: 'replied_to', id: 'parent' }],
          },
          {
            id: 'old-1',
            text: 'old',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        includes: {
          media: [{
            media_key: 'media-1',
            type: 'video',
            preview_image_url: 'https://img.example.com/poster.jpg',
            alt_text: 'demo',
            variants: [
              { content_type: 'video/mp4', url: 'https://video.example.com/low.mp4', bit_rate: 100 },
              { content_type: 'video/mp4', url: 'https://video.example.com/high.mp4', bit_rate: 200 },
            ],
          }],
        },
      },
    });
    vi.mocked(TwitterApi).mockImplementation(function () {
      return { v2: { userTimeline } } as any;
    });
    const provider = new XProvider();
    const since = new Date('2026-02-01T00:00:00.000Z');

    const result = await provider.listPublishedPosts(
      'user-1',
      'token:secret',
      since,
      50,
      {} as any,
      { client_id: 'app', client_secret: 'secret', instanceUrl: '' }
    );

    expect(userTimeline).toHaveBeenCalledWith('user-1', expect.objectContaining({
      start_time: since.toISOString(),
      max_results: 50,
      exclude: ['replies', 'retweets'],
    }));
    expect(result).toEqual([{
      id: 'tweet-1',
      url: 'https://twitter.com/i/web/status/tweet-1',
      text: 'hello',
      publishedAt: '2026-02-15T12:00:00.000Z',
      media: [{
        type: 'video',
        path: 'https://video.example.com/high.mp4',
        alt: 'demo',
        thumbnail: 'https://img.example.com/poster.jpg',
      }],
    }]);
  });
});

describe('XProvider.mention', () => {
  const MockedTwitterApi = vi.mocked(TwitterApi);

  const pct = (value: string) =>
    encodeURIComponent(value)
      .replace(/!/g, '%21')
      .replace(/\*/g, '%2A')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');

  function parseOAuthHeader(header: string): Record<string, string> {
    return Object.fromEntries(
      header
        .replace(/^OAuth /, '')
        .split(', ')
        .map((pair) => {
          const separator = pair.indexOf('=');
          const key = decodeURIComponent(pair.slice(0, separator));
          const value = pair
            .slice(separator + 1)
            .replace(/^"|"$/g, '');
          return [key, decodeURIComponent(value)];
        })
    );
  }

  function expectedSignature(
    method: string,
    url: string,
    header: string,
    appSecret: string,
    tokenSecret: string
  ) {
    const oauth = parseOAuthHeader(header);
    delete oauth.oauth_signature;
    const [baseUrl, queryString = ''] = url.split('?');
    const params: Record<string, string> = { ...oauth };
    for (const [key, value] of new URLSearchParams(queryString)) {
      params[key] = value;
    }
    const paramString = Object.keys(params)
      .sort()
      .map((key) => `${pct(key)}=${pct(params[key])}`)
      .join('&');
    const baseString = [method, pct(baseUrl), pct(paramString)].join('&');
    return createHmac('sha1', `${pct(appSecret)}&${pct(tokenSecret)}`)
      .update(baseString)
      .digest('base64');
  }

  const clientInformation = {
    client_id: 'app-key',
    client_secret: 'app-secret',
    instanceUrl: '',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves the handle through the shared fetch instead of a TwitterApi client', async () => {
    const fetchSpy = vi.spyOn(XProvider.prototype, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            username: 'postmill',
            name: 'Postmill',
            profile_image_url: 'https://pbs.twimg.com/postmill.png',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const provider = new XProvider();

    const result = await provider.mention(
      'access-token:access-secret',
      { query: 'postmill' },
      undefined,
      { organizationId: 'org-1' } as any,
      clientInformation
    );

    expect(MockedTwitterApi).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.x.com/2/users/by/username/postmill?user.fields=username,name,profile_image_url'
    );
    expect(init.method).toBe('GET');

    const header = String(
      (init.headers as Record<string, string>).Authorization
    );
    expect(header).toMatch(/^OAuth /);
    // Query parameters must be signed, or X rejects the request as a bad
    // signature.
    expect(parseOAuthHeader(header).oauth_signature).toBe(
      expectedSignature(
        'GET',
        url,
        header,
        'app-secret',
        'access-secret'
      )
    );

    expect(result).toEqual([
      {
        id: 'postmill',
        image: 'https://pbs.twimg.com/postmill.png',
        label: 'Postmill',
      },
    ]);
  });

  it('returns an empty list when X has no matching user', async () => {
    vi.spyOn(XProvider.prototype, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ title: 'Not Found' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await expect(
      new XProvider().mention(
        'access-token:access-secret',
        { query: 'missing' },
        undefined,
        { organizationId: 'org-1' } as any,
        clientInformation
      )
    ).resolves.toEqual([]);
  });
});

describe('XProvider plug metadata', () => {
  it('uses corrected repost and auto-plug copy', () => {
    const plugs = Reflect.getMetadata(
      'custom:plug',
      XProvider.prototype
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

describe('XProvider media upload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readOrFetchMock.mockResolvedValue(Buffer.from('media-bytes'));
  });

  it('uploads a clip.mp4 URL with a query string as video, not through sharp', async () => {
    const provider = new XProvider();
    const uploadMedia = vi.fn().mockResolvedValue('media-123');
    const client = { v2: { uploadMedia } } as any;

    const result = await (provider as any).uploadMedia(client, [
      { id: 'post-1', media: [{ path: 'https://host/clip.mp4?x=1' }] },
    ]);

    expect(sharp).not.toHaveBeenCalled();
    expect(readOrFetchMock).toHaveBeenCalledWith('https://host/clip.mp4?x=1');
    expect(uploadMedia).toHaveBeenCalledWith(Buffer.from('media-bytes'), {
      media_type: 'video/mp4',
    });
    expect(result).toEqual({ 'post-1': ['media-123'] });
  });

  it('still sends image URLs through sharp and keeps GIF animation', async () => {
    const provider = new XProvider();
    const uploadMedia = vi.fn().mockResolvedValue('media-456');
    const client = { v2: { uploadMedia } } as any;

    await (provider as any).uploadMedia(client, [
      { id: 'post-2', media: [{ path: 'https://host/anim.gif?x=1' }] },
    ]);

    expect(sharp).toHaveBeenCalledWith(Buffer.from('media-bytes'), {
      animated: true,
    });
    expect(uploadMedia).toHaveBeenCalledWith(Buffer.from('resized-image'), {
      media_type: 'image/gif',
    });
  });
});

describe('XProvider comment sync', () => {
  const MockedTwitterApi = vi.mocked(TwitterApi);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests reply references and maps the replied-to parent', async () => {
    const search = vi.fn().mockResolvedValue({
      data: {
        data: [
          {
            id: 'reply-1',
            author_id: 'user-2',
            text: 'A reply',
            created_at: '2024-01-02T00:00:00.000Z',
            referenced_tweets: [{ type: 'replied_to', id: 'parent-1' }],
            public_metrics: { like_count: 3, reply_count: 1 },
          },
          {
            id: 'reply-to-post-1',
            author_id: 'user-1',
            text: 'A direct reply to the post',
            created_at: '2024-01-01T00:00:00.000Z',
            referenced_tweets: [{ type: 'replied_to', id: 'post-1' }],
            public_metrics: { like_count: 1, reply_count: 1 },
          },
          {
            id: 'quote-1',
            author_id: 'user-3',
            text: 'A quote',
            referenced_tweets: [{ type: 'quoted', id: 'quoted-1' }],
          },
        ],
      },
      includes: {
        users: [
          { id: 'user-1', username: 'root', name: 'Root User' },
          { id: 'user-2', username: 'reply', name: 'Reply User' },
          { id: 'user-3', username: 'quote', name: 'Quote User' },
        ],
      },
      meta: { next_token: 'next-page' },
    });
    MockedTwitterApi.mockImplementation(function () {
      return { v2: { search } } as any;
    });
    const provider = new XProvider();

    const result = await provider.fetchComments(
      'user-1',
      'token:secret',
      'post-1',
      undefined,
      {} as any,
      { client_id: 'app-key', client_secret: 'app-secret', instanceUrl: 'https://x.com' }
    );

    expect(search).toHaveBeenCalledWith(
      'conversation_id:post-1',
      expect.objectContaining({
        'tweet.fields': expect.arrayContaining([
          'author_id',
          'created_at',
          'public_metrics',
          'conversation_id',
          'referenced_tweets',
        ]),
      })
    );
    expect(result.comments[0].parentPlatformCommentId).toBe('parent-1');
    expect(result.comments[1].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[2].parentPlatformCommentId).toBeUndefined();
    expect(result.nextCursor).toBe('next-page');
  });
});

describe('XProvider bound-config credentials (KAN-1556)', () => {
  const MockedTwitterApi = vi.mocked(TwitterApi);
  const clientInformation = {
    client_id: 'second-app-key',
    client_secret: 'second-app-secret',
    instanceUrl: '',
  };

  const mockClient = (v2: Record<string, any>) => {
    const client = { v2 };
    MockedTwitterApi.mockImplementation(function () {
      return client as any;
    });
    return client;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mention signs with the channel-bound app credentials', async () => {
    const fetchSpy = vi.spyOn(XProvider.prototype, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            username: 'testuser',
            name: 'Test User',
            profile_image_url: 'https://example.com/pic.jpg',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const result = await new XProvider().mention(
      'access-token:access-secret',
      { query: 'testuser' },
      undefined,
      { organizationId: 'org-1' } as any,
      clientInformation
    );

    expect(MockedTwitterApi).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const header = String((init.headers as Record<string, string>).Authorization);
    expect(header).toMatch(/^OAuth /);
    expect(header).toContain('oauth_consumer_key="second-app-key"');
    expect(header).toContain('oauth_signature=');
    expect(result).toEqual([
      {
        id: 'testuser',
        image: 'https://example.com/pic.jpg',
        label: 'Test User',
      },
    ]);
  });

  it('autoRepostPost signs with the channel-bound app credentials', async () => {
    mockClient({
      tweetLikedBy: vi.fn().mockResolvedValue({ meta: { result_count: 0 } }),
    });

    const result = await new XProvider().autoRepostPost(
      { token: 'access-token:access-secret', internalId: 'tweet-1' } as any,
      'tweet-1',
      { likesAmount: '50' },
      clientInformation
    );

    expect(result).toBe(false);
    expect(MockedTwitterApi).toHaveBeenCalledWith(
      expect.objectContaining({
        appKey: 'second-app-key',
        appSecret: 'second-app-secret',
        accessToken: 'access-token',
        accessSecret: 'access-secret',
      })
    );
  });

  it('autoPlugPost signs with the channel-bound app credentials', async () => {
    mockClient({
      tweetLikedBy: vi.fn().mockResolvedValue({ meta: { result_count: 0 } }),
    });

    const result = await new XProvider().autoPlugPost(
      { token: 'access-token:access-secret', internalId: 'tweet-1' } as any,
      'tweet-1',
      { likesAmount: '50', post: 'Great content!' },
      clientInformation
    );

    expect(result).toBe(false);
    expect(MockedTwitterApi).toHaveBeenCalledWith(
      expect.objectContaining({
        appKey: 'second-app-key',
        appSecret: 'second-app-secret',
        accessToken: 'access-token',
        accessSecret: 'access-secret',
      })
    );
  });

  it('repostPostUsers signs with the channel-bound app credentials', async () => {
    const client = mockClient({
      me: vi.fn().mockResolvedValue({ data: { id: 'reposter-1' } }),
      retweet: vi.fn().mockResolvedValue({}),
    });

    await new XProvider().repostPostUsers(
      { token: 'access-token:access-secret' } as any,
      { token: 'original-token:original-secret' } as any,
      'tweet-1',
      {},
      clientInformation
    );

    expect(MockedTwitterApi).toHaveBeenCalledWith(
      expect.objectContaining({
        appKey: 'second-app-key',
        appSecret: 'second-app-secret',
        accessToken: 'access-token',
        accessSecret: 'access-secret',
      })
    );
    expect(client.v2.retweet).toHaveBeenCalledWith('reposter-1', 'tweet-1');
  });
});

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

describe('XProvider.replyToComment outcomes', () => {
  const reply = (provider: XProvider) =>
    provider.replyToComment(
      'user-1',
      'access-token:access-secret',
      'post-1',
      'parent-1',
      'hello',
      {} as any,
      { client_id: 'app-key', client_secret: 'app-secret' } as any
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: vi.fn() as any,
      RefreshTokenError: NonRetriableRefreshTokenError,
      BadBodyError: NonRetriableBadBodyError,
      timer: vi.fn(async () => {}),
      sharp: undefined as any,
      readOrFetch: vi.fn(async () => Buffer.from('')),
      safeFetch: vi.fn() as any,
    } as any);
  });

  it('returns the created reply id', async () => {
    const provider = new XProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ data: { id: 'tweet-2' } }),
    } as Response);

    const result = await reply(provider);

    expect(result).toMatchObject({
      platformCommentId: 'tweet-2',
      parentPlatformCommentId: 'parent-1',
      content: 'hello',
    });
  });

  it('rethrows a definite 403 BadBody error unchanged', async () => {
    const provider = new XProvider();
    const rejection = new NonRetriableBadBodyError(
      'x',
      '{}',
      '{}',
      'X rejected the reply',
      403
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('rethrows a rate-limit error unchanged', async () => {
    const provider = new XProvider();
    const rateLimit = new SocialRateLimitError('x', 429, 'X is rate-limiting requests');
    vi.spyOn(provider, 'fetch').mockRejectedValue(rateLimit);

    await expect(reply(provider)).rejects.toBe(rateLimit);
  });

  it('rethrows a refresh-token error unchanged', async () => {
    const provider = new XProvider();
    const refreshError = new NonRetriableRefreshTokenError(
      'x',
      '{}',
      '{}',
      'refresh required'
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(refreshError);

    await expect(reply(provider)).rejects.toBe(refreshError);
  });

  it('treats a 5xx BadBody error as ambiguous and preserves the status', async () => {
    const provider = new XProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(
      new NonRetriableBadBodyError('x', '{}', '{}', 'Unknown Error', 502)
    );

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(502);
    expect(error.message).toContain('X did not confirm whether the reply was posted');
    expect(error.message).toContain('Check the comment on X before trying again');
  });

  it('treats a lost response as ambiguous', async () => {
    const provider = new XProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on X before trying again');
  });

  it('treats a malformed response body as ambiguous', async () => {
    const provider = new XProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    } as unknown as Response);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
  });

  it('treats a success body without a reply id as ambiguous', async () => {
    const provider = new XProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue({
      json: async () => ({ data: {} }),
    } as Response);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on X before trying again');
  });
});
