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

/**
 * How long a digest delivery claim stays owned. It must outlast the slowest
 * provider send (including retries), so a live sender is never taken over. A
 * crashed owner's claim can be reclaimed after this lease expires.
 */
export const DIGEST_DELIVERY_CLAIM_LEASE_MS = 10 * 60_000;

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
   * delivery. Only the caller that wins the claim (or owns the active claim)
   * receives the rows; a concurrent caller gets an empty batch instead of the
   * winner's rows, so it cannot send the same email through providers that
   * ignore the idempotency key. Rows queued after the claim are left for the
   * next delivery.
   *
   * A failed or skipped send releases its claim explicitly. If a process dies
   * mid-delivery the lease expires and exactly one later caller can take over
   * the same delivery id (and provider idempotency key).
   */
  async claimPendingForUser(
    userId: string,
    organizationId: string,
    claimToken: string = randomUUID()
  ) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + DIGEST_DELIVERY_CLAIM_LEASE_MS);
    const inProgress = await this._findInProgressBatch(userId, organizationId);

    if (inProgress) {
      const leaseActive =
        inProgress.deliveryLeaseUntil !== null &&
        inProgress.deliveryLeaseUntil.getTime() > now.getTime();
      if (inProgress.deliveryClaimToken === claimToken && leaseActive) {
        return this._findDeliveryRows(
          userId,
          organizationId,
          inProgress.deliveryId,
          claimToken
        );
      }
      if (leaseActive) {
        return [];
      }

      // Abandoned or released claim (including a legacy row with no lease).
      // Conditional update ensures exactly one concurrent takeover wins.
      const takeover = await this._digestQueue.model.notificationDigestQueue.updateMany({
        where: {
          userId,
          organizationId,
          deliveryId: inProgress.deliveryId,
          OR: [
            { deliveryLeaseUntil: null },
            { deliveryLeaseUntil: { lte: now } },
          ],
        },
        data: { deliveryClaimToken: claimToken, deliveryLeaseUntil: leaseUntil },
      });
      if (takeover.count === 0) {
        return [];
      }
      return this._findDeliveryRows(
        userId,
        organizationId,
        inProgress.deliveryId,
        claimToken
      );
    }

    const deliveryId = randomUUID();
    const claimed = await this._digestQueue.model.notificationDigestQueue.updateMany({
      where: { userId, organizationId, deliveryId: null },
      data: { deliveryId, deliveryClaimToken: claimToken, deliveryLeaseUntil: leaseUntil },
    });
    if (claimed.count === 0) {
      // Another caller won the rows between our lookup and update. Never read
      // or return that winner's batch: we do not own it.
      return [];
    }
    return this._findDeliveryRows(userId, organizationId, deliveryId, claimToken);
  }

  async markDeliveryEnqueued(deliveryId: string, claimToken: string): Promise<void> {
    if (!deliveryId) return;
    await this._digestQueue.model.notificationDigestQueue.updateMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
      data: { deliveryEnqueuedAt: new Date() },
    });
  }

  async deleteByDeliveryId(deliveryId: string, claimToken: string): Promise<void> {
    if (!deliveryId) return;
    await this._digestQueue.model.notificationDigestQueue.deleteMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
    });
  }

  /**
   * Releases a claim after a failed, skipped, or cleanup-failed delivery so a
   * retry can take over the same batch immediately. The rows keep their
   * deliveryId, so the next owner reuses the same provider idempotency key.
   */
  async releaseDeliveryClaim(deliveryId: string, claimToken: string): Promise<void> {
    if (!deliveryId) return;
    await this._digestQueue.model.notificationDigestQueue.updateMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
      data: { deliveryClaimToken: null, deliveryLeaseUntil: null },
    });
  }

  private async _findInProgressBatch(userId: string, organizationId: string) {
    const batch = await this._digestQueue.model.notificationDigestQueue.findFirst({
      where: { userId, organizationId, deliveryId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        deliveryId: true,
        deliveryClaimToken: true,
        deliveryLeaseUntil: true,
      },
    });

    if (!batch?.deliveryId) {
      return null;
    }

    return {
      deliveryId: batch.deliveryId,
      deliveryClaimToken: batch.deliveryClaimToken,
      deliveryLeaseUntil: batch.deliveryLeaseUntil,
    };
  }

  private async _findDeliveryRows(
    userId: string,
    organizationId: string,
    deliveryId: string,
    claimToken: string
  ) {
    return this._digestQueue.model.notificationDigestQueue.findMany({
      where: {
        userId,
        organizationId,
        deliveryId,
        deliveryClaimToken: claimToken,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }
}
