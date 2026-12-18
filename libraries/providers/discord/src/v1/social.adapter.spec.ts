import { describe, it, expect, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { DiscordProvider } from './social.adapter';

const installMediaPorts = () =>
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => new Response(Buffer.from('png-bytes'))),
  } as any);

describe('DiscordProvider.analytics', () => {
  it('logs a warning and returns [] when the fetch throws', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw new Error('boom');
    });
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await provider.analytics('guild-id', 'token', 0, {
      token: 'bot-token',
    } as any);

    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Discord analytics failed');
    // Security 3AK: no token/body content in the logged message.
    const msg = warn.mock.calls[0]?.[0] as string;
    expect(msg).not.toContain('bot-token');
  });
});

describe('DiscordProvider.comment', () => {
  const commentPost = {
    id: 'c1',
    message: 'Follow-up',
    settings: { channel: 'channel-1' },
    media: [],
  };

  it('creates a thread on the first comment and posts into it', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => ({ id: 'thread-1' }) })
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      undefined,
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/channel-1/messages/post-msg-1/threads'
    );
    expect((provider as any).fetch.mock.calls[1][0]).toBe(
      'https://discord.com/api/channels/thread-1/messages'
    );
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/thread-1/comment-1'
    );
  });

  it('posts follow-ups into the post thread, not the parent channel', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-2' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      'comment-1',
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch).toHaveBeenCalledTimes(1);
    // A message-started Discord thread's id equals the post message id, so the
    // thread channel is the post id — never the parent channel from settings.
    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/post-msg-1/messages'
    );
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/post-msg-1/comment-2'
    );
  });

  it('posts into the existing thread when thread creation reports 160004', async () => {
    const provider = new DiscordProvider();
    const threadAlreadyExists = Object.assign(
      new Error('A thread has already been created for this message'),
      {
        json: JSON.stringify({
          message: 'A thread has already been created for this message',
          code: 160004,
        }),
        status: 400,
      }
    );
    (provider as any).fetch = vi
      .fn()
      .mockRejectedValueOnce(threadAlreadyExists)
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    const result = await provider.comment(
      'guild-1',
      'post-msg-1',
      undefined,
      'token',
      [commentPost] as any,
      {} as any,
      { token: 'bot-token' } as any
    );

    expect((provider as any).fetch.mock.calls[0][0]).toBe(
      'https://discord.com/api/channels/channel-1/messages/post-msg-1/threads'
    );
    // The thread already exists, so post into the thread started from the
    // message — its channel id equals the post message id.
    expect((provider as any).fetch.mock.calls[1][0]).toBe(
      'https://discord.com/api/channels/post-msg-1/messages'
    );
    expect(result[0].status).toBe('success');
    expect(result[0].releaseURL).toBe(
      'https://discord.com/channels/guild-1/post-msg-1/comment-1'
    );
  });

  it('surfaces thread creation errors other than 160004', async () => {
    const provider = new DiscordProvider();
    const missingAccess = Object.assign(new Error('Missing Access'), {
      json: JSON.stringify({ message: 'Missing Access', code: 50001 }),
      status: 403,
    });
    (provider as any).fetch = vi
      .fn()
      .mockRejectedValueOnce(missingAccess)
      .mockResolvedValueOnce({ json: async () => ({ id: 'comment-1' }) });

    await expect(
      provider.comment(
        'guild-1',
        'post-msg-1',
        undefined,
        'token',
        [commentPost] as any,
        {} as any,
        { token: 'bot-token' } as any
      )
    ).rejects.toThrow('Missing Access');
    expect((provider as any).fetch).toHaveBeenCalledTimes(1);
  });
});

