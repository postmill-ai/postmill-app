import {
  CommsAdapterCapabilities,
  CommsCapability,
  CommsInboundMessage,
  CommsSendParams,
  CommsSendResult,
  ProviderModule,
  ProviderRuntimeContext,
  hmacSha256Hex,
  timingSafeStringEqual,
} from '@postmill-ai/provider-kernel';
import { metadata as providerMetadata } from './metadata';

const SLACK_API = 'https://slack.com/api';
const SIGNATURE_MAX_SKEW_SECONDS = 300;

// Slack parses mrkdwn, so a literal `<!channel>`, `<!here>` or `<@U…>` in a
// post title or agent reply would ping the room. Escape the three characters
// Slack treats as control syntax; it renders the entities as the literal text.
const SLACK_TEXT_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
};

export const escapeSlackText = (text: string): string =>
  text.replace(/[&<>]/g, (char) => SLACK_TEXT_ESCAPES[char]);

const CAPABILITIES: CommsAdapterCapabilities = {
  webhookInbound: true,
  pollInbound: false,
  threads: true,
  webhookRegistration: false,
};

/**
 * Slack comms adapter — DMs via the bot token, inbound via the Events API
 * (signed with the app's signing secret). The Slack app needs the bot scopes
 * `chat:write`, `im:write`, `im:history`, `app_mentions:read` and the
 * `message.im` + `app_mention` event subscriptions in addition to the posting
 * scopes.
 */
export class SlackCommsAdapter implements CommsCapability {
  readonly name = 'slack';
  readonly capabilities = CAPABILITIES;

  constructor(private readonly _ctx: ProviderRuntimeContext) {}

  private get _botToken(): string {
    return this._ctx.credentials.botToken || '';
  }

