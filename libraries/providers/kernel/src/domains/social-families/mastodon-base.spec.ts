import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastodonProvider } from './mastodon-base';
import { setSocialFetchPorts } from '../social-base';

class TestBadBodyError extends Error {
  constructor(
    public identifier: string,
    public json: string,
    public body: unknown,
    message = '',
    public status?: number
  ) {
    super(message);
    this.name = 'BadBodyError';
  }
}

describe('MastodonProvider.listPublishedPosts', () => {
  it('paginates to the requested bound and normalizes statuses and media', async () => {
    const provider = new MastodonProvider();
    const firstPage = Array.from({ length: 40 }, (_, index) => ({
      id: `status-${index}`,
      url: `https://mastodon.example/status/${index}`,
      content: '<p>Hello</p>',
      created_at: '2026-02-15T12:00:00.000Z',
      media_attachments: [],
    }));
    const secondPage = [
      {
        id: 'with-video',
        url: 'https://mastodon.example/status/with-video',
        content: '<p>Video</p>',
        created_at: '2026-02-15T11:00:00.000Z',
        media_attachments: [{
          type: 'video',
          url: 'https://cdn.example.com/video.mp4',
          preview_url: 'https://cdn.example.com/poster.jpg',
          description: 'demo',
        }],
      },
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `more-${index}`,
        url: `https://mastodon.example/status/more-${index}`,
        content: '<p>More</p>',
        created_at: '2026-02-15T10:00:00.000Z',
        media_attachments: [],
      })),
      {
        id: 'reply',
        url: 'https://mastodon.example/status/reply',
        content: '<p>Reply</p>',
        created_at: '2026-02-15T09:00:00.000Z',
        in_reply_to_id: 'parent',
        media_attachments: [],
      },
      {
        id: 'old',
        url: 'https://mastodon.example/status/old',
        content: '<p>Old</p>',
        created_at: '2026-01-01T00:00:00.000Z',
        media_attachments: [],
      },
    ];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ json: async () => firstPage })
      .mockResolvedValueOnce({ json: async () => secondPage });
    (provider as any).fetch = fetchMock;

    const result = await provider.listPublishedPosts(
      'account-1',
      'token',
      new Date('2026-02-01T00:00:00.000Z'),
      50,
      {} as any,
      { client_id: '', client_secret: '', instanceUrl: 'https://mastodon.example' }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('limit=40');
    expect(fetchMock.mock.calls[0][0]).toContain('exclude_replies=true');
    expect(fetchMock.mock.calls[1][0]).toContain('limit=10');
    expect(fetchMock.mock.calls[1][0]).toContain('max_id=status-39');
    expect(result).toHaveLength(48);
    expect(result[0].text).toBe('Hello');
    expect(result[40]).toEqual({
      id: 'with-video',
      url: 'https://mastodon.example/status/with-video',
      text: 'Video',
      publishedAt: '2026-02-15T11:00:00.000Z',
      media: [{
        type: 'video',
        path: 'https://cdn.example.com/video.mp4',
        alt: 'demo',
        thumbnail: 'https://cdn.example.com/poster.jpg',
      }],
    });
  });
});

describe('MastodonProvider.fetchComments', () => {
  const clientInformation = {
    client_id: '',
    client_secret: '',
    instanceUrl: 'https://mastodon.example',
  };

  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  const fetchComments = (provider: MastodonProvider) =>
    provider.fetchComments(
      'account-1',
      'token',
      'status-1',
      undefined,
      {} as any,
      clientInformation
    );

  it('treats a direct reply to the post as top-level and keeps reply-to-reply nesting', async () => {
    const provider = new MastodonProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ancestors: [],
          descendants: [
            {
              id: 'c1',
              in_reply_to_id: 'post-id',
              account: { id: 'a1', display_name: 'Ada', acct: 'ada' },
              content: '<p>direct reply</p>',
              created_at: '2026-01-01T00:00:00.000Z',
              favourites_count: 0,
              replies_count: 1,
            },
            {
              id: 'c2',
              in_reply_to_id: 'c1',
              account: { id: 'a2', display_name: 'Linus', acct: 'linus' },
              content: '<p>nested reply</p>',
              created_at: '2026-01-01T00:01:00.000Z',
              favourites_count: 0,
              replies_count: 0,
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const result = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any,
    );

    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBe('c1');
  });

  it('throws on a 2xx error envelope instead of reporting an empty comment set', async () => {
    const provider = new MastodonProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'The access token is invalid' }), { status: 200 })
    );

    await expect(fetchComments(provider)).rejects.toThrow('The access token is invalid');
  });

  it('throws on a 2xx body without a descendants array instead of reporting an empty set', async () => {
    const provider = new MastodonProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ancestors: [] }), { status: 200 })
    );

    await expect(fetchComments(provider)).rejects.toThrow(/malformed response/i);
  });

  it('throws when descendants is present but is not an array', async () => {
    const provider = new MastodonProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ancestors: [], descendants: null }), { status: 200 })
    );

    await expect(fetchComments(provider)).rejects.toThrow(/malformed response/i);
  });

  it('returns no comments for a successful authoritative empty descendants array', async () => {
    const provider = new MastodonProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ancestors: [], descendants: [] }), { status: 200 })
    );

    await expect(fetchComments(provider)).resolves.toEqual({
      comments: [],
      nextCursor: undefined,
    });
  });

  it('returns comments from a successful descendants array', async () => {
    const provider = new MastodonProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ancestors: [],
          descendants: [
            {
              id: 'status-2',
              in_reply_to_id: 'status-1',
              account: { id: 'account-2', display_name: 'Ada', acct: 'ada' },
              content: '<p>Hello</p>',
              created_at: '2026-12-13T10:00:00.000Z',
            },
          ],
        }),
        { status: 200 }
      )
    );

    const result = await fetchComments(provider);

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].platformCommentId).toBe('status-2');
    expect(result.comments[0].content).toBe('Hello');
  });
});

