import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationCategory } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';

/** Delegate shape shared by the root client and a transaction client. */
type NotificationDigestDelegate = Pick<
  PrismaService,
  'notificationDigestQueue' | 'notificationDigestDelivery'
>;

/**
 * How long a digest delivery claim stays owned without a renewal. It must
 * outlast the slowest provider send (including retries); a live sender
 * heartbeats it through `withDeliveryClaimLease`, so the lease cannot expire
 * while a send is in flight. A crashed owner's claim can be reclaimed after
 * this lease expires.
 */
export const DIGEST_DELIVERY_CLAIM_LEASE_MS = 10 * 60_000;

/**
 * Renewal cadence for a live send: three renewals fit in every lease window,
 * leaving margin for a slow database update.
 */
export const DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS = Math.floor(
  DIGEST_DELIVERY_CLAIM_LEASE_MS / 3
);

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
  private readonly _logger = new Logger(NotificationDigestService.name);

  constructor(
    private _digestQueue: PrismaRepository<'notificationDigestQueue'>
  ) {}

  /**
   * Unclaimed queue rows remain in NotificationDigestQueue (the table v1.7.0
   * workers read). A claimed batch is staged into NotificationDigestDelivery
   * inside the claim transaction so pre-claim workers never see it.
   */
  private get _db(): PrismaService {
    return this._digestQueue.model as unknown as PrismaService;
  }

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
    client: NotificationDigestDelegate = this._db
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
    const [queued, claimed] = await Promise.all([
      this._db.notificationDigestQueue.findMany({
        where: { userId: { in: userIds } },
        orderBy: { createdAt: 'asc' },
      }),
      this._db.notificationDigestDelivery.findMany({
        where: { userId: { in: userIds } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return [...queued, ...claimed].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
    );
  }

  /**
   * Organizations with queued digest rows for this user *that the user can
   * still receive mail for* — the membership must exist, be enabled, and the
   * user must still be activated. Queue rows can outlive a membership (the row
   * keeps the organization id), so this is the per-organization eligibility
   * gate used by digest fan-out and delivery.
   */
  async getOrganizationIdsForUser(userId: string): Promise<string[]> {
    const where = {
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
    };
    const [queued, claimed] = await Promise.all([
      this._db.notificationDigestQueue.findMany({
        where,
        distinct: ['organizationId'],
        select: { organizationId: true },
      }),
      this._db.notificationDigestDelivery.findMany({
        where,
        distinct: ['organizationId'],
        select: { organizationId: true },
      }),
    ]);
    return Array.from(
      new Set([...queued, ...claimed].map((row) => row.organizationId))
    );
  }

  async deleteForUser(userId: string, organizationId: string): Promise<void> {
    await this._db.notificationDigestQueue.deleteMany({
      where: { userId, organizationId },
    });
    await this._db.notificationDigestDelivery.deleteMany({
      where: { userId, organizationId },
    });
  }

  async deleteForUserAcrossOrganizations(
    userId: string,
    client: NotificationDigestDelegate = this._db
  ): Promise<void> {
    await client.notificationDigestQueue.deleteMany({
      where: { userId },
    });
    await client.notificationDigestDelivery.deleteMany({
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

    // Moving the rows and stamping the claim in one transaction keeps the
    // staged batch invisible to v1.7.0 workers from the moment it is claimed.
    return this._db.$transaction(async (tx) => {
      const inProgress = await tx.notificationDigestDelivery.findFirst({
        where: { userId, organizationId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          deliveryId: true,
          deliveryClaimToken: true,
          deliveryLeaseUntil: true,
        },
      });

      if (inProgress?.deliveryId) {
        const leaseActive =
          inProgress.deliveryLeaseUntil !== null &&
          inProgress.deliveryLeaseUntil.getTime() > now.getTime();
        if (inProgress.deliveryClaimToken === claimToken && leaseActive) {
          return this._findDeliveryRows(
            tx,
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
        const takeover = await tx.notificationDigestDelivery.updateMany({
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
          tx,
          userId,
          organizationId,
          inProgress.deliveryId,
          claimToken
        );
      }

      const deliveryId = randomUUID();
      const claimed = await tx.notificationDigestQueue.updateMany({
        where: { userId, organizationId, deliveryId: null },
        data: {
          deliveryId,
          deliveryClaimToken: claimToken,
          deliveryLeaseUntil: leaseUntil,
        },
      });
      if (claimed.count === 0) {
        // Another caller won the rows between our lookup and update. Never read
        // or return that winner's batch: we do not own it.
        return [];
      }
      const rows = await tx.notificationDigestQueue.findMany({
        where: {
          userId,
          organizationId,
          deliveryId,
          deliveryClaimToken: claimToken,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (rows.length === 0) {
        return [];
      }
      await tx.notificationDigestDelivery.createMany({
        data: rows.map((row) => ({
          id: row.id,
          userId: row.userId,
          organizationId: row.organizationId,
          title: row.title,
          message: row.message,
          html: row.html,
          category: row.category,
          createdAt: row.createdAt,
          deliveryId,
          deliveryEnqueuedAt: null,
          deliveryClaimToken: claimToken,
          deliveryLeaseUntil: leaseUntil,
        })),
      });
      await tx.notificationDigestQueue.deleteMany({
        where: { deliveryId, deliveryClaimToken: claimToken },
      });
      return rows.map((row) => ({
        ...row,
        deliveryId,
        deliveryEnqueuedAt: null,
        deliveryClaimToken: claimToken,
        deliveryLeaseUntil: leaseUntil,
      }));
    });
  }

  async markDeliveryEnqueued(deliveryId: string, claimToken: string): Promise<void> {
    if (!deliveryId) return;
    await this._db.notificationDigestDelivery.updateMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
      data: { deliveryEnqueuedAt: new Date() },
    });
  }

  async deleteByDeliveryId(deliveryId: string, claimToken: string): Promise<void> {
    if (!deliveryId) return;
    await this._db.notificationDigestDelivery.deleteMany({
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
    await this._db.notificationDigestDelivery.updateMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
      data: { deliveryClaimToken: null, deliveryLeaseUntil: null },
    });
  }

  /**
   * Extends the lease of a claim still owned by `claimToken`. Returns false
   * when the claim was already released or taken over by another caller.
   */
  async renewDeliveryClaim(
    deliveryId: string,
    claimToken: string,
    now: Date = new Date()
  ): Promise<boolean> {
    if (!deliveryId || !claimToken) return false;
    const result = await this._db.notificationDigestDelivery.updateMany({
      where: { deliveryId, deliveryClaimToken: claimToken },
      data: { deliveryLeaseUntil: new Date(now.getTime() + DIGEST_DELIVERY_CLAIM_LEASE_MS) },
    });
    return result.count > 0;
  }

  /**
   * Runs a provider send while renewing its claim lease. A send can stall for
   * longer than `DIGEST_DELIVERY_CLAIM_LEASE_MS` (SMTP socket timeout or an
   * unbounded HTTP client), so without heartbeats another caller could take
   * over the batch mid-send and providers that ignore the idempotency key
   * would deliver it twice. Renewals are token-scoped, so a caller that has
   * already lost the claim cannot steal it back.
   */
  async withDeliveryClaimLease<T>(
    deliveryId: string,
    claimToken: string,
    send: () => Promise<T>
  ): Promise<T> {
    let renewalInFlight = false;
    let lostOwnership = false;
    const heartbeat = setInterval(() => {
      if (renewalInFlight || lostOwnership) return;
      renewalInFlight = true;
      void this.renewDeliveryClaim(deliveryId, claimToken)
        .then((owned) => {
          if (!owned) lostOwnership = true;
        })
        .catch((err) => {
          this._logger.warn(
            `Failed to renew digest delivery claim ${deliveryId}: ${
              (err as Error)?.message ?? err
            }`
          );
        })
        .finally(() => {
          renewalInFlight = false;
        });
    }, DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS);
    heartbeat.unref?.();
    try {
      return await send();
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async _findDeliveryRows(
    db: NotificationDigestDelegate,
    userId: string,
    organizationId: string,
    deliveryId: string,
    claimToken: string
  ) {
    return db.notificationDigestDelivery.findMany({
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