  private async _api(method: string, body: Record<string, unknown>): Promise<any> {
    const response = await this._ctx.fetch(`${SLACK_API}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this._botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const json: any = await response.json();
    if (!json?.ok) {
      throw new Error(`Slack ${method} failed: ${json?.error || response.status}`);
    }
    return json;
  }

  async sendDirectMessage(params: CommsSendParams): Promise<CommsSendResult> {
    let channel = params.externalChannelId;
    // A plain send is personal delivery, so it must land in a DM. Rows
    // corrupted before KAN-1545 may still hold a shared channel id (C…/G…);
    // re-open the DM rather than posting the notification into that room. A
    // threaded reply (`replyToMessageId`) is explicitly allowed to target the
    // channel where the mention happened.
    const storedIsSharedChannel =
      channel && !params.replyToMessageId && !/^D/.test(channel);
    if (!channel || storedIsSharedChannel) {
      const opened = await this._api('conversations.open', {
        users: params.externalUserId,
      });
      channel = opened.channel?.id;
    }
    const text = escapeSlackText(
      params.link ? `${params.text}\n${params.link}` : params.text,
    );
    const posted = await this._api('chat.postMessage', {
      channel,
      text,
      ...(params.replyToMessageId
        ? { thread_ts: params.replyToMessageId }
        : {}),
    });
    return { messageId: posted.ts, externalChannelId: posted.channel || channel };
  }

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | undefined>,
  ): boolean {
    const signingSecret = this._ctx.credentials.signingSecret || '';
    const timestamp = headers['x-slack-request-timestamp'] || '';
    const signature = headers['x-slack-signature'] || '';
    if (!signingSecret || !timestamp || !signature) return false;
    const skew = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!Number.isFinite(skew) || skew > SIGNATURE_MAX_SKEW_SECONDS) return false;
    const expected = `v0=${hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody.toString()}`)}`;
    return timingSafeStringEqual(expected, signature);
  }

  parseInbound(
    rawBody: Buffer,
    _headers: Record<string, string | undefined>,
  ): CommsInboundMessage[] {
    let payload: any;
    try {
      payload = JSON.parse(rawBody.toString());
    } catch {
      return [{ kind: 'ignore' }];
    }
    if (payload?.type === 'url_verification') {
      return [{ kind: 'challenge', ackResponse: { challenge: payload.challenge } }];
    }
    if (payload?.type !== 'event_callback') {
      return [{ kind: 'ignore' }];
    }
    const event = payload.event;
    if (!event || (event.type !== 'message' && event.type !== 'app_mention')) {
      return [{ kind: 'ignore' }];
    }
    // Drop our own echoes and edits/joins — only fresh user-authored messages.
    if (event.bot_id || event.subtype || !event.user || !event.text) {
      return [{ kind: 'ignore' }];
    }
    // A DM event carries channel_type "im"; app_mention only exists in
    // shared channels. Older/newer event shapes may omit channel_type, so
    // fall back to Slack's D-prefixed DM channel ids.
    const isDirectMessage =
      event.type === 'message' &&
      (event.channel_type
        ? event.channel_type === 'im'
        : /^D/.test(String(event.channel ?? '')));
    const threadTs = event.thread_ts || event.ts;
    return [
      {
        kind: 'message',
        externalUserId: event.user,
        externalChannelId: event.channel,
        text: event.text,
        messageId: payload.event_id || event.ts,
        isDirectMessage,
        // Channel mentions reply in-thread so the bot does not spam the room.
        replyToMessageId:
          !isDirectMessage && threadTs ? String(threadTs) : undefined,
      },
    ];
  }

  async testConnection() {
    try {
      const json = await this._api('auth.test', {});
      return {
        ok: true,
        extra: {
          ...(json.team_id ? { teamId: String(json.team_id) } : {}),
          ...(json.user ? { botName: String(json.user) } : {}),
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async fetchIdentity(externalUserId: string): Promise<{ displayName?: string }> {
    try {
      const response = await this._ctx.fetch(
        `${SLACK_API}/users.info?user=${encodeURIComponent(externalUserId)}`,
        { headers: { Authorization: `Bearer ${this._botToken}` } },
      );
      const json: any = await response.json();
      return { displayName: json?.user?.real_name || json?.user?.name };
    } catch {
      return {};
    }
  }
}

export const slackCommsModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'comms',
    providerId: 'slack',
    version: 'v1',
    displayName: 'Slack',
    status: 'active',
    authType: 'apiKey',
    credentialFields: [
      {
        key: 'botToken',
        label: 'Bot Token',
        type: 'password',
        required: true,
        placeholder: 'xoxb-…',
        help: 'Slack API → your app → OAuth & Permissions → Bot User OAuth Token. Needs scopes chat:write, im:write, im:history.',
      },
      {
        key: 'signingSecret',
        label: 'Signing Secret',
        type: 'password',
        required: true,
        help: 'Slack API → your app → Basic Information → App Credentials → Signing Secret.',
      },
    ],
    capabilities: CAPABILITIES,
    platformConnect: 'oauth',
    docsUrl: 'https://docs.postmill.ai/operations-guide/platform-comms-apps#slack',
    portalUrl: 'https://api.slack.com/apps',
    portalLabel: 'Slack API: Your Apps',
    webhookInstructions:
      'In your Slack app → Event Subscriptions, enable events, paste the webhook URL as the Request URL, and subscribe to the message.im (DMs) and app_mention (channel mentions) bot events.',
    setupSteps: [
      'Open the Slack API portal and create an app from scratch (or pick an existing one).',
      'Under OAuth & Permissions → Bot Token Scopes, add: chat:write, im:write, im:history, app_mentions:read.',
      'Install the app to your workspace and copy the Bot User OAuth Token (xoxb-…) into the field below.',
      'Copy the Signing Secret from Basic Information → App Credentials into the field below.',
      'Under App Home → Show Tabs, enable the Messages tab and tick "Allow users to send Slash commands and messages from the messages tab" — otherwise Slack shows "Sending messages to this app has been turned off" and nobody can DM the bot.',
      'Under Settings → Socket Mode, make sure it is OFF — with Socket Mode on, Slack never calls the Request URL and every DM is silently dropped.',
      'Under Event Subscriptions, enable events, paste the webhook URL as the Request URL (it must show Verified), and subscribe to the message.im and app_mention bot events.',
    ],
    setupNotes:
      'Enable Event Subscriptions with the webhook URL below and subscribe to the message.im and app_mention bot events. One Postmill organization per Slack app.',
  },
  create: (ctx) => new SlackCommsAdapter(ctx),
};
