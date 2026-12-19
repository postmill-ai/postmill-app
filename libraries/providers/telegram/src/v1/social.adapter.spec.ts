import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  setSocialFetchPorts,
  SocialCommentAmbiguousError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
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

describe('TelegramProvider.processMedia', () => {
  it('classifies a query-string image as a photo with its real filename', () => {
    const provider = new TelegramProvider();
    const [media] = (provider as any).processMedia([
      { id: 'm1', path: 'https://cdn.example.com/x/pic.png?x=1#f' },
    ]);

    expect(media.type).toBe('photo');
    expect(media.media).toBe('https://cdn.example.com/x/pic.png?x=1#f');
    expect(media.fileOptions).toEqual({
      filename: 'pic.png',
      contentType: 'image/png',
    });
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

  it("detaches a stale comms webhook on the org's channel bot and retries", async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce([
        {
          update_id: 100,
          channel_post: {
            message_id: 7,
            text: '/connect ab12',
            chat: { id: -1001234567890, type: 'channel' },
          },
        },
      ]);
    const deleteWebHook = vi.fn(async () => true);
    const provider = makeProvider({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://api.example.com/webhooks/comms/telegram/tok',
      })),
      getMe: vi.fn(async () => ({ id: 42 })),
      getChatMember: vi.fn(async () => ({
        status: 'administrator',
        can_delete_messages: true,
      })),
      deleteMessage: vi.fn(async () => true),
      sendMessage: vi.fn(async () => ({ message_id: 8 })),
    });
    (provider as any).resolveBotToken = vi.fn(() => 'channel-bot');
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    const result = await provider.getBotId(
      { word: 'ab12' },
      { organizationId: 'org-1' } as any,
      { client_id: 'channel-bot', commsWebhookToken: 'tok' } as any
    );

    expect(deleteWebHook).toHaveBeenCalledTimes(1);
    expect(getUpdates).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ chatId: -1001234567890 });
  });

  it("never detaches another org's comms webhook on a shared bot", async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi.fn().mockRejectedValue(conflict);
    const deleteWebHook = vi.fn(async () => true);
    const provider = makeProvider({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://api.example.com/webhooks/comms/telegram/org-b-token',
      })),
    });
    (provider as any).resolveBotToken = vi.fn(() => 'shared-bot');
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      provider.getBotId(
        { word: 'ab12' },
        { organizationId: 'org-a' } as any,
        { client_id: 'shared-bot', commsWebhookToken: 'org-a-token' } as any
      )
    ).rejects.toThrow(/webhook is active/);
    expect(deleteWebHook).not.toHaveBeenCalled();
    expect(getUpdates).toHaveBeenCalledTimes(1);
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

