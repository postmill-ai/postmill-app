import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { WebhooksRepository } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.repository';
import { IntegrationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.repository';
import { WebhooksDto } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhooks.dto';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { redactErrorFields, redactSecrets } from '@postmill-ai/provider-kernel';
import {
  SUPPORTED_WEBHOOK_EVENTS,
  WebhookEventType,
} from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhooks.events';

export { WebhookEventType };

@Injectable()
export class WebhooksService {
  private readonly _logger = new Logger(WebhooksService.name);

  constructor(
    private _webhooksRepository: WebhooksRepository,
    // layering: sanctioned leaf-read of IntegrationRepository (ownership check needs
    // only the org's integration ids — getIntegrationIds is id-only, no token decrypt)
    private _integrationRepository: IntegrationRepository,
  ) {}

  getSupportedEventTypes(): string[] {
    return [...SUPPORTED_WEBHOOK_EVENTS];
  }

  getTotal(orgId: string) {
    return this._webhooksRepository.getTotal(orgId);
  }

  getWebhooks(orgId: string) {
    return this._webhooksRepository.getWebhooks(orgId);
  }

  // Single insertion point for both POST /webhooks and PUT /webhooks (the controller
  // method named updateWebhook routes here too) — reject foreign-org integrations
  // before any write reaches the repository. Empty integrations (unscoped) is valid.
  async createWebhook(orgId: string, body: WebhooksDto) {
    const owned = new Set(await this._integrationRepository.getIntegrationIds(orgId));
    if (body.integrations.some((i) => !owned.has(i.id))) {
      throw new BadRequestException('Unknown integration');
    }
    return this._webhooksRepository.createWebhook(orgId, body);
  }

  deleteWebhook(orgId: string, id: string) {
    return this._webhooksRepository.deleteWebhook(orgId, id);
  }

  async dispatchEvent(orgId: string, eventType: string, payload: Record<string, any>): Promise<void> {
    // A webhook with an empty events list predates event subscriptions and
    // receives every event; otherwise it must be subscribed to eventType.
    const webhooks = (await this._webhooksRepository.getWebhooks(orgId)).filter(
      (w) =>
        (w.events.length === 0 || w.events.includes(eventType)) &&
        (w.integrations.length === 0 || eventType === 'post.published')
    );

    if (!webhooks.length) return;

    // Redact only provider-error fields before serializing (e.g. a timeout
    // message containing an access token) so user-authored comment content and
    // author names are never rewritten by the secret redactor.
    const safePayload = redactErrorFields(payload);

    await Promise.allSettled(
      webhooks.map(async (webhook) => {
        try {
          await safeFetch(webhook.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: eventType, ...safePayload }),
          });
        } catch (err) {
          this._logger.warn(
            `Webhook dispatch failed for ${redactSecrets(webhook.url)}: ${redactSecrets(
              (err as Error)?.message || ''
            )}`
          );
        }
      })
    );
  }
}
