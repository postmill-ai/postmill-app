import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationCategory } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';

/** Delegate shape shared by the root client and a transaction client. */
type NotificationDigestDelegate = Pick<
  PrismaService,
  'notificationDigestQueue'
>;

export interface DigestItem {
  title: string;
  message: string;
  html?: string;
  category: NotificationCategory;
}

/**
 * Render queued digest rows into the HTML body of a single digest email.
 * KAN-1401: queued titles/messages are stored raw (they are also read back as
 * plain data); escape them where they become digest HTML.
 */
export function formatDigestBody(
  items: Array<{ title: string; message: string; html?: string | null }>
): string {
  return items
    .map(
      (item) =>
        item.html ||
        `<p><strong>${escapeHtml(item.title)}</strong><br/>${escapeHtml(item.message)}</p>`
    )
    .join('');
}

@Injectable()
export class NotificationDigestService {
  constructor(
    private _digestQueue: PrismaRepository<'notificationDigestQueue'>
  ) {}

  async enqueue(
    userId: string,
    organizationId: string,
    item: DigestItem
  ): Promise<void> {
    await this._digestQueue.model.notificationDigestQueue.create({
      data: {
        userId,
        organizationId,
        title: item.title,
        message: item.message,
        html: item.html ?? null,
        category: item.category,
      },
    });
  }

  async enqueueMany(
    userIds: string[],
    organizationId: string,
    item: DigestItem,
    client: NotificationDigestDelegate = this._digestQueue.model
  ): Promise<void> {
    if (userIds.length === 0) return;
    await client.notificationDigestQueue.createMany({
      data: userIds.map((userId) => ({
        userId,
        organizationId,
        title: item.title,
        message: item.message,
        html: item.html ?? null,
        category: item.category,
      })),
    });
  }

  async getPendingForUsers(userIds: string[]) {
    if (userIds.length === 0) return [];
    return this._digestQueue.model.notificationDigestQueue.findMany({
      where: { userId: { in: userIds } },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Organizations with queued digest rows for this user *that the user can
   * still receive mail for* — the membership must exist, be enabled, and the
   * user must still be activated. Queue rows can outlive a membership (the row
   * keeps the organization id), so this is the per-organization eligibility
   * gate used by digest fan-out and delivery.
   */
  async getOrganizationIdsForUser(userId: string): Promise<string[]> {
    const rows = await this._digestQueue.model.notificationDigestQueue.findMany({
      where: {
        userId,
        organization: {
          users: {
            some: {
              userId,
              disabled: false,
              user: { activated: true },
            },
          },
        },
      },
      distinct: ['organizationId'],
      select: { organizationId: true },
    });
    return rows.map((row) => row.organizationId);
  }

  async deleteForUser(userId: string, organizationId: string): Promise<void> {
    await this._digestQueue.model.notificationDigestQueue.deleteMany({
      where: { userId, organizationId },
    });
  }

  async deleteForUserAcrossOrganizations(
    userId: string,
    client: NotificationDigestDelegate = this._digestQueue.model
  ): Promise<void> {
    await client.notificationDigestQueue.deleteMany({
      where: { userId },
    });
  }

  /**
   * Claims the pending rows for one user/organization as a single digest
   * delivery. Rows that already belong to an in-progress delivery are returned
   * as-is, so retries reuse the same stable delivery id (and provider
   * idempotency key). Rows queued after the claim are left for the next
   * delivery.
   */
  async claimPendingForUser(userId: string, organizationId: string) {
    const inProgress = await this._findInProgressBatch(userId, organizationId);
    if (inProgress) {
      return inProgress;
    }

    const deliveryId = randomUUID();
    await this._digestQueue.model.notificationDigestQueue.updateMany({
      where: { userId, organizationId, deliveryId: null },
      data: { deliveryId },
    });

    // A concurrent drain may have won the claim after our lookup. Read the
    // batch that owns the rows now; the stable delivery id is also the
    // provider idempotency key, so it deduplicates the email between the two
    // senders.
    return (await this._findInProgressBatch(userId, organizationId)) ?? [];
  }

  async markDeliveryEnqueued(deliveryId: string): Promise<void> {
    if (!deliveryId) return;
    await this._digestQueue.model.notificationDigestQueue.updateMany({
      where: { deliveryId },
      data: { deliveryEnqueuedAt: new Date() },
    });
  }

  async deleteByDeliveryId(deliveryId: string): Promise<void> {
    if (!deliveryId) return;
    await this._digestQueue.model.notificationDigestQueue.deleteMany({
      where: { deliveryId },
    });
  }

  private async _findInProgressBatch(userId: string, organizationId: string) {
    const batch = await this._digestQueue.model.notificationDigestQueue.findFirst({
      where: { userId, organizationId, deliveryId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { deliveryId: true },
    });

    if (!batch?.deliveryId) {
      return null;
    }

    return this._digestQueue.model.notificationDigestQueue.findMany({
      where: { userId, organizationId, deliveryId: batch.deliveryId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }
}