describe('DiscordProvider.likeComment', () => {
  const integration = { internalId: 'guild-1' } as any;

  it('rethrows instead of reporting a like when Discord rejects the reaction with 403', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    });
    vi.spyOn((provider as any).logger, 'error').mockImplementation(
      () => undefined
    );

    await expect(
      provider.likeComment(
        'channel-1',
        'token',
        'post-1',
        'comment-1',
        true,
        integration
      )
    ).rejects.toThrow('Missing Permissions');
  });

  it('rethrows instead of reporting an unlike when Discord rejects the request with 403', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => {
      throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    });
    vi.spyOn((provider as any).logger, 'error').mockImplementation(
      () => undefined
    );

    await expect(
      provider.likeComment(
        'channel-1',
        'token',
        'post-1',
        'comment-1',
        false,
        integration
      )
    ).rejects.toThrow('Missing Permissions');
  });
});

describe('DiscordProvider media filenames', () => {
  const postDetails = [
    {
      id: 'p1',
      message: 'hello',
      media: [{ path: 'https://host/pic.png?x=1' }],
      settings: { channel: 'chan-1' },
    },
  ] as any;

  it('strips the query string from post attachment names', async () => {
    installMediaPorts();
    const provider = new DiscordProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return { json: async () => ({ id: 'msg-1' }) } as any;
    });

    await provider.post('guild-1', 'token', postDetails);

    const payload = JSON.parse(form!.get('payload_json') as string);
    expect(payload.attachments[0].filename).toBe('pic.png');
    expect((form!.get('files[0]') as File).name).toBe('pic.png');
  });

  it('strips the query string from comment attachment names', async () => {
    installMediaPorts();
    const provider = new DiscordProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return { json: async () => ({ id: 'comment-1' }) } as any;
    });

    await provider.comment(
      'guild-1',
      'msg-1',
      'last-comment',
      'token',
      postDetails,
      {} as any
    );

    const payload = JSON.parse(form!.get('payload_json') as string);
    expect(payload.attachments[0].filename).toBe('pic.png');
    expect((form!.get('files[0]') as File).name).toBe('pic.png');
  });
});

describe('DiscordProvider.authenticate', () => {
  const client = { client_id: 'id', client_secret: 'secret' } as any;

  it('throws the provider reason when the token exchange fails', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        error: 'invalid_grant',
        error_description: 'Invalid "redirect_uri" in request.',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow(
      'Discord token exchange failed: Invalid "redirect_uri" in request.'
    );
  });

  it('throws an actionable error when no server was selected (no guild in token response)', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        access_token: 'at',
        expires_in: 3600,
        refresh_token: 'rt',
        scope: 'identify guilds',
      }),
    }));

    await expect(
      provider.authenticate({ code: 'x', codeVerifier: 'y' }, client)
    ).rejects.toThrow('No Discord server was selected');
  });
});

