import { Injectable, Logger } from '@nestjs/common';
import { EmailLogRepository } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.repository';
import type { EmailLogCreateData } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.repository';
import { type EmailStatus, type EmailWebhookEvent } from '@postmill-ai/nestjs-libraries/emails/email-adapter.interface';

const STATUS_PRECEDENCE: Record<EmailStatus, number> = {
  queued: 10,
  sent: 20,
  failed: 25,
  delivered: 30,
  opened: 35,
  clicked: 36,
  bounced: 100,
  complained: 100,
};

const TERMINAL_NEGATIVES: Set<EmailStatus> = new Set(['bounced', 'complained']);

// Statuses that must not be overwritten by `incoming`: anything at or above its
// precedence (including both terminal negatives, which rank highest).
function blockedStatusesFor(incoming: EmailStatus): string[] {
  const incomingRank = STATUS_PRECEDENCE[incoming] ?? -1;
  return Object.keys(STATUS_PRECEDENCE).filter(
    (status) => STATUS_PRECEDENCE[status as EmailStatus] >= incomingRank,
  );
}

@Injectable()
export class EmailLogService {
  private readonly _logger = new Logger(EmailLogService.name);

  constructor(private _repository: EmailLogRepository) {}

  async createLog(data: EmailLogCreateData) {
    return this._repository.create(data);
  }

  claimCampaignLog(data: EmailLogCreateData & { campaignId: string }) {
    return this._repository.claimCampaignLog(data);
  }

  getTerminalNegativeAddresses() {
    return this._repository.getTerminalNegativeAddresses();
  }

  getCampaignStatus(campaignId: string) {
    return this._repository.getCampaignStatus(campaignId);
  }

  async markSent(id: string, providerMessageId: string, organizationId: string | null) {
    return this._repository.updateById(
      id,
      organizationId,
      {
        status: 'sent',
        providerMessageId,
      },
    );
  }

  async markFailed(id: string, error: string, organizationId: string | null) {
    const redacted = error.length > 500 ? error.slice(0, 500) + '...' : error;
    return this._repository.updateById(
      id,
      organizationId,
      { status: 'failed', error: redacted },
    );
  }

  async applyWebhookEvent(provider: string, event: EmailWebhookEvent) {
    if (!event.providerMessageId) return;

    // Recipient is part of the delivery identity: providers such as Mailgun
    // reuse one message id across a batch, so rows for different recipients
    // must not collapse onto each other.
    const toAddress = event.recipient || 'unknown';
    const existing = await this._repository.findByMessageId(
      provider,
      event.providerMessageId,
      toAddress,
    );

    if (existing) {
      await this._applyExistingWebhookEvent(existing, event);
      return;
    }

    const result = await this._repository.createWebhookLog({
      provider,
      toAddress,
      fromAddress: 'unknown',
      subject: '(webhook event)',
      providerMessageId: event.providerMessageId,
      status: event.status,
      deliveredAt: event.status === 'delivered' ? event.occurredAt : undefined,
    });

    // A concurrent webhook created the row first; apply this event to the
    // winner through the same precedence guard so no delivery history is lost.
    if (!result.created) {
      await this._applyExistingWebhookEvent(result.log, event);
    }
  }

  private async _applyExistingWebhookEvent(
    existing: { id: string; status: string; organizationId?: string | null },
    event: EmailWebhookEvent,
  ) {
    const existingRank = STATUS_PRECEDENCE[existing.status as EmailStatus] ?? -1;
    const incomingRank = STATUS_PRECEDENCE[event.status] ?? -1;

    if (TERMINAL_NEGATIVES.has(existing.status as EmailStatus)) return;

    if (incomingRank <= existingRank) return;

    await this._repository.applyStatus(
      existing.id,
      existing.organizationId ?? null,
      event.status,
      blockedStatusesFor(event.status),
      event.status === 'delivered' ? event.occurredAt : undefined,
    );
  }

  async prune(days: number) {
    // Fixed 24h days: local-calendar setDate() shifts by an hour across DST.
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const result = await this._repository.deleteOlderThan(cutoff);
    this._logger.log(`Pruned ${result.count} email log rows older than ${days} days`);
    return result;
  }
}
