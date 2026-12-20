import {
  CommsAdapterCapabilities,
  CommsCapability,
  CommsInboundMessage,
  CommsSendParams,
  CommsSendResult,
  ProviderModule,
  ProviderRuntimeContext,
  timingSafeStringEqual,
} from '@postmill-ai/provider-kernel';
import { metadata as providerMetadata } from './metadata';

const CAPABILITIES: CommsAdapterCapabilities = {
  webhookInbound: true,
  pollInbound: false,
  threads: false,
  webhookRegistration: true,
};

/**
 * Telegram comms adapter. All calls go through ctx.fetch (safeFetch) — never
 * node-telegram-bot-api, whose transport bypasses SSRF validation. Inbound is
 * a webhook registered via setWebhook with a per-config secret token that
 * Telegram echoes back in X-Telegram-Bot-Api-Secret-Token.
 */
export class TelegramCommsAdapter implements CommsCapability {
  readonly name = 'telegram';
  readonly capabilities = CAPABILITIES;

  constructor(private readonly _ctx: ProviderRuntimeContext) {}

  private async _api(method: string, body?: Record<string, unknown>): Promise<any> {
    const token = this._ctx.credentials.botToken || '';
    const response = await this._ctx.fetch(
      `https://api.telegram.org/bot${token}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      },
    );
    const json: any = await response.json();
    if (!json?.ok) {
      throw new Error(
        `Telegram ${method} failed: ${json?.description || response.status}`,
      );
    }
    return json.result;
  }

  async sendDirectMessage(params: CommsSendParams): Promise<CommsSendResult> {
    // Telegram user ids are positive; group, supergroup and channel ids are
    // negative. A link claimed in a group before inbound was limited to
    // private chats still carries the group id: never post there.
    if (!/^\d+$/.test(params.externalUserId)) {
      throw new Error('Telegram link is not a private chat; re-link from a DM');
    }
    const text = params.link ? `${params.text}\n${params.link}` : params.text;
    const result = await this._api('sendMessage', {
      chat_id: params.externalUserId,
      text,
    });
    return {
      messageId: String(result?.message_id ?? ''),
      externalChannelId: params.externalUserId,
    };
  }

  verifyWebhook(
    _rawBody: Buffer,
    headers: Record<string, string | undefined>,
  ): boolean {
    const secret = this._ctx.credentials.webhookSecret || '';
    const received = headers['x-telegram-bot-api-secret-token'] || '';
    if (!secret || !received) return false;
    return timingSafeStringEqual(secret, received);
  }

  parseInbound(
    rawBody: Buffer,
    _headers: Record<string, string | undefined>,
  ): CommsInboundMessage[] {
    let update: any;
    try {
      update = JSON.parse(rawBody.toString());
    } catch {
      return [{ kind: 'ignore' }];
    }
    const message = update?.message;
    if (
      !message ||
      message.from?.is_bot ||
      !message.from?.id ||
      !message.text ||
      !message.chat?.id
    ) {
      return [{ kind: 'ignore' }];
    }
    // A Telegram bot can be added to groups, supergroups and channels, where
    // `chat.id` identifies the group — not the sender. Linking or running the
    // agent against that id would let every member act as whoever claimed a
    // connect code in the group. Only a private chat is a user-to-bot DM; drop
    // everything else before it can reach link resolution or the agent.
    if (message.chat.type !== 'private') {
      return [{ kind: 'ignore' }];
    }
    // Identity is the sender, never the chat: a private chat id equals the
    // user id, and this stays true if the payload ever carries another chat.
    const userId = String(message.from.id);
    return [
      {
        kind: 'message',
        externalUserId: userId,
        externalChannelId: String(message.chat.id),
        text: message.text,
        messageId: `${userId}:${message.message_id}`,
        // Only a private chat reaches this point, so every parsed message is a DM.
        isDirectMessage: true,
      },
    ];
  }

  async registerWebhook(webhookUrl: string, secret: string): Promise<void> {
    await this._api('setWebhook', {
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ['message'],
    });
  }

  // Self-heal a legacy row whose bot is also a posting-channel bot: remove the
  // comms webhook so the channel's getUpdates can resume. Comms stops receiving
  // inbound until the org reconnects with a dedicated bot.
  async unregisterWebhook(): Promise<void> {
    await this._api('deleteWebhook');
  }

  async testConnection() {
    try {
      const me = await this._api('getMe');
      return {
        ok: true,
        extra: me?.username ? { botUsername: String(me.username) } : {},
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async fetchIdentity(externalUserId: string): Promise<{ displayName?: string }> {
    try {
      const chat = await this._api('getChat', { chat_id: externalUserId });
      const displayName =
        [chat?.first_name, chat?.last_name].filter(Boolean).join(' ') ||
        chat?.username ||
        chat?.title;
      return { displayName };
    } catch {
      return {};
    }
  }
}

export const telegramCommsModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'comms',
    providerId: 'telegram',
    version: 'v1',
    displayName: 'Telegram',
    status: 'active',
    authType: 'apiKey',
    credentialFields: [
      {
        key: 'botToken',
        label: 'Bot Token',
        type: 'password',
        required: true,
        placeholder: '123456789:AA…',
        help: 'Create a dedicated bot with @BotFather and paste its token — use a different bot from the one that posts to your channels.',
      },
    ],
    capabilities: CAPABILITIES,
    platformConnect: 'env',
    docsUrl: 'https://docs.postmill.ai/operations-guide/platform-comms-apps#telegram',
    portalUrl: 'https://t.me/BotFather',
    portalLabel: 'Telegram @BotFather',
    setupSteps: [
      'Message @BotFather in Telegram and create a dedicated bot for chat with /newbot — do not reuse the bot that posts to your channels.',
      'Copy the bot token BotFather gives you into the field below.',
      'Save — Postmill registers the webhook automatically.',
    ],
    setupNotes:
      'Use a dedicated chat bot. The channel posting bot stays on polling for channel connect and comment sync, and Telegram cannot serve both a webhook and polling on one bot. One Postmill organization per bot — pointing a second organization at the same bot re-routes its messages.',
  },
  create: (ctx) => new TelegramCommsAdapter(ctx),
};
