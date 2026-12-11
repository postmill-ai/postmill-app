import { describe, it, expect, vi } from 'vitest';
import { DiscordProvider } from './social.adapter';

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

  const message = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    type: 0,
    content: id,
    timestamp: '2026-01-01T00:00:00.000Z',
    author: { id: 'user-1', username: 'user' },
    ...extra,
  });

  it('returns only channel messages that reference the post message', async () => {
    const provider = new DiscordProvider();
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (url.endsWith('/channels/channel-1/messages/post-1')) {
        return { json: async () => ({ id: 'post-1' }) };
      }
      return {
        json: async () => [
          message('reply-1', {
            type: 19,
            message_reference: { message_id: 'post-1' },
          }),
          // Minimal fixtures may omit `type`; the reference alone is enough.
          message('reply-no-type', {
            type: undefined,
            message_reference: { message_id: 'post-1' },
          }),
          message('unrelated-chatter'),
          message('reply-other-post', {
            type: 19,
            message_reference: { message_id: 'post-2' },
          }),
          // Pin notices reference the pinned message but are not comments.
          message('pin-notice', {
            type: 6,
            message_reference: { message_id: 'post-1' },
          }),
        ],
      };
    });

    const result = await provider.fetchComments(
      'channel-1',
      'token',
      'post-1',
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      'reply-1',
      'reply-no-type',
    ]);
    expect(fetched.some((url) => url.includes('/messages?limit=100'))).toBe(true);
  });

  it('returns messages from a thread started on the post message', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/channels/channel-1/messages/post-1')) {
        return { json: async () => ({ thread: { id: 'thread-1' } }) };
      }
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
      'post-1',
      undefined,
      integration,
      client
    );

    expect(result.comments.map((c) => c.platformCommentId)).toEqual([
      'thread-comment-1',
      'thread-comment-2',
    ]);
    expect(result.comments[0].parentPlatformCommentId).toBe('post-1');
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
      if (url.endsWith('/channels/channel-1/messages/post-1')) {
        return { json: async () => ({ thread: { id: 'thread-1' } }) };
      }
      if (url.includes('/channels/thread-1/messages')) {
        return {
          json: async () => [
            message('bot-follow-up', {
              author: { id: 'bot-user', bot: true, username: 'postmill' },
            }),
            message('other-bot', {
              author: { id: 'other-bot', bot: true, username: 'other' },
            }),
            message('customer', {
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
      'post-1',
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
      ['bot-follow-up', 'bot-user', true],
      ['other-bot', 'other-bot', undefined],
      ['customer', 'customer-1', undefined],
    ]);
    expect(fetched.filter((url) => url.endsWith('/users/@me'))).toHaveLength(1);
  });

  it('continues channel pagination through the cursor', async () => {
    const provider = new DiscordProvider();
    const pages = [
      Array.from({ length: 100 }, (_, i) => message(`chatter-${i}`)),
      [
        message('reply-old', {
          type: 19,
          message_reference: { message_id: 'post-1' },
        }),
      ],
    ];
    let page = 0;
    const fetched: string[] = [];
    (provider as any).fetch = vi.fn(async (url: string) => {
      fetched.push(url);
      if (url.endsWith('/channels/channel-1/messages/post-1')) {
        return { json: async () => ({ id: 'post-1' }) };
      }
      return { json: async () => pages[page++] };
    });

    const first = await provider.fetchComments(
      'channel-1',
      'token',
      'post-1',
      undefined,
      integration,
      client
    );
    expect(first.nextCursor).toBeDefined();
    expect(first.comments).toEqual([]);

    const second = await provider.fetchComments(
      'channel-1',
      'token',
      'post-1',
      first.nextCursor,
      integration,
      client
    );

    expect(second.nextCursor).toBeUndefined();
    expect(second.comments.map((c) => c.platformCommentId)).toEqual([
      'reply-old',
    ]);
    expect(fetched).toContain(
      'https://discord.com/api/channels/channel-1/messages?limit=100&before=chatter-99'
    );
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
