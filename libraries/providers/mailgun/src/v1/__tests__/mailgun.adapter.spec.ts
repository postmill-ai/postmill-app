import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';

vi.mock('mailgun.js', () => ({
  default: vi.fn(),
}));

vi.mock('form-data', () => ({
  default: vi.fn(),
}));

import Mailgun from 'mailgun.js';
import { MailgunAdapter } from '../email.adapter';

interface MockMessages {
  create: ReturnType<typeof vi.fn>;
}

interface MockClient {
  messages: MockMessages;
}

class FakeRedis {
  readonly store = new Map<string, string>();

  async set(key: string, value: string, ...args: Array<string | number>) {
    if (args.includes('NX') && this.store.has(key)) return null;
    this.store.set(key, value);
    return 'OK';
  }

  async del(key: string) {
    return this.store.delete(key) ? 1 : 0;
  }
}

describe('MailgunAdapter', () => {
  let adapter: MailgunAdapter;
  let redis: FakeRedis;
  let mockMessagesCreate: ReturnType<typeof vi.fn>;
  let mockClient: MockClient;

  beforeEach(() => {
    process.env.EMAIL_API_KEY = 'key-test123';
    process.env.EMAIL_FROM_ADDRESS = 'noreply@example.com';
    process.env.EMAIL_FROM_NAME = 'Test Sender';
    process.env.EMAIL_MAILGUN_DOMAIN = 'mg.example.com';
    process.env.EMAIL_WEBHOOK_SECRET = 'whsec-test-signing-key';

    vi.clearAllMocks();

    mockMessagesCreate = vi.fn().mockResolvedValue({ id: '<msg_001@mg.example.com>' });

    mockClient = {
      messages: { create: mockMessagesCreate },
    };

    vi.mocked(Mailgun).mockImplementation(function () {
      return {
        client: vi.fn().mockReturnValue(mockClient),
      } as any;
    });

    redis = new FakeRedis();
    adapter = new MailgunAdapter({ redis: redis as any });
  });

  afterEach(() => {
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM_ADDRESS;
    delete process.env.EMAIL_FROM_NAME;
    delete process.env.EMAIL_MAILGUN_DOMAIN;
    delete process.env.EMAIL_WEBHOOK_SECRET;
    delete process.env.EMAIL_REGION;
  });

  describe('metadata', () => {
    it('has name "mailgun"', () => {
      expect(adapter.name).toBe('mailgun');
    });

    it('has webhooks, openTracking, and clickTracking enabled', () => {
      expect(adapter.capabilities).toEqual({
        webhooks: true,
        openTracking: true,
        clickTracking: true,
      });
    });

    it('has required env keys including MAILGUN_DOMAIN', () => {
      expect(adapter.requiredEnvKeys).toEqual([
        'EMAIL_API_KEY',
        'EMAIL_FROM_ADDRESS',
        'EMAIL_FROM_NAME',
        'EMAIL_MAILGUN_DOMAIN',
      ]);
    });
  });

  describe('isConfigured', () => {
    it('returns true when EMAIL_API_KEY and EMAIL_MAILGUN_DOMAIN are set', () => {
      expect(adapter.isConfigured()).toBe(true);
    });

    it('returns false when EMAIL_API_KEY is missing', () => {
      delete process.env.EMAIL_API_KEY;
      expect(adapter.isConfigured()).toBe(false);
    });

    it('returns false when EMAIL_MAILGUN_DOMAIN is missing', () => {
      delete process.env.EMAIL_MAILGUN_DOMAIN;
      expect(adapter.isConfigured()).toBe(false);
    });
  });

  describe('send', () => {
    const sendParams = {
      to: 'user@example.com',
      subject: 'Welcome',
      html: '<h1>Welcome</h1>',
      fromName: 'Test Sender',
      fromAddress: 'noreply@example.com',
    };

    it('calls mg.messages.create with correct params including domain', async () => {
      const result = await adapter.send(sendParams);

      expect(mockMessagesCreate).toHaveBeenCalledWith('mg.example.com', {
        from: 'Test Sender <noreply@example.com>',
        to: 'user@example.com',
        subject: 'Welcome',
        html: '<h1>Welcome</h1>',
      });
      expect(result).toEqual({ providerMessageId: '<msg_001@mg.example.com>' });
    });

    it('includes h:Reply-To header when replyTo is provided', async () => {
      await adapter.send({ ...sendParams, replyTo: 'reply@example.com' });

      expect(mockMessagesCreate).toHaveBeenCalledWith(
        'mg.example.com',
        expect.objectContaining({
          'h:Reply-To': 'reply@example.com',
        }),
      );
    });

    it('returns providerMessageId from response.id', async () => {
      const result = await adapter.send(sendParams);
      expect(result.providerMessageId).toBe('<msg_001@mg.example.com>');
    });

    it('leaves providerMessageId undefined when response.id is missing', async () => {
      mockMessagesCreate.mockResolvedValueOnce({ message: 'Queued. Thank you.' });

      const result = await adapter.send(sendParams);
      expect(result.providerMessageId).toBeUndefined();
    });
  });

  describe('verifyWebhook', () => {
    const token = 'a8ce0edb2dd8301dee6c339523000000';
    const eventData = {
      event: 'delivered',
      timestamp: 1529006854,
      recipient: 'user@example.com',
      message: { headers: { 'message-id': '<msg_001@mg.example.com>' } },
    };

    function currentTimestamp(): string {
      return String(Math.floor(Date.now() / 1000));
    }

    function signedBody(options: {
      signingKey?: string;
      timestamp?: string | number;
      token?: string;
      signature?: string;
      signatureObject?: unknown;
      eventData?: unknown;
    } = {}): Buffer {
      const signingKey = options.signingKey ?? process.env.EMAIL_WEBHOOK_SECRET!;
      const signedTimestamp = options.timestamp ?? currentTimestamp();
      const signedToken = options.token ?? token;
      const signatureObject = options.signatureObject ?? {
        timestamp: signedTimestamp,
        token: signedToken,
        signature:
          options.signature ??
          crypto
            .createHmac('sha256', signingKey)
            .update(`${signedTimestamp}${signedToken}`)
            .digest('hex'),
      };

      return Buffer.from(
        JSON.stringify({
          signature: signatureObject,
          'event-data': options.eventData ?? eventData,
        }),
      );
    }

    it('accepts a documented body signature signed with the Webhook Signing Key', async () => {
      // EMAIL_API_KEY is intentionally different from EMAIL_WEBHOOK_SECRET:
      // Mailgun signs with the account's webhook signing key, not the API key.
      expect(process.env.EMAIL_API_KEY).not.toBe(process.env.EMAIL_WEBHOOK_SECRET);

      const result = await adapter.verifyWebhook(signedBody(), {});
      expect(result).toBe(true);
    });

    it('accepts a numeric timestamp from the signature object', async () => {
      const result = await adapter.verifyWebhook(
        signedBody({ timestamp: Number(currentTimestamp()) }),
        {},
      );
      expect(result).toBe(true);
    });

    it('ignores legacy signature headers and verifies the body signature', async () => {
      const apiKey = process.env.EMAIL_API_KEY!;
      const headers = {
        'x-mailgun-signature-timestamp': currentTimestamp(),
        'x-mailgun-signature-token': token,
        'x-mailgun-signature-signature': crypto
          .createHmac('sha256', apiKey)
          .update(currentTimestamp() + token)
          .digest('hex'),
      };

      const result = await adapter.verifyWebhook(signedBody(), headers);
      expect(result).toBe(true);
    });

    it('rejects a stale timestamp outside the freshness window', async () => {
      const staleTimestamp = String(Math.floor(Date.now() / 1000) - 13 * 60 * 60);

      const result = await adapter.verifyWebhook(
        signedBody({ timestamp: staleTimestamp }),
        {},
      );
      expect(result).toBe(false);
    });

    it('rejects a body signature signed with the API key', async () => {
      const result = await adapter.verifyWebhook(
        signedBody({ signingKey: process.env.EMAIL_API_KEY! }),
        {},
      );
      expect(result).toBe(false);
    });

    it('rejects a wrong signature', async () => {
      const result = await adapter.verifyWebhook(
        signedBody({ signature: 'deadbeef' }),
        {},
      );
      expect(result).toBe(false);
    });

    it('fails closed when EMAIL_WEBHOOK_SECRET is not set', async () => {
      delete process.env.EMAIL_WEBHOOK_SECRET;

      const result = await adapter.verifyWebhook(
        signedBody({ signingKey: 'some-other-key' }),
        {},
      );
      expect(result).toBe(false);
    });

    it('fails closed when the shared replay store is unavailable', async () => {
      const withoutRedis = new MailgunAdapter();
      const result = await withoutRedis.verifyWebhook(signedBody(), {});
      expect(result).toBe(false);
    });

    it('rejects malformed JSON', async () => {
      const result = await adapter.verifyWebhook(Buffer.from('not-json'), {});
      expect(result).toBe(false);
    });

    it('rejects a body without a signature object', async () => {
      const rawBody = Buffer.from(
        JSON.stringify({ 'event-data': eventData }),
      );

      const result = await adapter.verifyWebhook(rawBody, {});
      expect(result).toBe(false);
    });

    it.each<[string, Record<string, unknown>]>([
      ['token', { timestamp: currentTimestamp(), token: undefined }],
      ['timestamp', { timestamp: undefined, token }],
      ['signature', { timestamp: currentTimestamp(), token, signature: undefined }],
    ])('rejects a signature object without %s', async (_field, signatureObject) => {
      const result = await adapter.verifyWebhook(
        signedBody({ signatureObject }),
        {},
      );
      expect(result).toBe(false);
    });

    it('rejects a replayed token even when event-data differs', async () => {
      const rawBody = signedBody();

      await expect(adapter.verifyWebhook(rawBody, {})).resolves.toBe(true);
      await expect(
        adapter.verifyWebhook(
          signedBody({ eventData: { ...eventData, event: 'complained' } }),
          {},
        ),
      ).resolves.toBe(false);
    });

    it('accepts the same token again after releaseWebhook', async () => {
      const rawBody = signedBody();

      await expect(adapter.verifyWebhook(rawBody, {})).resolves.toBe(true);
      await expect(adapter.verifyWebhook(rawBody, {})).resolves.toBe(false);

      await adapter.releaseWebhook(rawBody, {});

      await expect(adapter.verifyWebhook(rawBody, {})).resolves.toBe(true);
    });

    it('does not claim a token when the signature is invalid', async () => {
      const result = await adapter.verifyWebhook(
        signedBody({ signature: 'deadbeef' }),
        {},
      );

      expect(result).toBe(false);
      expect(redis.store.size).toBe(0);
    });
  });

  describe('parseWebhook', () => {
    const baseEventData = {
      event: 'delivered',
      timestamp: 1529006854,
      recipient: 'user@example.com',
      message: {
        headers: {
          'message-id': '<msg_001@mg.example.com>',
        },
      },
    };

    it('maps delivered event', () => {
      const rawBody = Buffer.from(
        JSON.stringify({ 'event-data': baseEventData }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([
        {
          providerMessageId: '<msg_001@mg.example.com>',
          recipient: 'user@example.com',
          status: 'delivered',
          occurredAt: new Date(1529006854 * 1000),
        },
      ]);
    });

    it('maps complained event', () => {
      const rawBody = Buffer.from(
        JSON.stringify({ 'event-data': { ...baseEventData, event: 'complained' } }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([
        expect.objectContaining({ status: 'complained' }),
      ]);
    });

    it('maps opened event', () => {
      const rawBody = Buffer.from(
        JSON.stringify({ 'event-data': { ...baseEventData, event: 'opened' } }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([
        expect.objectContaining({ status: 'opened' }),
      ]);
    });

    it('maps clicked event', () => {
      const rawBody = Buffer.from(
        JSON.stringify({ 'event-data': { ...baseEventData, event: 'clicked' } }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([
        expect.objectContaining({ status: 'clicked' }),
      ]);
    });

    it('maps failed with severity=permanent to bounced', () => {
      const rawBody = Buffer.from(
        JSON.stringify({
          'event-data': {
            ...baseEventData,
            event: 'failed',
            severity: 'permanent',
          },
        }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([
        {
          providerMessageId: '<msg_001@mg.example.com>',
          recipient: 'user@example.com',
          status: 'bounced',
          occurredAt: new Date(1529006854 * 1000),
        },
      ]);
    });

    it('ignores failed with severity=temporary (returns [])', () => {
      const rawBody = Buffer.from(
        JSON.stringify({
          'event-data': {
            ...baseEventData,
            event: 'failed',
            severity: 'temporary',
          },
        }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([]);
    });

    it('ignores failed without severity field (returns [])', () => {
      const rawBody = Buffer.from(
        JSON.stringify({
          'event-data': {
            ...baseEventData,
            event: 'failed',
          },
        }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([]);
    });

    it('returns [] for unknown event type', () => {
      const rawBody = Buffer.from(
        JSON.stringify({
          'event-data': { ...baseEventData, event: 'clicked_open_mixpanel' },
        }),
      );

      const result = adapter.parseWebhook(rawBody, {});
      expect(result).toEqual([]);
    });
  });
});
