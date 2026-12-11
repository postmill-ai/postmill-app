import { describe, it, expect, vi } from 'vitest';
import { TelegramProvider } from './social.adapter';

describe('TelegramProvider.analytics', () => {
  it('logs a warning and returns [] when the member-count call throws', async () => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getChatMemberCount: vi.fn(async () => {
        throw new Error('boom');
      }),
    }));
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await provider.analytics('chat-id', 'token', 0, {
      client_id: 'bot-token',
    } as any);

    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Telegram analytics failed');
    // Security 3AK: no token/body content in the logged message.
    const msg = warn.mock.calls[0]?.[0] as string;
    expect(msg).not.toContain('bot-token');
  });
});

describe('TelegramProvider.getBotId', () => {
  const makeProvider = (bot: Record<string, unknown>) => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => bot);
    return provider;
  };

  it('DM misfire: guides the user and keeps polling instead of connecting the private chat', async () => {
    const sendMessage = vi.fn(async () => ({ message_id: 9 }));
    const provider = makeProvider({
      getUpdates: vi.fn(async () => [
        {
          update_id: 100,
          message: {
            message_id: 4,
            text: '/connect ab12',
            chat: { id: 8861130977, type: 'private' },
          },
        },
      ]),
      sendMessage,
    });

    const result = await provider.getBotId({ word: 'ab12' });

    // No chatId — the connect must not complete against a private DM.
    expect(result).toEqual({ lastChatId: 101 });
    expect(sendMessage).toHaveBeenCalledWith(
      8861130977,
      expect.stringContaining('in your channel or group')
    );
  });

  it('channel_post match returns the chat id', async () => {
    const provider = makeProvider({
      getUpdates: vi.fn(async () => [
        {
          update_id: 100,
          channel_post: {
            message_id: 7,
            text: '/connect ab12',
            chat: { id: -1001234567890, type: 'channel' },
          },
        },
      ]),
      getMe: vi.fn(async () => ({ id: 42 })),
      getChatMember: vi.fn(async () => ({
        status: 'administrator',
        can_delete_messages: true,
      })),
      deleteMessage: vi.fn(async () => true),
      sendMessage: vi.fn(async () => ({ message_id: 8 })),
    });

    const result = await provider.getBotId({ word: 'ab12' });

    expect(result).toEqual({ chatId: -1001234567890 });
  });
});

describe('TelegramProvider.post media resolution', () => {
  it('maps local frontend-URL uploads to the file on disk (Bot API needs a real upload)', async () => {
    const savedFrontend = process.env.FRONTEND_URL;
    const savedUpload = process.env.UPLOAD_DIRECTORY;
    const savedProvider = process.env.STORAGE_PROVIDER;
    process.env.FRONTEND_URL = 'https://app.postmill.ai';
    process.env.UPLOAD_DIRECTORY = '/srv/uploads';
    process.env.STORAGE_PROVIDER = 'local';
    try {
      const sendPhoto = vi.fn(async () => ({ message_id: 11 }));
      const provider = new TelegramProvider();
      (provider as any).createBot = vi.fn(() => ({ sendPhoto }));

      const result = await provider.post(
        'chan',
        '-1001',
        [
          {
            id: 'p1',
            message: 'hello',
            media: [
              {
                id: 'm1',
                path: 'https://app.postmill.ai/uploads/org/2026/09/04/pic.jpg',
              },
            ],
          } as any,
        ],
        {} as any,
        { client_id: 'bot-token' } as any
      );

      // Disk path, not the stripped "/uploads/..." that 400s with
      // "URL host is empty".
      expect(sendPhoto.mock.calls[0][1]).toBe('/srv/uploads/org/2026/09/04/pic.jpg');
      expect(result[0].releaseURL).toBe('https://t.me/chan/11');
    } finally {
      process.env.FRONTEND_URL = savedFrontend;
      process.env.UPLOAD_DIRECTORY = savedUpload;
      process.env.STORAGE_PROVIDER = savedProvider;
    }
  });

  it('keeps legacy upload URLs remote in S3 mode so Telegram follows the bucket redirect', async () => {
    const savedFrontend = process.env.FRONTEND_URL;
    const savedUpload = process.env.UPLOAD_DIRECTORY;
    const savedProvider = process.env.STORAGE_PROVIDER;
    process.env.FRONTEND_URL = 'https://app.postmill.ai';
    process.env.UPLOAD_DIRECTORY = '/srv/uploads';
    process.env.STORAGE_PROVIDER = 's3';
    try {
      const sendPhoto = vi.fn(async () => ({ message_id: 13 }));
      const provider = new TelegramProvider();
      (provider as any).createBot = vi.fn(() => ({ sendPhoto }));
      const path = 'https://app.postmill.ai/uploads/org/2026/09/04/pic.jpg';

      await provider.post(
        'chan',
        '-1001',
        [{ id: 'p1', message: 'hello', media: [{ id: 'm1', path }] } as any],
        {} as any,
        { client_id: 'bot-token' } as any
      );

      expect(sendPhoto.mock.calls[0][1]).toBe(path);
    } finally {
      process.env.FRONTEND_URL = savedFrontend;
      process.env.UPLOAD_DIRECTORY = savedUpload;
      process.env.STORAGE_PROVIDER = savedProvider;
    }
  });

  it('passes remote storage URLs through untouched', async () => {
    const sendPhoto = vi.fn(async () => ({ message_id: 12 }));
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendPhoto }));

    await provider.post(
      'chan',
      '-1001',
      [
        {
          id: 'p1',
          message: 'hello',
          media: [{ id: 'm1', path: 'https://cdn.example.com/x/pic.jpg' }],
        } as any,
      ],
      {} as any,
      { client_id: 'bot-token' } as any
    );

    expect(sendPhoto.mock.calls[0][1]).toBe('https://cdn.example.com/x/pic.jpg');
  });
});