describe('DiscordProvider.fetchComments', () => {
  const integration = { internalId: 'bot' } as any;
  const client = { token: 'bot-token' } as any;
  const postId = '1000';

  const message = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    type: 0,
    content: id,
    timestamp: '2026-01-01T00:00:00.000Z',
    author: { id: 'user-1', username: 'user' },
    ...extra,
  });
  const postResponse = (threadId?: string) => ({
    json: async () => ({
      id: postId,
      ...(threadId ? { thread: { id: threadId } } : {}),
    }),
  });
  const isPostUrl = (url: string) =>
    url.endsWith(`/channels/channel-1/messages/${postId}`);

  it('returns only channel messages that reference the post message', async () => {
    const provider = new DiscordProvider();
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (isPostUrl(url)) return postResponse();
      return {
        json: async () => [
          message('1001', {
            type: 19,
            message_reference: { message_id: postId },
          }),
          // Minimal fixtures may omit `type`; the reference alone is enough.
          message('1002', {
            type: undefined,
            message_reference: { message_id: postId },
          }),
          message('1003'),
          message('1004', {
            type: 19,
            message_reference: { message_id: '2000' },
          }),
          // Pin notices reference the pinned message but are not comments.
          message('1005', {
            type: 6,
            message_reference: { message_id: postId },
          }),
          // Forwards carry a reference but are not replies.
          message('1006', {
            type: 19,
            message_reference: { type: 1, message_id: postId },
          }),
        ],
      };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      '1001',
      '1002',
    ]);
    expect(fetched).toContain(
      'https://discord.com/api/channels/channel-1/messages?limit=100&after=1000'
    );
  });

  it('returns messages from a thread started on the post message', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) return postResponse('thread-1');
      if (url.includes('/channels/thread-1/messages')) {
        return {
          json: async () => [
            // The synthetic thread-starter message has no content.
            message('thread-starter', { type: 21 }),
            message('thread-comment-1'),
            message('thread-comment-2', {
              type: 19,
              message_reference: { message_id: 'thread-comment-1' },
            }),
          ],
        };
      }
      return { json: async () => [message('channel-chatter')] };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      'thread-comment-1',
      'thread-comment-2',
    ]);
    expect(result.comments[0].parentPlatformCommentId).toBe(postId);
    expect(result.comments[1].parentPlatformCommentId).toBe('thread-comment-1');
  });

  it('marks only messages from the connected bot as own', async () => {
    const provider = new DiscordProvider();
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (url.endsWith('/users/@me')) {
        return { json: async () => ({ id: 'bot-user' }) };
      }
      if (isPostUrl(url)) return postResponse('thread-1');
      if (url.includes('/channels/thread-1/messages')) {
        return {
          json: async () => [
            message('1001', {
              author: { id: 'bot-user', bot: true, username: 'postmill' },
            }),
            message('1002', {
              author: { id: 'other-bot', bot: true, username: 'other' },
            }),
            message('1003', {
              author: { id: 'customer-1', username: 'customer' },
            }),
          ],
        };
      }
      return { json: async () => [] };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(
      result.comments.map((comment) => [
        comment.platformCommentId,
        comment.author.id,
        comment.isOwn,
      ])
    ).toEqual([
      ['1001', 'bot-user', true],
      ['1002', 'other-bot', undefined],
      ['1003', 'customer-1', undefined],
    ]);
    expect(fetched.filter((url) => url.endsWith('/users/@me'))).toHaveLength(1);
  });

  it('marks a bot reply in the channel as own and looks the bot up once per sweep', async () => {
    const provider = new DiscordProvider();
    const fetched: string[] = [];
    const pages = [
      [
        message('1001', {
          type: 19,
          message_reference: { message_id: postId },
          author: { id: 'bot-user', bot: true, username: 'postmill' },
        }),
        ...Array.from({ length: 99 }, (_, i) => message(String(1002 + i))),
      ],
      [
        message('1300', {
          type: 19,
          message_reference: { message_id: postId },
          author: { id: 'bot-user', bot: true, username: 'postmill' },
        }),
      ],
    ];
    let page = 0;
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (url.endsWith('/users/@me')) {
        return { json: async () => ({ id: 'bot-user' }) };
      }
      if (isPostUrl(url)) return postResponse();
      return { json: async () => pages[page++] };
    });

    const first = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );
    const second = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      first.nextCursor,
      integration,
      client
    );

    expect(first.comments.map((comment) => comment.isOwn)).toEqual([true]);
    expect(second.comments.map((comment) => comment.isOwn)).toEqual([true]);
    expect(fetched.filter((url) => url.endsWith('/users/@me'))).toHaveLength(1);
  });

  it.each([
    [
      'a rejected lookup',
      async () => {
        throw new Error('users/@me failed');
      },
    ],
    ['a lookup without an id', async () => ({ json: async () => ({}) })],
  ])('rejects a bot-authored page when the bot lookup fails with %s', async (_label, response) => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/users/@me')) return response();
      if (isPostUrl(url)) return postResponse('thread-1');
      return {
        json: async () => [
          message('1001', {
            author: { id: 'bot-user', bot: true, username: 'postmill' },
          }),
        ],
      };
    });

    await expect(
      provider.fetchComments('channel-1', 'token', postId, undefined, integration, client)
    ).rejects.toThrow();
  });

  it('reads past unrelated channel pages until it finds a reply in the same call', async () => {
    const provider = new DiscordProvider();
    const pages = [
      Array.from({ length: 100 }, (_, i) => message(String(1001 + i))),
      [
        message('2000', {
          type: 19,
          message_reference: { message_id: postId },
        }),
      ],
    ];
    let page = 0;
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (isPostUrl(url)) return postResponse();
      return { json: async () => pages[page++] };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    // Never an empty page with a cursor: the reply is returned from this call.
    expect(result.comments.map((c) => c.platformCommentId)).toEqual(['2000']);
    expect(result.nextCursor).toBeUndefined();
    expect(fetched).toContain(
      'https://discord.com/api/channels/channel-1/messages?limit=100&after=1000'
    );
    expect(fetched).toContain(
      'https://discord.com/api/channels/channel-1/messages?limit=100&after=1100'
    );
  });

  it('throws instead of returning an empty page when the channel scan hits its cap', async () => {
    const provider = new DiscordProvider();
    let page = 0;
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (isPostUrl(url)) return postResponse();
      const start = 1001 + page * 100;
      page++;
      return {
        json: async () =>
          Array.from({ length: 100 }, (_, i) => message(String(start + i))),
      };
    });

    await expect(
      provider.fetchComments('channel-1', 'token', postId, undefined, integration, client)
    ).rejects.toThrow('without finding a comment');
    expect(fetched.filter((url) => url.includes('/messages?'))).toHaveLength(5);
  });

  it('ends the channel scan at a message older than the post', async () => {
    const provider = new DiscordProvider();
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (isPostUrl(url)) return postResponse();
      return {
        json: async () => [
          message('999', {
            type: 19,
            message_reference: { message_id: postId },
          }),
          ...Array.from({ length: 99 }, (_, i) => message(String(1001 + i))),
        ],
      };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(result.comments).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
    expect(fetched.filter((url) => url.includes('/messages?'))).toHaveLength(1);
  });

  it('keeps replies to comments and links them to their parent comment', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) return postResponse();
      // Discord returns newest first; the adapter must process oldest first.
      return {
        json: async () => [
          message('1003', {
            type: 19,
            message_reference: { message_id: '999' },
          }),
          message('1002', {
            type: 19,
            message_reference: { message_id: '1001' },
          }),
          message('1001', {
            type: 19,
            message_reference: { message_id: postId },
          }),
        ],
      };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      '1001',
      '1002',
    ]);
    expect(
      result.comments.map((c) => c.parentPlatformCommentId)
    ).toEqual([postId, '1001']);
  });

  it('keeps comment ids in the cursor so a reply on a later page links to its parent', async () => {
    const provider = new DiscordProvider();
    const pages = [
      [
        message('1001', {
          type: 19,
          message_reference: { message_id: postId },
        }),
        ...Array.from({ length: 99 }, (_, i) => message(String(1002 + i))),
      ],
      [
        message('1101', {
          type: 19,
          message_reference: { message_id: '1001' },
        }),
      ],
    ];
    let page = 0;
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) return postResponse();
      return { json: async () => pages[page++] };
    });

    const first = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );
    expect(first.comments.map((c) => c.platformCommentId)).toEqual(['1001']);
    expect(first.nextCursor).toBeDefined();

    const second = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      first.nextCursor,
      integration,
      client
    );
    expect(second.comments.map((c) => c.platformCommentId)).toEqual(['1101']);
    expect(second.comments[0].parentPlatformCommentId).toBe('1001');
    expect(second.nextCursor).toBeUndefined();
  });

  it('treats a deleted post message as having no thread', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) {
        throw Object.assign(new Error('Unknown Message'), { status: 404 });
      }
      return {
        json: async () => [
          message('1001', {
            type: 19,
            message_reference: { message_id: postId },
          }),
        ],
      };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      postId,
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual(['1001']);
  });

  it('propagates a post lookup failure instead of treating it as no thread', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) {
        throw Object.assign(new Error('boom'), { status: 500 });
      }
      return { json: async () => [] };
    });

    await expect(
      provider.fetchComments('channel-1', 'token', postId, undefined, integration, client)
    ).rejects.toThrow('boom');
  });

  it.each<[string, string | undefined, unknown]>([
    ['channel', undefined, { message: 'unexpected' }],
    ['thread', 'thread-1', { message: 'unexpected' }],
    ['channel', undefined, null],
  ])('rejects a malformed %s messages page', async (_source, threadId, payload) => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (isPostUrl(url)) return postResponse(threadId);
      // Only the page of the source under test is malformed.
      if (threadId && !url.includes(`/channels/${threadId}/`)) {
        return { json: async () => [] };
      }
      return { json: async () => payload };
    });

    await expect(
      provider.fetchComments('channel-1', 'token', postId, undefined, integration, client)
    ).rejects.toThrow(/malformed/);
  });
});

