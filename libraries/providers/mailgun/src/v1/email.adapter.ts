import Mailgun from 'mailgun.js';
import formData from 'form-data';
import { metadata as providerMetadata } from './metadata';
import {
  EmailCapability,
  EmailAdapterCapabilities,
  EmailSendParams,
  EmailSendResult,
  EmailWebhookEvent,
  EmailStatus,
  ProviderModule,
  ProviderRuntimeContext,
  RedisPort,
  hmacSha256Hex,
  timingSafeStringEqual,
} from '@postmill-ai/provider-kernel';

// Mailgun retries a failed webhook for about 8 hours (5/10/15 min, then 1/2/4 h)
// and its docs warn against a strict timestamp check because retries may carry
// the original signature. A 12-hour window covers that retry schedule plus
// clock skew without accepting arbitrarily old captures. The replay claim TTL is
// longer than the window so an accepted token can never outlive its own claim.
const WEBHOOK_FRESHNESS_SECONDS = 12 * 60 * 60;
const WEBHOOK_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const WEBHOOK_TOKEN_KEY_PREFIX = 'email:mailgun:webhook-token:';

interface MailgunBodySignature {
  token: string;
  timestamp: string;
  signature: string;
}

function readBodySignature(rawBody: Buffer): MailgunBodySignature | null {
  let payload: {
    signature?: { token?: unknown; timestamp?: unknown; signature?: unknown };
  };
  try {
    payload = JSON.parse(rawBody.toString());
  } catch {
    return null;
  }

  const signature = payload?.signature;
  if (!signature || typeof signature !== 'object') return null;

  const { token, timestamp } = signature;
  const provided = signature.signature;
  if (typeof token !== 'string' || !token) return null;
  if (
    (typeof timestamp !== 'string' && typeof timestamp !== 'number') ||
    timestamp === ''
  ) {
    return null;
  }
  if (typeof provided !== 'string' || !provided) return null;

  const timestampString = String(timestamp);
  if (!/^\d+$/.test(timestampString)) return null;

  return { token, timestamp: timestampString, signature: provided };
}

export class MailgunAdapter implements EmailCapability {
  readonly name = 'mailgun';
  readonly capabilities: EmailAdapterCapabilities = {
    webhooks: true,
    openTracking: true,
    clickTracking: true,
  };
  readonly requiredEnvKeys = ['EMAIL_API_KEY', 'EMAIL_FROM_ADDRESS', 'EMAIL_FROM_NAME', 'EMAIL_MAILGUN_DOMAIN'];

  private _client: ReturnType<typeof Mailgun.prototype.client> | null = null;
  private readonly _redis?: RedisPort;

  constructor(ctx?: Pick<ProviderRuntimeContext, 'redis'>) {
    this._redis = ctx?.redis;
  }

  private getClient() {
    if (!this._client) {
      const mg = new Mailgun(formData);
      const region = process.env.EMAIL_REGION === 'eu' ? 'eu' : 'us';
      this._client = mg.client({
        username: 'api',
        key: process.env.EMAIL_API_KEY || '',
        url: region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net',
      });
    }
    return this._client;
  }

  isConfigured(): boolean {
    return !!process.env.EMAIL_API_KEY && !!process.env.EMAIL_MAILGUN_DOMAIN;
  }

  async send(params: EmailSendParams): Promise<EmailSendResult> {
    const client = this.getClient();
    const domain = process.env.EMAIL_MAILGUN_DOMAIN!;
    const msg: any = {
      from: `${params.fromName} <${params.fromAddress}>`,
      to: params.to,
      subject: params.subject,
      html: params.html,
    };
    if (params.replyTo) {
      msg['h:Reply-To'] = params.replyTo;
    }
    const body = await client.messages.create(domain, msg);
    return { providerMessageId: body.id || body.message };
  }

  async verifyWebhook(
    rawBody: Buffer,
    _headers: Record<string, string | undefined>,
  ): Promise<boolean> {
    // Mailgun delivers the token, timestamp and signature inside the JSON body
    // and signs them with the account's Webhook Signing Key -- never EMAIL_API_KEY.
    // The signed string is `timestamp + token` (no separator), HMAC-SHA256 hex.
    const signingKey = process.env.EMAIL_WEBHOOK_SECRET || '';
    if (!signingKey) return false;

    const signature = readBodySignature(rawBody);
    if (!signature) return false;

    const timestampSeconds = Number(signature.timestamp);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(timestampSeconds)) return false;
    if (Math.abs(nowSeconds - timestampSeconds) > WEBHOOK_FRESHNESS_SECONDS) {
      return false;
    }

    const expected = hmacSha256Hex(
      signingKey,
      `${signature.timestamp}${signature.token}`,
    );
    if (!timingSafeStringEqual(expected, signature.signature)) return false;

    // The HMAC only covers timestamp + token, not event-data, so a captured
    // signed body would otherwise be replayable with any event-data. Claim the
    // token once (SET NX, shared across replicas) only after the HMAC matches.
    if (!this._redis) return false;
    try {
      const result = await this._redis.set(
        `${WEBHOOK_TOKEN_KEY_PREFIX}${signature.token}`,
        '1',
        'EX',
        WEBHOOK_TOKEN_TTL_SECONDS,
        'NX',
      );
      return result === 'OK';
    } catch {
      // Fail closed when the shared replay store is unavailable.
      return false;
    }
  }

  async releaseWebhook(
    rawBody: Buffer,
    _headers: Record<string, string | undefined>,
  ): Promise<void> {
    const signature = readBodySignature(rawBody);
    if (!signature || !this._redis) return;
    try {
      await this._redis.del(`${WEBHOOK_TOKEN_KEY_PREFIX}${signature.token}`);
    } catch {
      // The original processing error must surface; a stale claim expires on
      // its TTL at worst.
    }
  }

  parseWebhook(rawBody: Buffer, _headers: Record<string, string | undefined>): EmailWebhookEvent[] {
    const payload = JSON.parse(rawBody.toString());
    const eventData = payload['event-data'] || {};
    const eventType = eventData.event || '';
    const statusMap: Record<string, EmailStatus> = {
      delivered: 'delivered',
      complained: 'complained',
      opened: 'opened',
      clicked: 'clicked',
    };

    if (eventType === 'failed') {
      if (eventData.severity === 'permanent') {
        return [{ providerMessageId: eventData.message?.headers?.['message-id'], recipient: eventData.recipient, status: 'bounced', occurredAt: new Date(eventData.timestamp * 1000) }];
      }
      return [];
    }

    const status = statusMap[eventType];
    if (!status) return [];

    return [{
      providerMessageId: eventData.message?.headers?.['message-id'],
      recipient: eventData.recipient,
      status,
      occurredAt: new Date(eventData.timestamp * 1000),
    }];
  }
}

const _meta: EmailCapability = new MailgunAdapter();

export const mailgunEmailModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'email',
    providerId: _meta.name,
    version: 'v1',
    displayName: _meta.name,
    status: 'active',
    credentialFields: [],
    capabilities: _meta.capabilities,
  },
  create: (ctx) => new MailgunAdapter(ctx),
};