describe('TelegramProvider.authenticate', () => {
  it('accepts the platform env-app credential shape (token, not client_id)', async () => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getChat: vi.fn(async () => ({
        id: -1001234567890,
        title: 'Postmill AI',
        username: 'postmill_ai',
      })),
    }));

    // Env-app resolution (TELEGRAM_TOKEN) surfaces the bot token as `token`
    // with an empty client_id — authenticate must not EFATAL on it.
    const result = await provider.authenticate(
      { code: '-1001234567890', codeVerifier: '' },
      { client_id: '', token: 'env-bot-token' } as any
    );

    expect((result as any).id).toBe('postmill_ai');
    expect((result as any).accessToken).toBe('-1001234567890');
  });
});


describe('TelegramProvider queue-backed comments', () => {
  const makeProvider = (getUpdates: ReturnType<typeof vi.fn>) => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ getUpdates }));
    return provider;
  };

  it('drains every pending reply once, with the chat it came from', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 10,
        message: {
          message_id: 101,
          text: 'reply on A',
          date: 1700000000,
          chat: { id: -1001 },
          from: { id: 5, first_name: 'Ada', username: 'ada' },
          reply_to_message: { message_id: 42 },
        },
      },
      {
        update_id: 11,
        message: {
          message_id: 102,
          text: 'same message id in another chat',
          date: 1700000001,
          chat: { id: -2002 },
          from: { id: 6, first_name: 'Linus' },
          reply_to_message: { message_id: 42 },
        },
      },
      {
        update_id: 12,
        message: {
          message_id: 103,
          text: 'not a reply',
          date: 1700000002,
          chat: { id: -1001 },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchCommentUpdates(
      'chat-id',
      'chat-id',
      {} as any,
      undefined,
      { client_id: 'bot-token' } as any,
    );

    expect(getUpdates).toHaveBeenCalledWith({
      offset: undefined,
      allowed_updates: ['message', 'channel_post'],
      limit: 100,
    });
    expect(result.updates).toHaveLength(2);
    // Message ids are per chat, so the update must carry the chat id too.
    expect(result.updates[0]).toMatchObject({
      chatPlatformId: '-1001',
      postPlatformId: '42',
      comment: { platformCommentId: '101', content: 'reply on A' },
    });
    expect(result.updates[1]).toMatchObject({
      chatPlatformId: '-2002',
      postPlatformId: '42',
      comment: {
        platformCommentId: '102',
        content: 'same message id in another chat',
      },
    });
    // The cursor is only a hint; the caller stores it after persisting.
    expect(result.nextCursor).toBe('13');
  });

  it('maps a linked discussion-group reply back to the original channel post', async () => {
    // A channel post (42 in channel -1001234567890) is automatically copied
    // into its discussion group (message 777 in -1009999). Comments reply to
    // that group copy, so the update must carry the original channel target —
    // not the group chat and the copy's message id.
    const getUpdates = vi.fn(async () => [
      {
        update_id: 20,
        message: {
          message_id: 501,
          text: 'comment under the channel post',
          date: 1700000100,
          chat: { id: -1009999, type: 'supergroup' },
          from: { id: 7, first_name: 'Grace', username: 'grace' },
          reply_to_message: {
            message_id: 777,
            date: 1700000000,
            chat: { id: -1009999, type: 'supergroup' },
            is_automatic_forward: true,
            forward_from_chat: { id: -1001234567890, type: 'channel' },
            forward_from_message_id: 42,
          },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchCommentUpdates(
      'chat-id',
      '-1001234567890',
      {} as any,
      undefined,
      { client_id: 'bot-token' } as any,
    );

    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]).toMatchObject({
      chatPlatformId: '-1001234567890',
      postPlatformId: '42',
      comment: {
        platformCommentId: '501',
        content: 'comment under the channel post',
        author: { id: '7', name: 'Grace', username: 'grace' },
      },
    });
  });

  it('per-post fetchComments matches a discussion-group reply to the channel post', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 21,
        message: {
          message_id: 502,
          text: 'comment under the channel post',
          date: 1700000200,
          chat: { id: -1009999, type: 'supergroup' },
          from: { id: 8, first_name: 'Alan' },
          reply_to_message: {
            message_id: 778,
            date: 1700000000,
            chat: { id: -1009999, type: 'supergroup' },
            is_automatic_forward: true,
            forward_from_chat: { id: -1001234567890, type: 'channel' },
            forward_from_message_id: 42,
          },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchComments(
      'chat-id',
      '-1001234567890',
      '42',
      undefined,
      {} as any,
      { client_id: 'bot-token' } as any,
    );

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].platformCommentId).toBe('502');
    expect(result.nextCursor).toBeUndefined();
  });

  it('emits a reply to another comment with the chat and replied-to comment id', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 23,
        message: {
          message_id: 504,
          text: 'nested reply',
          date: 1700000400,
          chat: { id: -1001 },
          from: { id: 10, first_name: 'Nadia' },
          reply_to_message: {
            message_id: 200,
            text: 'parent comment',
            date: 1700000300,
            chat: { id: -1001 },
          },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchCommentUpdates(
      'chat-id',
      '-1001',
      {} as any,
      undefined,
      { client_id: 'bot-token' } as any,
    );

    // The service resolves (chat, 200) against stored comments; the adapter must
    // not turn the parent comment id into a post id on its own.
    expect(result.updates[0]).toMatchObject({
      chatPlatformId: '-1001',
      postPlatformId: '200',
      comment: {
        platformCommentId: '504',
        parentPlatformCommentId: undefined,
      },
    });
  });

  it('keeps a manual forward in its own chat instead of the forwarded channel', async () => {
    // A user can forward any channel post by hand; that message carries
    // `forward_from_chat` / `forward_from_message_id` too, but without
    // `is_automatic_forward`. Treating it as the linked-group copy would let
    // anyone drive replies into another org's post.
    const getUpdates = vi.fn(async () => [
      {
        update_id: 22,
        message: {
          message_id: 503,
          text: 'reply to a manually forwarded post',
          date: 1700000300,
          chat: { id: -1007777, type: 'supergroup' },
          from: { id: 9, first_name: 'Mallory' },
          reply_to_message: {
            message_id: 888,
            date: 1700000000,
            chat: { id: -1007777, type: 'supergroup' },
            forward_from_chat: { id: -1001234567890, type: 'channel' },
            forward_from_message_id: 42,
          },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchCommentUpdates(
      'chat-id',
      '-1001234567890',
      {} as any,
      undefined,
      { client_id: 'bot-token' } as any,
    );

    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]).toMatchObject({
      chatPlatformId: '-1007777',
      postPlatformId: '888',
      comment: { platformCommentId: '503' },
    });
  });

  it('reads an automatic forward from forward_origin when the legacy fields are absent', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 23,
        message: {
          message_id: 504,
          text: 'comment under the channel post',
          date: 1700000400,
          chat: { id: -1009999, type: 'supergroup' },
          from: { id: 10, first_name: 'Barbara' },
          reply_to_message: {
            message_id: 889,
            date: 1700000000,
            chat: { id: -1009999, type: 'supergroup' },
            is_automatic_forward: true,
            forward_origin: {
              type: 'channel',
              chat: { id: -1001234567890, type: 'channel' },
              message_id: 42,
            },
          },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchCommentUpdates(
      'chat-id',
      '-1001234567890',
      {} as any,
      undefined,
      { client_id: 'bot-token' } as any,
    );

    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]).toMatchObject({
      chatPlatformId: '-1001234567890',
      postPlatformId: '42',
      comment: { platformCommentId: '504' },
    });
  });

  it('passes the persisted cursor as the acknowledgement offset', async () => {
    const getUpdates = vi.fn(async () => []);
    const provider = makeProvider(getUpdates);

    await provider.fetchCommentUpdates(
      'chat-id',
      'chat-id',
      {} as any,
      '13',
      { client_id: 'bot-token' } as any,
    );

    expect(getUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 13 }),
    );
  });

  it('per-post fetchComments never acknowledges the bot queue or crosses chats', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 10,
        message: {
          message_id: 101,
          text: 'reply on A',
          date: 1700000000,
          chat: { id: -1001 },
          from: { id: 5, first_name: 'Ada' },
          reply_to_message: { message_id: 42 },
        },
      },
      {
        update_id: 11,
        message: {
          message_id: 102,
          text: 'reply to the same message id in another chat',
          date: 1700000001,
          chat: { id: -2002 },
          from: { id: 6, first_name: 'Linus' },
          reply_to_message: { message_id: 42 },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchComments(
      'chat-id',
      '-1001',
      '42',
      '13',
      {} as any,
      { client_id: 'bot-token' } as any,
    );

    expect(getUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ offset: undefined }),
    );
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].platformCommentId).toBe('101');
    expect(result.nextCursor).toBeUndefined();
  });
});

