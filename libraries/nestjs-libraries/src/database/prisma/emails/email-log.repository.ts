import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import type { EmailStatus } from '@postmill-ai/nestjs-libraries/emails/email-adapter.interface';
import { Prisma } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import { STATUS_PRECEDENCE, TERMINAL_NEGATIVES } from './email-log.status';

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
  constructor(
    private _db: PrismaRepository<'emailLog'>,
    private _transaction: PrismaTransaction,
  ) {}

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

  async updateById(
    id: string,
    organizationId: string | null,
    data: {
      status?: string;
      providerMessageId?: string | null;
      error?: string;
      deliveredAt?: Date;
    },
  ) {
    try {
      return await this._db.model.emailLog.update({
        where: { id, organizationId },
        data,
      });
    } catch (error) {
      if (
        data.providerMessageId &&
        (error as { code?: string })?.code === 'P2002'
      ) {
        return this._reconcileDeliveryIdentity(id, organizationId, data.providerMessageId, error);
      }
      throw error;
    }
  }

  /**
   * A webhook can create the placeholder row for a provider message before the
   * send path records the same providerMessageId on its queued row. The unique
   * delivery identity then rejects markSent with P2002. Lock both rows, merge
   * the send row's metadata and status onto the webhook survivor, remove the
   * duplicate send row, and keep the webhook's higher-precedence/terminal
   * delivery status.
   */
  private async _reconcileDeliveryIdentity(
    id: string,
    organizationId: string | null,
    providerMessageId: string,
    conflictError: unknown,
  ) {
    return this._transaction.model.$transaction(async (tx: any) => {
      const initialSend = await tx.emailLog.findFirst({
        where: { id, organizationId },
        select: { id: true, provider: true, toAddress: true },
      });
      if (!initialSend) throw conflictError;

      const initialSurvivor = await tx.emailLog.findUnique({
        where: {
          provider_providerMessageId_toAddress: {
            provider: initialSend.provider,
            providerMessageId,
            toAddress: initialSend.toAddress,
          },
        },
        select: { id: true },
      });
      const lockIds = [
        initialSend.id,
        ...(initialSurvivor && initialSurvivor.id !== initialSend.id
          ? [initialSurvivor.id]
          : []),
      ].sort();
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "EmailLog" WHERE "id" IN (${Prisma.join(lockIds)}) ORDER BY "id" FOR UPDATE`,
      );

      const sendRow = await tx.emailLog.findFirst({ where: { id, organizationId } });
      if (!sendRow) {
        const existing = await tx.emailLog.findUnique({
          where: {
            provider_providerMessageId_toAddress: {
              provider: initialSend.provider,
              providerMessageId,
              toAddress: initialSend.toAddress,
            },
          },
        });
        if (existing) return existing;
        throw conflictError;
      }

      const survivor = await tx.emailLog.findUnique({
        where: {
          provider_providerMessageId_toAddress: {
            provider: sendRow.provider,
            providerMessageId,
            toAddress: sendRow.toAddress,
          },
        },
      });
      if (!survivor) {
        return tx.emailLog.update({
          where: { id, organizationId },
          data: { status: 'sent', providerMessageId },
        });
      }
      if (survivor.id === sendRow.id) {
        return survivor;
      }

      const survivorStatus = survivor.status as EmailStatus;
      const preserveSurvivorStatus =
        TERMINAL_NEGATIVES.has(survivorStatus) ||
        (STATUS_PRECEDENCE[survivorStatus] ?? -1) >= STATUS_PRECEDENCE.sent;

      await tx.emailLog.delete({ where: { id: sendRow.id } });
      return tx.emailLog.update({
        where: { id: survivor.id },
        data: {
          status: preserveSurvivorStatus ? survivor.status : 'sent',
          campaignId: sendRow.campaignId ?? survivor.campaignId,
          organizationId: sendRow.organizationId ?? survivor.organizationId,
          replyTo: sendRow.replyTo ?? survivor.replyTo,
          fromAddress: this._preferMetadata(
            sendRow.fromAddress,
            survivor.fromAddress,
            'unknown',
          ),
          subject: this._preferMetadata(
            sendRow.subject,
            survivor.subject,
            '(webhook event)',
          ),
          error: survivor.error ?? sendRow.error,
          deliveredAt: survivor.deliveredAt ?? sendRow.deliveredAt,
          sentAt:
            sendRow.sentAt < survivor.sentAt ? sendRow.sentAt : survivor.sentAt,
        },
      });
    });
  }

  private _preferMetadata(preferred: string, fallback: string, placeholder: string) {
    if (preferred && preferred !== placeholder) return preferred;
    if (fallback && fallback !== placeholder) return fallback;
    return preferred || fallback;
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
