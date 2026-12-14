import {
  Controller,
  HttpException,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import { EmailAdapterRegistry } from '@postmill-ai/nestjs-libraries/emails/email-adapter.registry';

@ApiTags('Email')
@Controller('/webhooks/email')
export class EmailWebhooksController {
  constructor(
    private _emailLog: EmailLogService,
    private _registry: EmailAdapterRegistry,
  ) {}

  @Post('/')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async handle(@Req() req: RawBodyRequest<Request>) {
    const adapter = this._registry.getActiveAdapter();
    if (!adapter.capabilities.webhooks || !adapter.verifyWebhook || !adapter.parseWebhook) {
      return { ok: true };
    }

    const headers = req.headers as unknown as Record<string, string | undefined>;

    if (!(await adapter.verifyWebhook(req.rawBody!, headers))) {
      throw new HttpException('invalid signature', 401);
    }

    const events = adapter.parseWebhook(req.rawBody!, headers);
    try {
      for (const e of events) {
        await this._emailLog.applyWebhookEvent(adapter.name, e);
      }
    } catch (error) {
      // Release a replay claim so the provider's retry of a failed delivery is
      // not rejected. applyWebhookEvent is idempotent, so re-applying already
      // processed events before the failure is safe.
      try {
        await adapter.releaseWebhook?.(req.rawBody!, headers);
      } catch {
        // Preserve the original processing error.
      }
      throw error;
    }

    return { ok: true };
  }
}
