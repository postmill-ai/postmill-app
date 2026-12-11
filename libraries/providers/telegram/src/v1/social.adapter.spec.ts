import { describe, it, expect, vi } from 'vitest';
import { TelegramProvider } from './social.adapter';
import { setCredentials } from '@postmill-ai/provider-kernel';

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

describe('TelegramProvider posting-bot resilience', () => {
  const webhookConflict = () =>
    new Error(
      "ETELEGRAM: 409 Conflict: can't use getUpdates method while webhook is active"
    );

  it('channel connect detaches a stale comms webhook from the posting bot and still receives the update', async () => {
    const savedPosting = process.env.TELEGRAM_TOKEN;
    const savedComms = process.env.TELEGRAM_COMMS_TOKEN;
    process.env.TELEGRAM_TOKEN = 'posting-bot';
    process.env.TELEGRAM_COMMS_TOKEN = 'comms-bot';
    setCredentials('org-posting', 'telegram', { clientId: 'posting-bot' });
    try {
      const getUpdates = vi
        .fn()
        .mockRejectedValueOnce(webhookConflict())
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
      const provider = new TelegramProvider();
      (provider as any).createBot = vi.fn(() => ({
        getUpdates,
        deleteWebHook,
        getMe: vi.fn(async () => ({ id: 42 })),
        getChatMember: vi.fn(async () => ({
          status: 'administrator',
          can_delete_messages: true,
        })),
        deleteMessage: vi.fn(async () => true),
        sendMessage: vi.fn(async () => ({ message_id: 8 })),
      }));

      const result = await provider.getBotId(
        { word: 'ab12' },
        { organizationId: 'org-posting' } as any
      );

      expect(deleteWebHook).toHaveBeenCalledTimes(1);
      expect(getUpdates).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ chatId: -1001234567890 });
    } finally {
      if (savedPosting === undefined) delete process.env.TELEGRAM_TOKEN;
      else process.env.TELEGRAM_TOKEN = savedPosting;
      if (savedComms === undefined) delete process.env.TELEGRAM_COMMS_TOKEN;
      else process.env.TELEGRAM_COMMS_TOKEN = savedComms;
    }
  });

  it('comment sync detaches a stale comms webhook from the posting bot and still receives replies', async () => {
    const savedPosting = process.env.TELEGRAM_TOKEN;
    const savedComms = process.env.TELEGRAM_COMMS_TOKEN;
    process.env.TELEGRAM_TOKEN = 'posting-bot';
    process.env.TELEGRAM_COMMS_TOKEN = 'comms-bot';
    try {
      const getUpdates = vi
        .fn()
        .mockRejectedValueOnce(webhookConflict())
        .mockResolvedValueOnce([
          {
            update_id: 11,
            message: {
              message_id: 101,
              text: 'reply on the post',
              date: 1700000000,
              from: { id: 5, first_name: 'Ada', username: 'ada' },
              reply_to_message: { message_id: 42 },
            },
          },
        ]);
      const deleteWebHook = vi.fn(async () => true);
      const provider = new TelegramProvider();
      (provider as any).createBot = vi.fn(() => ({
        getUpdates,
        deleteWebHook,
      }));

      const result = await provider.fetchComments(
        'chat',
        'chat',
        '42',
        undefined,
        {} as any,
        { client_id: 'posting-bot' } as any
      );

      expect(deleteWebHook).toHaveBeenCalledTimes(1);
      expect(getUpdates).toHaveBeenCalledTimes(2);
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0]).toMatchObject({
        platformCommentId: '101',
        content: 'reply on the post',
      });
    } finally {
      if (savedPosting === undefined) delete process.env.TELEGRAM_TOKEN;
      else process.env.TELEGRAM_TOKEN = savedPosting;
      if (savedComms === undefined) delete process.env.TELEGRAM_COMMS_TOKEN;
      else process.env.TELEGRAM_COMMS_TOKEN = savedComms;
    }
  });
});