describe('TelegramProvider.replyToComment', () => {
  const makeProvider = (sendMessage: ReturnType<typeof vi.fn>) => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMessage }));
    return provider;
  };

  it('replies in the discussion group the comment came from, not the channel', async () => {
    const sendMessage = vi.fn(async () => ({ message_id: 900 }));
    const provider = makeProvider(sendMessage);

    const result = await provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '501',
      'Thanks!',
      {} as any,
      { client_id: 'bot-token' } as any,
      {
        parentCommentRaw: JSON.stringify({
          message_id: 501,
          chat: { id: -1009999, type: 'supergroup' },
        }),
      },
    );

    // The comment id (501) only exists in the group, so sending it to the
    // channel would either fail or reply to an unrelated channel message.
    expect(sendMessage).toHaveBeenCalledWith(-1009999, 'Thanks!', {
      reply_to_message_id: 501,
      parse_mode: 'HTML',
    });
    expect(result.platformCommentId).toBe('900');
  });

  it('stores the sent message so a reply to Postmill’s own reply stays in the group', async () => {
    // Telegram never delivers the bot's own messages through getUpdates, so a
    // reply to Postmill's reply only knows its chat from the stored raw payload.
    // Without it the follow-up falls back to the channel, where message 900
    // does not exist.
    const sent = { message_id: 900, chat: { id: -1009999, type: 'supergroup' } };
    const sendMessage = vi.fn(async () => sent);
    const provider = makeProvider(sendMessage);

    const result = await provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '501',
      'Thanks!',
      {} as any,
      { client_id: 'bot-token' } as any,
      {
        parentCommentRaw: JSON.stringify({
          message_id: 501,
          chat: { id: -1009999, type: 'supergroup' },
        }),
      },
    );

    expect(result.raw).toEqual(sent);

    const followUp = await provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '900',
      'Thanks again!',
      {} as any,
      { client_id: 'bot-token' } as any,
      { parentCommentRaw: JSON.stringify(result.raw) },
    );

    expect(sendMessage).toHaveBeenLastCalledWith(-1009999, 'Thanks again!', {
      reply_to_message_id: 900,
      parse_mode: 'HTML',
    });
    expect(followUp.platformCommentId).toBe('900');
  });

  it('falls back to the connected chat when the stored raw payload is missing', async () => {
    const sendMessage = vi.fn(async () => ({ message_id: 901 }));
    const provider = makeProvider(sendMessage);

    await provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '43',
      'Thanks!',
      {} as any,
      { client_id: 'bot-token' } as any,
    );

    expect(sendMessage).toHaveBeenCalledWith('-1001234567890', 'Thanks!', {
      reply_to_message_id: 43,
      parse_mode: 'HTML',
    });
  });
});

describe('TelegramProvider.deletePost', () => {
  it('deletes the message from the connected chat', async () => {
    const deleteMessage = vi.fn().mockResolvedValue(true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ deleteMessage }));

    const result = await provider.deletePost(
      'chat',
      '-100123',
      { id: 'post-1', releaseId: '42' },
      {} as any,
      { client_id: 'bot-token', client_secret: '', instanceUrl: '' }
    );

    expect(deleteMessage).toHaveBeenCalledWith('-100123', 42);
    expect(result).toEqual({ status: 'deleted' });
  });

  it('maps an already missing message to already_deleted', async () => {
    const deleteMessage = vi.fn().mockRejectedValue(new Error('ETELEGRAM: 400 Bad Request: message to delete not found'));
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ deleteMessage }));

    const result = await provider.deletePost(
      'chat',
      '-100123',
      { id: 'post-1', releaseId: '42' },
      {} as any,
      { client_id: 'bot-token', client_secret: '', instanceUrl: '' }
    );

    expect(result).toEqual({ status: 'already_deleted' });
  });
});