describe('DiscordProvider.replyToComment', () => {
  it('returns the created message as raw so replies can target its channel', async () => {
    const provider = new DiscordProvider();
    const reply = { id: 'reply-9', channel_id: 'thread-1' };
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => reply,
    }));

    const result = await provider.replyToComment(
      'thread-1',
      'token',
      'post-1',
      'comment-1',
      'reply',
      { internalId: 'guild-1', name: 'Postmill', profile: 'postmill' } as any,
      { token: 'bot-token' } as any
    );

    expect(result.raw).toEqual(reply);
  });
});

describe('DiscordProvider.changeNickname', () => {
  const integration = { organizationId: 'org-1' } as any;
  const clientInformation = { token: 'second-bot-token' } as any;

  it('accepts Discord 204 and authenticates with the channel-bound bot token', async () => {
    const provider = new DiscordProvider();
    const fetchMock = vi.fn(async () => ({ status: 204 }));
    (provider as any).fetch = fetchMock;

    const result = await provider.changeNickname(
      'guild-1',
      'token',
      'New Name',
      integration,
      clientInformation
    );

    expect(result).toEqual({ name: 'New Name' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/guilds/guild-1/members/@me',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          Authorization: 'Bot second-bot-token',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ nick: 'New Name' }),
      })
    );
  });

  it('accepts Discord 200 with a JSON member body as a successful rename', async () => {
    const provider = new DiscordProvider();
    const response = {
      status: 200,
      text: vi.fn(async () => JSON.stringify({ nick: 'New Name' })),
      json: vi.fn(async () => ({ nick: 'New Name' })),
    };
    const fetchMock = vi.fn(async () => response);
    (provider as any).fetch = fetchMock;

    const result = await provider.changeNickname(
      'guild-1',
      'token',
      'New Name',
      integration,
      clientInformation
    );

    expect(result).toEqual({ name: 'New Name' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/guilds/guild-1/members/@me',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          Authorization: 'Bot second-bot-token',
        }),
        body: JSON.stringify({ nick: 'New Name' }),
      })
    );
    expect(response.text).toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });

  it('rejects a JSON 401 response instead of reporting a successful rename', async () => {
    const provider = new DiscordProvider();
    const response = {
      status: 401,
      json: vi.fn(async () => ({ message: '401: Unauthorized', code: 0 })),
    };
    (provider as any).fetch = vi.fn(async () => response);

    await expect(
      provider.changeNickname(
        'guild-1',
        'token',
        'Local only',
        integration,
        { token: '' } as any
      )
    ).rejects.toThrow('HTTP 401');
    expect(response.json).not.toHaveBeenCalled();
  });
});

describe('DiscordProvider.likeComment', () => {
  it('authenticates reactions with the bot token', async () => {
    const provider = new DiscordProvider();
    const calls: Array<[string, any]> = [];
    (provider as any).fetch = vi.fn(async (url: string, init: any) => {
      calls.push([url, init]);
      return { json: async () => ({}) };
    });

    await provider.likeComment(
      'thread-1',
      'token',
      'post-1',
      'comment-1',
      true,
      { internalId: 'guild-1' } as any,
      { token: 'bot-token' } as any
    );

    expect(calls[0][0]).toBe(
      `https://discord.com/api/channels/thread-1/messages/comment-1/reactions/${encodeURIComponent('👍')}/@me`
    );
    expect(calls[0][1]).toEqual({
      method: 'PUT',
      headers: { Authorization: 'Bot bot-token' },
    });
  });
});
