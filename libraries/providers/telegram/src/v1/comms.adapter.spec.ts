import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TelegramCommsAdapter, telegramCommsModule } from './comms.adapter';

const fetchMock = vi.fn();
const ctx = {
  credentials: { botToken: '123:AA', webhookSecret: 'hook-secret' },
  fetch: fetchMock,
} as any;

const jsonResponse = (body: any, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as any;

describe('TelegramCommsAdapter', () => {
  let adapter: TelegramCommsAdapter;

  beforeEach(() => {
    adapter = new TelegramCommsAdapter(ctx);
    vi.clearAllMocks();
  });

  it('declares its manifest', () => {
    expect(telegramCommsModule.manifest.domain).toBe('comms');
    expect(telegramCommsModule.manifest.providerId).toBe('telegram');
    expect(adapter.capabilities.webhookRegistration).toBe(true);
  });

  describe('verifyWebhook', () => {
    it('accepts the matching secret token header', () => {
      expect(
        adapter.verifyWebhook(Buffer.from('{}'), {
          'x-telegram-bot-api-secret-token': 'hook-secret',
        }),
      ).toBe(true);
    });

    it('rejects a wrong or missing secret token', () => {
      expect(
        adapter.verifyWebhook(Buffer.from('{}'), {
          'x-telegram-bot-api-secret-token': 'other',
        }),
      ).toBe(false);
      expect(adapter.verifyWebhook(Buffer.from('{}'), {})).toBe(false);
    });
  });

  it('refuses to send to a group chat id left by a group-claimed link', async () => {
    await expect(
      adapter.sendDirectMessage({ externalUserId: '-100777', text: 'hi' }),
    ).rejects.toThrow('not a private chat');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('parseInbound', () => {
    it('maps a private text message update', () => {
      const [msg] = adapter.parseInbound(
        Buffer.from(
          JSON.stringify({
            update_id: 5,
            message: {
              message_id: 42,
              from: { id: 777, is_bot: false },
              chat: { id: 777, type: 'private' },
              text: 'hello',
            },
          }),
        ),
        {},
      );
      expect(msg).toMatchObject({
        kind: 'message',
        externalUserId: '777',
        externalChannelId: '777',
        text: 'hello',
        messageId: '777:42',
        isDirectMessage: true,
      });
    });

    it.each(['group', 'supergroup', 'channel'])(
      'ignores %s chat messages so the group id never becomes a linked user',
      (type) => {
        const messages = adapter.parseInbound(
          Buffer.from(
            JSON.stringify({
              message: {
                message_id: 1,
                from: { id: 123, is_bot: false },
                chat: { id: -100777, type },
                text: 'hello',
              },
            }),
          ),
          {},
        );
        expect(messages).toEqual([{ kind: 'ignore' }]);
      },
    );

    it('refuses a connect code posted in a group chat', () => {
      const messages = adapter.parseInbound(
        Buffer.from(
          JSON.stringify({
            message: {
              message_id: 2,
              from: { id: 123, is_bot: false },
              chat: { id: -100777, type: 'supergroup' },
              text: 'link ABCD2345',
            },
          }),
        ),
        {},
      );
      expect(messages).toEqual([{ kind: 'ignore' }]);
    });

    it('ignores bot messages and non-text updates', () => {
      const bot = adapter.parseInbound(
        Buffer.from(
          JSON.stringify({
            message: {
              message_id: 1,
              from: { is_bot: true },
              chat: { id: 1, type: 'private' },
              text: 'x',
            },
          }),
        ),
        {},
      );
      expect(bot[0].kind).toBe('ignore');
      const sticker = adapter.parseInbound(
        Buffer.from(
          JSON.stringify({ message: { message_id: 2, chat: { id: 1, type: 'private' } } }),
        ),
        {},
      );
      expect(sticker[0].kind).toBe('ignore');
    });
  });

  it('sends a DM via sendMessage', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, result: { message_id: 7 } }),
    );
    const result = await adapter.sendDirectMessage({
      externalUserId: '777',
      text: 'hi',
      link: 'https://app.example/x',
    });
    expect(fetchMock.mock.calls[0][0]).toContain('/sendMessage');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      chat_id: '777',
      text: 'hi\nhttps://app.example/x',
    });
    expect(result).toEqual({ messageId: '7', externalChannelId: '777' });
  });

  it('registers the webhook with the secret token', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, result: true }));
    await adapter.registerWebhook('https://backend/webhooks/comms/telegram/tok', 's3cret');
    expect(fetchMock.mock.calls[0][0]).toContain('/setWebhook');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      url: 'https://backend/webhooks/comms/telegram/tok',
      secret_token: 's3cret',
    });
  });

  it('detaches the webhook so a legacy shared channel bot resumes polling', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, result: true }));
    await adapter.unregisterWebhook();
    expect(fetchMock.mock.calls[0][0]).toContain('/deleteWebhook');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
  });

  it('throws on a Telegram error payload', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, description: 'Unauthorized' }),
    );
    await expect(
      adapter.sendDirectMessage({ externalUserId: '1', text: 'x' }),
    ).rejects.toThrow('Unauthorized');
  });
});
