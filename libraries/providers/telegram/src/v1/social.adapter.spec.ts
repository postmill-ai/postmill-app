import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { clearAllCredentials, setCredentials } from '@postmill-ai/provider-kernel';
import { TelegramProvider } from './social.adapter';
import { resetTelegramUpdateReaders } from './update-reader';

beforeEach(() => {
  resetTelegramUpdateReaders();
  clearAllCredentials();
});

afterEach(() => {
  clearAllCredentials();
  vi.useRealTimers();
});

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

    // No chatId — the connect must not complete against a private DM, and the
    // response carries no cursor any more.
    expect(result).toEqual({});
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

  it('does not fail the connect when the non-admin notice cannot be sent', async () => {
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
      getChatMember: vi.fn(async () => ({ status: 'member' })),
      sendMessage: vi.fn(async () => {
        throw new Error('ETELEGRAM: 400 Bad Request: chat not found');
      }),
    });
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    await expect(provider.getBotId({ word: 'ab12' })).resolves.toEqual({
      chatId: -1001234567890,
    });
    // The send must be awaited and caught, not left floating.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('connect notice could not be sent')
    );
  });

  it('catches a rejected delayed delete instead of leaking an unhandled rejection', async () => {
    vi.useFakeTimers();
    const chatId = -1001234567890;
    const deleteMessage = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(
        new Error('ETELEGRAM: 400 Bad Request: message to delete not found')
      );
    const provider = makeProvider({
      getUpdates: vi.fn(async () => [
        {
          update_id: 100,
          channel_post: {
            message_id: 7,
            text: '/connect ab12',
            chat: { id: chatId, type: 'channel' },
          },
        },
      ]),
      getMe: vi.fn(async () => ({ id: 42 })),
      getChatMember: vi.fn(async () => ({
        status: 'administrator',
        can_delete_messages: true,
      })),
      deleteMessage,
      sendMessage: vi.fn(async () => ({ message_id: 8 })),
    });
    const warn = vi
      .spyOn((provider as any).logger, 'warn')
      .mockImplementation(() => undefined);

    // The real failure mode is the process-wide unhandledRejection event; a
    // rejection escaping the timer callback would be reported here.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(provider.getBotId({ word: 'ab12' })).resolves.toEqual({
        chatId,
      });

      await vi.advanceTimersByTimeAsync(10000);

      expect(deleteMessage).toHaveBeenLastCalledWith(chatId, 8);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('connect message could not be deleted')
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('TelegramProvider shared per-bot update reader', () => {
  const botToken = 'bot-token';
  const integration = { organizationId: 'org-1' } as any;

  const makeProvider = (bot: Record<string, unknown>) => {
    setCredentials('org-1', 'telegram', { clientId: botToken });
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => bot);
    return provider;
  };

  const connectUpdate = {
    update_id: 100,
    message: {
      message_id: 4,
      text: '/connect ab12',
      chat: { id: -1001234567890, type: 'channel' },
    },
  };

  const replyUpdate = {
    update_id: 101,
    message: {
      message_id: 201,
      text: 'reply on the post',
      date: 1700000000,
      chat: { id: -1001234567890 },
      from: { id: 5, first_name: 'Ada', username: 'ada' },
      reply_to_message: { message_id: 42 },
    },
  };

  const replyUpdateWithId = (updateId: number, messageId: number) => ({
    update_id: updateId,
    message: {
      message_id: messageId,
      text: `reply ${messageId}`,
      date: 1700000000,
      chat: { id: -1001234567890 },
      from: { id: 5, first_name: 'Ada', username: 'ada' },
      reply_to_message: { message_id: 42 },
    },
  });

  const ordinaryUpdate = (updateId: number) => ({
    update_id: updateId,
    message: {
      message_id: 1000 + updateId,
      text: `chatter ${updateId}`,
      date: 1700000000,
      chat: { id: -1001234567890 },
    },
  });

  const botBasics = () => ({
    getMe: vi.fn(async () => ({ id: 42, username: 'postmill_bot' })),
    getChatMember: vi.fn(async () => ({
      status: 'administrator',
      can_delete_messages: true,
    })),
    deleteMessage: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({ message_id: 8 })),
  });

  const makeBot = (updates: unknown[]) => ({
    getUpdates: vi.fn(async () => updates),
    ...botBasics(),
  });

  // A fake bot that applies Bot API offset semantics: calling getUpdates with
  // an offset confirms (deletes) everything below it, and no offset returns the
  // oldest unconfirmed updates up to `limit`. This is what makes the backlog
  // cases meaningful — a fake that re-serves everything cannot catch a poll
  // that never advances.
  const makeQueueBot = (queue: any[]) => {
    let confirmed = 0;
    return {
      ...botBasics(),
      getUpdates: vi.fn(async (params: { offset?: number; limit?: number } = {}) => {
        if (params.offset !== undefined) {
          confirmed = Math.max(confirmed, params.offset);
        }
        return queue
          .filter((update) => update.update_id >= confirmed)
          .slice(0, params.limit ?? 100);
      }),
    };
  };

  const connectAt = (updateId: number) => ({
    update_id: updateId,
    message: {
      message_id: 9000 + updateId,
      text: '/connect ab12',
      chat: { id: -1001234567890, type: 'channel' },
    },
  });

  it('a connect poll does not drop pending comment replies', async () => {
    const bot = makeBot([connectUpdate, replyUpdate]);
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({ chatId: -1001234567890 });

    // The connect poll must not acknowledge the queue: the reply is still
    // available to the comment drain that follows.
    const drained = await provider.fetchCommentUpdates(
      'chat',
      'chat',
      integration,
      undefined,
      { client_id: botToken } as any
    );

    expect(drained.updates).toHaveLength(1);
    expect(drained.updates[0].postPlatformId).toBe('42');
    expect(drained.updates[0].comment.platformCommentId).toBe('201');
    // Both consumers have now handled the batch, so the next cursor is safe to
    // persist (it acknowledges updates 100 and 101).
    expect(drained.nextCursor).toBe('102');
  });

  it('a comment drain does not swallow a pending /connect message', async () => {
    const bot = makeBot([replyUpdate, connectUpdate]);
    const provider = makeProvider(bot);

    const drained = await provider.fetchCommentUpdates(
      'chat',
      'chat',
      integration,
      undefined,
      { client_id: botToken } as any
    );

    // The reply is delivered, but the unclaimed connect update pins the
    // acknowledgement cursor so the next read replays the batch.
    expect(drained.updates).toHaveLength(1);
    expect(drained.nextCursor).toBeUndefined();

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({ chatId: -1001234567890 });
  });

  it('never uses the browser-supplied id as the polling offset', async () => {
    const bot = makeBot([connectUpdate]);
    const provider = makeProvider(bot);

    await provider.getBotId({ word: 'ab12', id: 999 }, integration);

    expect(bot.getUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ offset: undefined })
    );
  });

  it('releases a connect command when the handler throws so the next poll retries', async () => {
    const bot = makeBot([connectUpdate]);
    (bot.getMe as any).mockRejectedValueOnce(new Error('telegram down'));
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).rejects.toThrow('telegram down');

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({ chatId: -1001234567890 });
  });

  it('reaches a /connect behind a full page of channel chatter', async () => {
    // 120 ordinary group messages fill the first page; the command is 121.
    const queue = [
      ...Array.from({ length: 120 }, (_, index) => ordinaryUpdate(index + 1)),
      connectAt(121),
    ];
    const bot = makeQueueBot(queue);
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({ chatId: -1001234567890 });
    // It acknowledged the first page (which staged nothing it could lose) to
    // reach the second, and stopped as soon as the command was staged.
    expect(bot.getUpdates).toHaveBeenCalledTimes(2);
  });

  it('persists replies before paging past them to reach a /connect', async () => {
    // The first page holds replies; the command sits behind them on page two.
    const queue: any[] = [];
    for (let id = 1; id <= 120; id++) {
      queue.push(
        id === 5 || id === 50 || id === 99
          ? replyUpdateWithId(id, 300 + id)
          : ordinaryUpdate(id)
      );
    }
    queue.push(connectAt(121));
    const bot = makeQueueBot(queue);
    const provider = makeProvider(bot);

    const persisted: unknown[] = [];
    let storedCursor: string | undefined;
    const persistReplies = vi.fn(
      async (batch: {
        updates: any[];
        nextCursor?: string;
      }) => {
        persisted.push(...batch.updates);
        if (batch.nextCursor) {
          storedCursor = batch.nextCursor;
        }
      }
    );

    await expect(
      provider.getBotId({ word: 'ab12' }, integration, undefined, {
        persistReplies,
      })
    ).resolves.toEqual({ chatId: -1001234567890 });

    // Each reply on the acknowledged page was written before the poll moved on.
    expect(persistReplies).toHaveBeenCalledTimes(1);
    expect(
      (persisted as any[]).map((u) => u.comment.platformCommentId)
    ).toEqual(['305', '350', '399']);
    expect((persisted as any[])[0].chatPlatformId).toBe('-1001234567890');
    // The acknowledgement cursor covers the page those replies came from.
    expect(storedCursor).toBe('101');

    // The connect-time pass was the replies' final consumer: it persisted them
    // and dispatched their webhooks. Later drains resume past them via the
    // stored cursor, so they must not be returned (or notified) again.
    const drained = await provider.fetchCommentUpdates(
      'chat',
      'chat',
      integration,
      storedCursor,
      { client_id: botToken } as any
    );
    expect(drained.updates).toEqual([]);
    expect(drained.nextCursor).toBe('122');
  });

  it('does not move the acknowledgement past replies it cannot persist', async () => {
    const queue = [
      ...Array.from({ length: 99 }, (_, index) => ordinaryUpdate(index + 1)),
      replyUpdateWithId(100, 400),
      connectAt(121),
    ];
    const bot = makeQueueBot(queue);
    const provider = makeProvider(bot);

    // No sink: the page with a reply must stay unacknowledged, so the command
    // behind it is not reachable yet.
    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({});

    const drained = await provider.fetchCommentUpdates(
      'chat',
      'chat',
      integration,
      undefined,
      { client_id: botToken } as any
    );
    expect(drained.updates.map((u) => u.comment.platformCommentId)).toEqual([
      '400',
    ]);
    expect(drained.nextCursor).toBe('101');

    // Once the drain's cursor is stored, the next connect poll resumes past
    // the replies and finds the command.
    await expect(
      provider.getBotId({ word: 'ab12' }, integration, undefined, {
        cursor: drained.nextCursor,
        persistReplies: vi.fn(async () => undefined),
      })
    ).resolves.toEqual({ chatId: -1001234567890 });
  });

  it('returns no cursor in the connect response', async () => {
    const bot = makeBot([replyUpdate]);
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({});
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