describe('TelegramProvider.fetchComments', () => {
  it("detaches a stale comms webhook on the org's channel bot and still returns comments", async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce([
        {
          update_id: 20,
          message: {
            message_id: 10,
            text: 'nice post',
            date: 1700000000,
            reply_to_message: { message_id: 7 },
            from: { id: 55, first_name: 'Ada' },
            chat: { id: -1001234567890 },
          },
        },
      ]);
    const deleteWebHook = vi.fn(async () => true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://api.example.com/webhooks/comms/telegram/tok',
      })),
    }));
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    const result = await provider.fetchComments(
      'chan',
      '-1001234567890',
      '7',
      undefined,
      {} as any,
      { client_id: 'channel-bot', commsWebhookToken: 'tok' } as any
    );

    expect(deleteWebHook).toHaveBeenCalledTimes(1);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].platformCommentId).toBe('10');
    // Per-post reads must not acknowledge the bot-wide queue.
    expect(result.nextCursor).toBeUndefined();
  });

  it("never detaches another org's comms webhook on a shared bot", async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi.fn().mockRejectedValue(conflict);
    const deleteWebHook = vi.fn(async () => true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://api.example.com/webhooks/comms/telegram/org-b-token',
      })),
    }));
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      provider.fetchComments(
        'chan',
        'chat-id',
        '7',
        undefined,
        {} as any,
        { client_id: 'shared-bot', commsWebhookToken: 'org-a-token' } as any
      )
    ).rejects.toThrow(/webhook is active/);
    expect(deleteWebHook).not.toHaveBeenCalled();
    expect(getUpdates).toHaveBeenCalledTimes(1);
  });

  it("leaves a BYO bot's own webhook alone and surfaces the getUpdates conflict", async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi.fn().mockRejectedValue(conflict);
    const deleteWebHook = vi.fn(async () => true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://bots.example.org/my-own-app',
      })),
    }));
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      provider.fetchComments(
        'chan',
        'chat-id',
        '7',
        undefined,
        {} as any,
        { client_id: 'byo-bot' } as any
      )
    ).rejects.toThrow(/webhook is active/);
    expect(deleteWebHook).not.toHaveBeenCalled();
    expect(getUpdates).toHaveBeenCalledTimes(1);
  });

  it('leaves a Postmill comms webhook alone when the org has no comms config', async () => {
    const conflict = new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );
    const getUpdates = vi.fn().mockRejectedValue(conflict);
    const deleteWebHook = vi.fn(async () => true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({
      getUpdates,
      deleteWebHook,
      getWebHookInfo: vi.fn(async () => ({
        url: 'https://api.example.com/webhooks/comms/telegram/some-token',
      })),
    }));
    vi.spyOn((provider as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      provider.fetchComments(
        'chan',
        'chat-id',
        '7',
        undefined,
        {} as any,
        { client_id: 'channel-bot' } as any
      )
    ).rejects.toThrow(/webhook is active/);
    expect(deleteWebHook).not.toHaveBeenCalled();
    expect(getUpdates).toHaveBeenCalledTimes(1);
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

  it('retries a released /connect even after the unclaimed-command cap elapses', async () => {
    vi.useFakeTimers();
    const bot = makeBot([connectUpdate]);
    (bot.getMe as any).mockRejectedValueOnce(new Error('telegram down'));
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).rejects.toThrow('telegram down');

    // The dialog's retry poll can arrive at or beyond the 5-second unclaimed
    // cap measured from when the update was first staged.
    await vi.advanceTimersByTimeAsync(5000);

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

  it('an unclaimed /connect does not stop later updates in the queue from being processed', async () => {
    vi.useFakeTimers();
    const unclaimed = {
      update_id: 1,
      message: {
        message_id: 9001,
        text: '/connect other',
        chat: { id: -1001234567890, type: 'channel' },
      },
    };
    // The unclaimed command shares a full first page with channel chatter; the
    // dialog's real command sits behind it on page two.
    const queue = [
      unclaimed,
      ...Array.from({ length: 99 }, (_, index) => ordinaryUpdate(index + 2)),
      connectAt(101),
    ];
    const bot = makeQueueBot(queue);
    (bot.getChatMember as any).mockResolvedValue({ status: 'member' });
    const provider = makeProvider(bot);

    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({});
    expect(bot.getUpdates).toHaveBeenCalledTimes(1);

    // The command only pins acknowledgement for the short cap, not 5 minutes.
    await vi.advanceTimersByTimeAsync(5000);
    await expect(
      provider.getBotId({ word: 'ab12' }, integration)
    ).resolves.toEqual({ chatId: -1001234567890 });
    expect(bot.getUpdates).toHaveBeenCalledTimes(3);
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

    // Each reply on the acknowledged page was written before the poll moved on,
    // and the handled /connect settles its own cursor so other replicas do not
    // replay the command.
    expect(persistReplies).toHaveBeenCalledTimes(2);
    expect(
      (persisted as any[]).map((u) => u.comment.platformCommentId)
    ).toEqual(['305', '350', '399']);
    expect((persisted as any[])[0].chatPlatformId).toBe('-1001234567890');
    expect(persistReplies.mock.calls[1][0]).toEqual({
      updates: [],
      nextCursor: '122',
    });
    // The acknowledgement cursor covers the replies and the claimed connect.
    expect(storedCursor).toBe('122');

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
    expect(drained.nextCursor).toBeUndefined();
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

describe('TelegramProvider HTML payloads', () => {
  const html =
    '<p><strong>Bold</strong> <em>Italic</em> <s>Strike</s> <code>Code</code> <u>Under</u></p>';
  const expected = '<b>Bold</b> <i>Italic</i> <s>Strike</s> <code>Code</code> <u>Under</u>\n';

  it('keeps italic, strikethrough and monospace in text messages', async () => {
    const sendMessage = vi.fn(async () => ({ message_id: 21 }));
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMessage }));

    await provider.post(
      'chan',
      '-1001',
      [{ id: 'p1', message: html } as any],
      {} as any,
      { client_id: 'bot-token' } as any
    );

    expect(sendMessage.mock.calls[0][1]).toBe(expected);
  });

  it('keeps italic, strikethrough and monospace in photo captions', async () => {
    const sendPhoto = vi.fn(async () => ({ message_id: 22 }));
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendPhoto }));

    await provider.post(
      'chan',
      '-1001',
      [
        {
          id: 'p1',
          message: html,
          media: [{ id: 'm1', path: 'https://cdn.example.com/x/pic.jpg' }],
        } as any,
      ],
      {} as any,
      { client_id: 'bot-token' } as any
    );

    expect(sendPhoto.mock.calls[0][2].caption).toBe(expected);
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


describe('TelegramProvider.post media groups', () => {
  const media = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `m${index}`,
      path: `https://cdn.example.com/${index}.jpg`,
    }));

  it('records every message id created by one album, including multiple groups', async () => {
    const firstGroup = Array.from({ length: 10 }, (_, index) => ({
      message_id: 101 + index,
    }));
    const secondGroup = [{ message_id: 111 }, { message_id: 112 }];
    const sendMediaGroup = vi
      .fn()
      .mockResolvedValueOnce(firstGroup)
      .mockResolvedValueOnce(secondGroup);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMediaGroup }));

    const result = await provider.post(
      'chan',
      '-1001',
      [{ id: 'p1', message: 'album', media: media(12) } as any],
      {} as any,
      { client_id: 'bot-token' } as any
    );

    expect(sendMediaGroup).toHaveBeenCalledTimes(2);
    expect(result[0].postId).toBe(
      [...firstGroup, ...secondGroup].map((message) => message.message_id).join(',')
    );
    expect(result[0].releaseURL).toBe('https://t.me/chan/101');
  });

  it('replies to the first message of a compound parent id and records every reply message', async () => {
    const sendMediaGroup = vi
      .fn()
      .mockResolvedValue([{ message_id: 201 }, { message_id: 202 }]);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMediaGroup }));

    const result = await provider.comment(
      'chan',
      '101,102',
      undefined,
      '-1001',
      [{ id: 'c1', message: 'reply', media: media(2) } as any],
      {} as any,
      { client_id: 'bot-token' } as any
    );

    expect(sendMediaGroup).toHaveBeenCalledWith(
      '-1001',
      expect.any(Array),
      { reply_to_message_id: 101 }
    );
    expect(result[0].postId).toBe('201,202');
    expect(result[0].releaseURL).toBe('https://t.me/chan/201');
  });

  it('deletes every message in a compound release id', async () => {
    const deleteMessage = vi.fn().mockResolvedValue(true);
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ deleteMessage }));

    const result = await provider.deletePost(
      'chat',
      '-100123',
      { id: 'post-1', releaseId: '101, 102,103' },
      {} as any,
      { client_id: 'bot-token', client_secret: '', instanceUrl: '' }
    );

    expect(deleteMessage.mock.calls.map((call) => call[1])).toEqual([101, 102, 103]);
    expect(result).toEqual({ status: 'deleted' });
  });

  it('reports already_deleted only when every message is already gone', async () => {
    const deleteMessage = vi
      .fn()
      .mockRejectedValue(
        new Error('ETELEGRAM: 400 Bad Request: message to delete not found')
      );
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ deleteMessage }));

    const result = await provider.deletePost(
      'chat',
      '-100123',
      { id: 'post-1', releaseId: '101,102' },
      {} as any,
      { client_id: 'bot-token', client_secret: '', instanceUrl: '' }
    );

    expect(deleteMessage).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: 'already_deleted' });
  });

  it('fails the deletion when any album message cannot be removed', async () => {
    const deleteMessage = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('ETELEGRAM: 400 Bad Request: not enough rights'));
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ deleteMessage }));

    await expect(
      provider.deletePost(
        'chat',
        '-100123',
        { id: 'post-1', releaseId: '101,102' },
        {} as any,
        { client_id: 'bot-token', client_secret: '', instanceUrl: '' }
      )
    ).rejects.toThrow('not enough rights');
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

  it('per-post fetchComments matches an album post against every message id in its compound release id', async () => {
    const getUpdates = vi.fn(async () => [
      {
        update_id: 24,
        message: {
          message_id: 505,
          text: 'reply to the first album message',
          date: 1700000500,
          chat: { id: -1001 },
          from: { id: 11, first_name: 'Ada' },
          reply_to_message: { message_id: 42 },
        },
      },
      {
        update_id: 25,
        message: {
          message_id: 506,
          text: 'reply to the second album message',
          date: 1700000501,
          chat: { id: -1001 },
          from: { id: 11, first_name: 'Ada' },
          reply_to_message: { message_id: 43 },
        },
      },
      {
        update_id: 26,
        message: {
          message_id: 507,
          text: 'reply to an unrelated message',
          date: 1700000502,
          chat: { id: -1001 },
          from: { id: 11, first_name: 'Ada' },
          reply_to_message: { message_id: 44 },
        },
      },
    ]);
    const provider = makeProvider(getUpdates);

    const result = await provider.fetchComments(
      'chat-id',
      '-1001',
      '42,43',
      undefined,
      {} as any,
      { client_id: 'bot-token' } as any,
    );

    expect(result.comments.map((comment) => comment.platformCommentId)).toEqual([
      '505',
      '506',
    ]);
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
  class TestRefreshTokenError extends Error {
    override name = 'RefreshTokenError';
    constructor(
      _identifier?: string,
      _json?: string,
      _body?: unknown,
      message = '',
    ) {
      super(message);
    }
  }

  class TestBadBodyError extends Error {
    override name = 'BadBodyError';
    constructor(
      _identifier: string,
      _json: string,
      _body: unknown,
      message = '',
      public status?: number,
    ) {
      super(message);
    }
  }

  const makeProvider = (sendMessage: ReturnType<typeof vi.fn>) => {
    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMessage }));
    return provider;
  };

  const reply = (provider: TelegramProvider) =>
    provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '501',
      'Thanks!',
      {} as any,
      { client_id: 'bot-token' } as any,
    );

  beforeEach(() => {
    setSocialFetchPorts({
      RefreshTokenError: TestRefreshTokenError,
      BadBodyError: TestBadBodyError,
    } as any);
  });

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
      {},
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
      {},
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
      {},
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
      {},
    );

    expect(sendMessage).toHaveBeenCalledWith('-1001234567890', 'Thanks!', {
      reply_to_message_id: 43,
      parse_mode: 'HTML',
    });
  });

  it('reads replyContext from the ninth argument, after postSettings', async () => {
    // SocialCommentsService and SocialProviderKernelAdapter pass the parsed
    // post settings as the eighth argument and replyContext as the ninth. If
    // the adapter declared replyContext eighth, postSettings would bind to it
    // and the discussion-group chat would be lost.
    const sendMessage = vi.fn(async () => ({ message_id: 902 }));
    const provider = makeProvider(sendMessage);

    await provider.replyToComment(
      'chat-id',
      '-1001234567890',
      '42',
      '501',
      'Thanks!',
      {} as any,
      { client_id: 'bot-token' } as any,
      {},
      {
        parentCommentRaw: JSON.stringify({
          message_id: 501,
          chat: { id: -1009999, type: 'supergroup' },
        }),
      },
    );

    expect(sendMessage).toHaveBeenCalledWith(-1009999, 'Thanks!', {
      reply_to_message_id: 501,
      parse_mode: 'HTML',
    });
  });

  it('maps a definite Telegram 4xx rejection to a BadBody error, not an empty id', async () => {
    const sdkError = Object.assign(
      new Error('ETELEGRAM: 400 Bad Request: chat not found'),
      { code: 'ETELEGRAM', response: { statusCode: 400 } },
    );
    const sendMessage = vi.fn(async () => {
      throw sdkError;
    });
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(400);
    expect(error.message).toContain('Telegram rejected the reply');
    expect(error.message).toContain('chat not found');
  });

  it('reads the Telegram status from the SDK error text when no response status is present', async () => {
    const sendMessage = vi.fn(async () => {
      throw new Error('ETELEGRAM: 403 Forbidden: not enough rights to send text messages');
    });
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(TestBadBodyError);
    expect(error.status).toBe(403);
  });

  it('maps Telegram 429 to a retriable typed rate-limit error', async () => {
    const sendMessage = vi.fn(async () => {
      throw Object.assign(
        new Error('ETELEGRAM: 429 Too Many Requests: retry after 5'),
        { response: { statusCode: 429 } },
      );
    });
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
    expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(429);
  });

  it('rethrows a typed RefreshToken error unchanged', async () => {
    const refreshError = new TestRefreshTokenError(
      'telegram',
      '{}',
      '{}',
      'refresh required',
    );
    const sendMessage = vi.fn(async () => {
      throw refreshError;
    });
    const provider = makeProvider(sendMessage);

    await expect(reply(provider)).rejects.toBe(refreshError);
  });

  it('rethrows a definite 4xx BadBody error unchanged', async () => {
    const rejection = new TestBadBodyError(
      'telegram',
      '{}',
      '{}',
      'Telegram rejected the reply',
      403,
    );
    const sendMessage = vi.fn(async () => {
      throw rejection;
    });
    const provider = makeProvider(sendMessage);

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('treats a 5xx Telegram rejection as ambiguous and preserves the status', async () => {
    const sendMessage = vi.fn(async () => {
      throw Object.assign(
        new Error('ETELEGRAM: 502 Bad Gateway'),
        { response: { statusCode: 502 } },
      );
    });
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.status).toBe(502);
    expect(error.message).toContain('Telegram did not confirm whether the reply was posted');
    expect(error.message).toContain('Check the comment on Telegram before trying again');
  });

  it('treats a lost response or timeout as ambiguous', async () => {
    const sendMessage = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
    expect(error.message).toContain('Check the comment on Telegram before trying again');
  });

  it('treats a success response without a message id as ambiguous', async () => {
    const sendMessage = vi.fn(async () => ({}));
    const provider = makeProvider(sendMessage);

    const error = await reply(provider).catch((err) => err);

    expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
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

describe('TelegramProvider.fetchComments', () => {
  it('treats a direct reply to the post as top-level (no parent)', async () => {
    const provider = new TelegramProvider();
    const bot = {
      getUpdates: vi.fn(async () => [
        {
          update_id: 10,
          message: {
            message_id: 101,
            text: 'direct reply',
            date: 1700000000,
            chat: { id: -1001234567890 },
            from: { id: 5, first_name: 'Ada', username: 'ada' },
            reply_to_message: { message_id: 42 },
          },
        },
        {
          update_id: 11,
          message: {
            message_id: 102,
            text: 'reply to the post again',
            date: 1700000001,
            chat: { id: -1001234567890 },
            from: { id: 6, first_name: 'Linus' },
            reply_to_message: { message_id: 42 },
          },
        },
      ]),
    };
    (provider as any).createBot = vi.fn(() => bot);

    const result = await provider.fetchComments(
      'chat-id',
      '-1001234567890',
      '42',
      undefined,
      {} as any,
      { client_id: 'bot-token' } as any,
    );

    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].parentPlatformCommentId).toBeUndefined();
    expect(result.comments[1].parentPlatformCommentId).toBeUndefined();
  });
});

describe('TelegramProvider.post — media groups', () => {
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

  const installPorts = () => {
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: vi.fn() as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: vi.fn(async () => {}),
      sharp: undefined as any,
      readOrFetch: vi.fn(async () => Buffer.from('')),
      safeFetch: vi.fn() as any,
    } as any);
  };

  it('does not republish the first media group when the second fails', async () => {
    installPorts();
    const sendMediaGroup = vi
      .fn()
      .mockResolvedValueOnce([{ message_id: 11 }])
      .mockRejectedValueOnce(new Error('Telegram timed out'));

    const provider = new TelegramProvider();
    (provider as any).createBot = vi.fn(() => ({ sendMediaGroup }));

    const error = await provider
      .post(
        'chan',
        '-1001',
        [
          {
            id: 'p1',
            message: 'hello',
            media: Array.from({ length: 11 }, (_, i) => ({
              id: `m${i}`,
              path: `https://cdn.example.com/${i}.jpg`,
            })),
          } as any,
        ],
        {} as any,
        { client_id: 'bot-token' } as any
      )
      .catch((err) => err);

    // Two groups: the first is sent once, the second is never retried.
    expect(sendMediaGroup).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });
});

describe('TelegramProvider comment likes capability', () => {
  it('advertises likes as unsupported and exposes no likeComment stub', () => {
    const provider = new TelegramProvider();

    expect(provider.commentsCapabilities).toEqual({
      read: true,
      reply: true,
      like: false,
      reconcileDeletions: false,
    });
    expect((provider as any).likeComment).toBeUndefined();
  });
});
