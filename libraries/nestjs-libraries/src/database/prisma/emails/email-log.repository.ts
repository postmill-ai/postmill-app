import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';

export interface EmailLogCreateData {
  provider: string;
  toAddress: string;
  fromAddress: string;
  subject: string;
  replyTo?: string;
  providerMessageId?: string;
  status?: string;
  deliveredAt?: Date;
  organizationId?: string;
  campaignId?: string;
}

@Injectable()
export class EmailLogRepository {
  constructor(private _db: PrismaRepository<'emailLog'>) {}

  create(data: EmailLogCreateData) {
    return this._db.model.emailLog.create({ data });
  }

  async claimCampaignLog(data: EmailLogCreateData & { campaignId: string }) {
    try {
      return { log: await this.create(data), claimed: true as const };
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      const log = await this._db.model.emailLog.findUnique({
        where: {
          campaignId_toAddress: {
            campaignId: data.campaignId,
            toAddress: data.toAddress,
          },
        },
      });
      if (!log) throw error;
      if (log.status !== 'failed') return { log, claimed: false as const };

      const reclaimed = await this._db.model.emailLog.updateMany({
        where: { id: log.id, status: 'failed' },
        data: { status: 'queued', error: null },
      });
      if (reclaimed.count !== 1) return { log, claimed: false as const };
      return {
        log: { ...log, status: 'queued', error: null },
        claimed: true as const,
      };
    }
  }

  findByMessageId(provider: string, providerMessageId: string, toAddress: string) {
    return this._db.model.emailLog.findFirst({
      where: { provider, providerMessageId, toAddress },
    });
  }

  /**
   * Creates the placeholder row for a webhook event, or returns the row that
   * won a concurrent insert race on the delivery identity. A P2002 on
   * (provider, providerMessageId, toAddress) means another webhook inserted
   * first; reread that row so both events converge on it.
   */
  async createWebhookLog(data: EmailLogCreateData & { providerMessageId: string }) {
    try {
      return { log: await this.create(data), created: true as const };
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      const log = await this.findByMessageId(
        data.provider,
        data.providerMessageId,
        data.toAddress,
      );
      if (!log) throw error;
      return { log, created: false as const };
    }
  }

  async getTerminalNegativeAddresses() {
    const rows = await this._db.model.emailLog.findMany({
      where: { status: { in: ['bounced', 'complained'] } },
      select: { toAddress: true },
      distinct: ['toAddress'],
    });
    return rows.map((row) => row.toAddress);
  }

  getCampaignStatus(campaignId: string) {
    return this._db.model.emailLog.groupBy({
      by: ['status'],
      where: { campaignId },
      _count: { _all: true },
    });
  }

  updateById(
    id: string,
    organizationId: string | null,
    data: {
      status?: string;
      providerMessageId?: string;
      error?: string;
      deliveredAt?: Date;
    },
  ) {
    return this._db.model.emailLog.update({
      where: { id, organizationId },
      data,
    });
  }

  /**
   * Applies a status only while the persisted status is outside
   * `blockedStatuses`. The guard lives in the UPDATE's WHERE clause, so two
   * webhook requests that both read the same stale row cannot let the loser
   * overwrite the winner. Returns `count: 0` for a row that already advanced
   * (or a terminal negative), meaning the event is a no-op.
   */
  applyStatus(
    id: string,
    organizationId: string | null,
    status: string,
    blockedStatuses: string[],
    deliveredAt?: Date,
  ) {
    return this._db.model.emailLog.updateMany({
      where: { id, organizationId, status: { notIn: blockedStatuses } },
      data: { status, ...(deliveredAt ? { deliveredAt } : {}) },
    });
  }

  deleteOlderThan(date: Date) {
    return this._db.model.emailLog.deleteMany({
      where: { sentAt: { lt: date } },
    });
  }
}
