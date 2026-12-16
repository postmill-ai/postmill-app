import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { ThrottlerBehindProxyGuard } from '@postmill-ai/nestjs-libraries/throttler/throttler.provider';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service', () => ({
  EmailLogService: class MockEmailLogService {
    applyWebhookEvent = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/emails/email-adapter.registry', () => ({
  EmailAdapterRegistry: class MockEmailAdapterRegistry {
    getActiveAdapter = vi.fn();
  },
}));

import { EmailWebhooksController } from './email-webhooks.controller';
import { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import { EmailAdapterRegistry } from '@postmill-ai/nestjs-libraries/emails/email-adapter.registry';

const THROTTLER_SKIP_DEFAULT = 'THROTTLER:SKIPdefault';

// Providers post one event per request from shared egress IPs, so a per-IP cap
// turns normal delivery volume into 429s and a retry backlog. The webhook is
// gated by signature verification instead, so it must not be throttled per IP.
describe('EmailWebhooksController throttle exemption', () => {
  let guard: ThrottlerBehindProxyGuard;
  let controller: EmailWebhooksController;
  let emailLog: EmailLogService;
  let registry: EmailAdapterRegistry;
  let adapter: any;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Reproduce the production global module's in-memory storage while pinning
    // the old 10/min per-IP limit: without the exemption the 11th request 429s.
    guard = new ThrottlerBehindProxyGuard(
      { throttlers: [{ ttl: 60000, limit: 10 }] } as any,
      new ThrottlerStorageService(),
      new Reflector(),
    );
    await guard.onModuleInit();

    emailLog = new (EmailLogService as any)();
    registry = new (EmailAdapterRegistry as any)();
    controller = new EmailWebhooksController(emailLog, registry);

    adapter = {
      name: 'mailgun',
      capabilities: { webhooks: true, openTracking: false, clickTracking: false },
      verifyWebhook: vi.fn().mockResolvedValue(true),
      parseWebhook: vi.fn().mockReturnValue([
        {
          providerMessageId: 'msg-1',
          status: 'delivered',
          occurredAt: new Date(),
        },
      ]),
    };
    (registry.getActiveAdapter as any).mockReturnValue(adapter);
  });

  it('marks the signed webhook handler as throttle-exempt', () => {
    expect(
      Reflect.getMetadata(
        THROTTLER_SKIP_DEFAULT,
        EmailWebhooksController.prototype.handle,
      ),
    ).toBe(true);
  });

  it('accepts 50 signed webhook POSTs from one IP in a minute', async () => {
    const req = {
      ip: '203.0.113.7',
      url: '/webhooks/email',
      headers: {},
      rawBody: Buffer.from('{"event-data":{"event":"delivered"}}'),
    } as any;
    const res = { header: vi.fn() } as any;
    const context = {
      getHandler: () => EmailWebhooksController.prototype.handle,
      getClass: () => EmailWebhooksController,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;

    for (let i = 0; i < 50; i++) {
      await expect(guard.canActivate(context)).resolves.toBe(true);
      await expect(controller.handle(req)).resolves.toEqual({ ok: true });
    }

    expect(adapter.verifyWebhook).toHaveBeenCalledTimes(50);
    expect(emailLog.applyWebhookEvent).toHaveBeenCalledTimes(50);
  });
});