describe('MastodonProvider.post VPN redirect safety', () => {
  it('blocks a custom-instance redirect to a private target under VPN egress', async () => {
    const vpnDispatcher = { vpn: true };
    const privateUrl = 'https://service.vpn.internal/internal';
    const isSafePublicHttpsUrl = vi.fn(
      async (url: string) => !url.startsWith('https://service.vpn.internal')
    );
    const undiciFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: privateUrl },
        })
    );
    setSocialFetchPorts({
      getVpnDispatcher: () => vpnDispatcher,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl,
      undiciFetch,
      RefreshTokenError: class RefreshTokenError extends Error {} as any,
      BadBodyError: TestBadBodyError as any,
      timer: async () => undefined,
      sharp: undefined,
      readOrFetch: async () => Buffer.from(''),
      safeFetch: vi.fn() as any,
    });

    const provider = new MastodonProvider();

    await expect(
      provider.post(
        'post-id',
        'access-token',
        [{ id: 'post-id', message: 'hello', settings: {}, media: [] }] as any,
        undefined,
        {
          client_id: '',
          client_secret: '',
          instanceUrl: 'https://attacker.example',
        }
      )
    ).rejects.toThrow('Blocked URL');

    expect(undiciFetch).toHaveBeenCalledTimes(1);
    expect(undiciFetch.mock.calls[0][0]).toBe(
      'https://attacker.example/api/v1/statuses'
    );
    expect(undiciFetch.mock.calls[0][1]).toMatchObject({
      dispatcher: vpnDispatcher,
      redirect: 'manual',
    });
    expect(isSafePublicHttpsUrl).toHaveBeenLastCalledWith(privateUrl);
  });
});


describe('MastodonProvider.replyToComment outcomes', () => {
  const integration = {} as any;
  const clientInformation = {
    client_id: '',
    client_secret: '',
    instanceUrl: 'https://mastodon.example',
  };

  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  const reply = (provider: MastodonProvider) =>
    provider.replyToComment(
      'account-1',
      'token',
      'status-1',
      'parent-1',
      'Reply',
      integration,
      clientInformation
    );

  it('rejects with check-before-retrying guidance when the reply response is lost', async () => {
    const provider = new MastodonProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Mastodon before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when Mastodon omits the reply id', async () => {
    const provider = new MastodonProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ content: '<p>Reply</p>' }), { status: 200 })
    );

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Mastodon before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when the reply body is malformed', async () => {
    const provider = new MastodonProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response('<html>not json</html>', { status: 200 })
    );

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Mastodon before trying again'
      ),
    });
  });

  it('propagates a definite 4xx rejection unchanged', async () => {
    const provider = new MastodonProvider();
    const rejection = new TestBadBodyError(
      'mastodon',
      '{}',
      '{}',
      'Mastodon rejected the request',
      422
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('treats a 5xx response after the write as ambiguous', async () => {
    const provider = new MastodonProvider();
    const rejection = new TestBadBodyError(
      'mastodon',
      '{}',
      '{}',
      'Unknown Error',
      503
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      status: 503,
      message: expect.stringContaining(
        'Check the post on Mastodon before trying again'
      ),
    });
  });

  it('names the connected Mastodon-family channel in the ambiguous guidance', async () => {
    class AkkomaProvider extends MastodonProvider {
      override identifier = 'akkoma';
      override name = 'Akkoma';
    }

    const provider = new AkkomaProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message:
        'Akkoma did not confirm whether the reply was posted. Check the post on Akkoma before trying again to avoid posting a duplicate.',
    });
  });
});
