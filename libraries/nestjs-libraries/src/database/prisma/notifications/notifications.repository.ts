import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { NotificationCategory } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

export interface CreateNotificationInput {
  organizationId: string;
  type: NotificationCategory;
  title?: string;
  content: string;
  link?: string;
  metadata?: Record<string, any>;
  /** When set, only this member sees the row (list, unread count, read state). */
  targetUserId?: string;
  /** Members the in-app notification was delivered to after target + preference gating. */
  recipientUserIds?: string[];
}

@Injectable()
export class NotificationsRepository {
  constructor(
    private _notifications: PrismaRepository<'notifications'>,
    private _notificationRead: PrismaRepository<'notificationRead'>,
    private _user: PrismaRepository<'user'>,
    @Optional()
    private _notificationDelivery?: PrismaRepository<'notificationDelivery'>
  ) {}

  private get _deliveryModel(): PrismaRepository<'notificationDelivery'>['model']['notificationDelivery'] {
    return (
      this._notificationDelivery?.model ??
      (this._notifications.model as unknown as {
        notificationDelivery: PrismaRepository<'notificationDelivery'>['model']['notificationDelivery'];
      })
    ).notificationDelivery;
  }

  /**
   * A row is either org-wide (no targetUserId) or addressed to exactly one
   * member. Every read path applies this so a targeted notice can never leak
   * into another member's list or unread badge.
   */
  private _audience(userId: string): Prisma.NotificationsWhereInput {
    return userId
      ? { OR: [{ targetUserId: null }, { targetUserId: userId }] }
      : { targetUserId: null };
  }

  /**
   * Mixed-version visibility:
   * - recipientScoped rows are visible only through the caller's live
   *   NotificationDelivery row;
   * - legacy rows (written by base replicas or pre-upgrade, recipientScoped
   *   false) keep the pre-fix org-wide visibility, except a per-user
   *   NotificationDelivery or legacy NotificationRead tombstone.
   * This keeps notifications written by an old replica visible to a new reader
   * during a rolling deploy, and keeps rows the new reader already reconciled
   * recipient-scoped.
   */
  private _visibleForUser(userId: string): Prisma.NotificationsWhereInput {
    return {
      OR: [
        {
          recipientScoped: true,
          deliveries: {
            some: {
              userId,
              deletedAt: null,
            },
          },
        },
        {
          recipientScoped: false,
          reads: {
            none: {
              userId,
              deletedAt: { not: null },
            },
          },
          deliveries: {
            none: {
              userId,
              deletedAt: { not: null },
            },
          },
        },
      ],
    };
  }

  /**
   * Mixed-version unread predicate:
   * - recipientScoped rows are unread while the caller's live delivery row has
   *   readAt null, unless an old replica marked it read in NotificationRead
   *   (legacy read markers are only ever written on read or per-user delete);
   * - legacy rows keep base semantics: unread while the caller has no
   *   NotificationRead row at all.
   */
  private _unreadForUser(userId: string): Prisma.NotificationsWhereInput {
    return {
      OR: [
        {
          recipientScoped: true,
          deliveries: {
            some: {
              userId,
              deletedAt: null,
              readAt: null,
            },
          },
          reads: {
            none: {
              userId,
            },
          },
        },
        {
          recipientScoped: false,
          reads: {
            none: {
              userId,
            },
          },
          deliveries: {
            none: {
              userId,
              deletedAt: { not: null },
            },
          },
        },
      ],
    };
  }

  private _inboxWhere(
    organizationId: string,
    userId: string,
    unread = false
  ): Prisma.NotificationsWhereInput {
    return {
      organizationId,
      deletedAt: null,
      AND: [
        this._audience(userId),
        unread ? this._unreadForUser(userId) : this._visibleForUser(userId),
      ],
    };
  }

  async createNotification(input: CreateNotificationInput) {
    const recipientUserIds = [
      ...new Set(input.recipientUserIds ?? []),
    ];

    return this._notifications.model.notifications.create({
      data: {
        organizationId: input.organizationId,
        targetUserId: input.targetUserId ?? null,
        type: input.type,
        title: input.title ?? null,
        content: input.content,
        link: input.link ?? null,
        metadata: input.metadata ?? null,
        // Written by a recipient-aware binary. Base replicas always leave the
        // default false, which keeps their rows in the legacy-compatible path.
        recipientScoped: true,
        ...(recipientUserIds.length > 0
          ? {
              deliveries: {
                create: recipientUserIds.map((userId) => ({
                  userId,
                })),
              },
            }
          : {}),
      },
    });
  }

  /**
   * Dedup probe for repeat-prone system notifications (e.g. channel refresh
   * errors): true when a live row already exists for this org + type +
   * metadata.integrationId created within the window. Callers use it to cap
   * "your channel died" notifications at one per integration per day no matter
   * how many code paths fire (refresh sweep, disconnect, between-steps).
   */
  async hasRecentForIntegration(
    organizationId: string,
    type: NotificationCategory,
    integrationId: string,
    withinMs: number
  ) {
    const count = await this._notifications.model.notifications.count({
      where: {
        organizationId,
        type,
        deletedAt: null,
        createdAt: { gte: new Date(Date.now() - withinMs) },
        metadata: { path: ['integrationId'], equals: integrationId },
      },
    });
    return count > 0;
  }

  async getUnreadCount(organizationId: string, userId: string) {
    return this._notifications.model.notifications.count({
      where: this._inboxWhere(organizationId, userId, true),
    });
  }

  async getNotificationsPaginated(
    organizationId: string,
    userId: string,
    page: number
  ) {
    const limit = 100;
    const skip = page * limit;
    const where = this._inboxWhere(organizationId, userId);

    const [notifications, total] = await Promise.all([
      this._notifications.model.notifications.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          type: true,
          title: true,
          content: true,
          link: true,
          metadata: true,
          createdAt: true,
          reads: {
            where: { userId, deletedAt: null },
            select: { readAt: true },
            take: 1,
          },
          deliveries: {
            where: { userId, deletedAt: null },
            select: { readAt: true },
            take: 1,
          },
        },
      }),
      this._notifications.model.notifications.count({ where }),
    ]);

    return {
      notifications: notifications.map((n) => {
        const { reads, deliveries, ...rest } = n;
        return {
          ...rest,
          readAt:
            deliveries?.[0]?.readAt ?? reads?.[0]?.readAt ?? null,
        };
      }),
      total,
      page,
      limit,
      hasMore: skip + notifications.length < total,
    };
  }

  /**
   * Public-API listing is intentionally organization-wide: the API key is the
   * authorization boundary, so it does not apply one member's recipient/delete
   * state. User-facing in-app lists use `getNotificationsPaginated` instead.
   * Targeted rows (`targetUserId` set) stay private to their addressee.
   */
  async getNotificationsPaginatedForOrg(organizationId: string, page: number) {
    const limit = 100;
    const skip = page * limit;

    const where = {
      organizationId,
      deletedAt: null as Date | null,
      ...this._audience(''),
    };

    const [notifications, total] = await Promise.all([
      this._notifications.model.notifications.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          type: true,
          title: true,
          content: true,
          link: true,
          metadata: true,
          createdAt: true,
        },
      }),
      this._notifications.model.notifications.count({ where }),
    ]);

    return {
      notifications: notifications.map((n) => ({
        ...n,
        readAt: null,
      })),
      total,
      page,
      limit,
      hasMore: skip + notifications.length < total,
    };
  }

  async getNotifications(organizationId: string, userId: string) {
    const notifications = await this._notifications.model.notifications.findMany({
      where: this._inboxWhere(organizationId, userId),
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true,
        type: true,
        title: true,
        content: true,
        link: true,
        metadata: true,
        createdAt: true,
        reads: {
          where: { userId, deletedAt: null },
          select: { readAt: true },
          take: 1,
        },
        deliveries: {
          where: { userId, deletedAt: null },
          select: { readAt: true },
          take: 1,
        },
      },
    });

    return {
      notifications: notifications.map((n) => {
        const { reads, deliveries, ...rest } = n;
        return {
          ...rest,
          readAt:
            deliveries?.[0]?.readAt ?? reads?.[0]?.readAt ?? null,
        };
      }),
    };
  }

  async markAsRead(
    notificationId: string,
    userId: string,
    organizationId: string
  ) {
    // Only mark read a notification visible to this user in their current org.
    const delivered = await this._notifications.model.notifications.findFirst({
      where: {
        id: notificationId,
        ...this._inboxWhere(organizationId, userId),
      },
      select: { id: true, recipientScoped: true },
    });
    if (!delivered) return;

    const now = new Date();
    if (delivered.recipientScoped) {
      await this._deliveryModel.updateMany({
        where: { notificationId, userId, deletedAt: null },
        data: { readAt: now },
      });
    }

    // Keep the legacy read marker in sync so base replicas see the read state
    // (and reconciled legacy rows preserve it).
    await this._notificationRead.model.notificationRead.upsert({
      where: {
        notificationId_userId: {
          notificationId,
          userId,
        },
      },
      create: {
        notificationId,
        userId,
        readAt: now,
      },
      update: {
        readAt: now,
        deletedAt: null,
      },
    });
  }

  async markAllAsRead(organizationId: string, userId: string) {
    const unread = await this._notifications.model.notifications.findMany({
      where: this._inboxWhere(organizationId, userId, true),
      select: { id: true, recipientScoped: true },
    });

    if (unread.length === 0) return;

    const now = new Date();
    const notificationIds = unread.map((n) => n.id);
    const scopedIds = unread
      .filter((n) => n.recipientScoped)
      .map((n) => n.id);

    if (scopedIds.length > 0) {
      await this._deliveryModel.updateMany({
        where: {
          notificationId: { in: scopedIds },
          userId,
          deletedAt: null,
          readAt: null,
        },
        data: { readAt: now },
      });
    }

    // Base replicas (and legacy rows) read NotificationRead, so mirror the
    // read state there too. Existing legacy markers are already read (readAt
    // is never null); createMany(skipDuplicates) fills only the missing ones
    // and stays idempotent under concurrent mark-all/read calls.
    await this._notificationRead.model.notificationRead.createMany({
      data: notificationIds.map((notificationId) => ({
        notificationId,
        userId,
        readAt: now,
      })),
      skipDuplicates: true,
    });
  }

  async deleteNotification(id: string, organizationId: string, userId: string) {
    // Per-recipient soft delete: another member's delivery row, and the shared
    // Notification row itself, stay visible to everyone else.
    const delivered = await this._notifications.model.notifications.findFirst({
      where: {
        id,
        ...this._inboxWhere(organizationId, userId),
      },
      select: { id: true, recipientScoped: true },
    });
    if (!delivered) return;

    const now = new Date();
    if (delivered.recipientScoped) {
      await this._deliveryModel.updateMany({
        where: {
          notificationId: id,
          userId,
          deletedAt: null,
        },
        data: { deletedAt: now },
      });
      return;
    }

    // Legacy row: hide it for this recipient with a delivery tombstone, not a
    // NotificationRead row (a base reader would treat any NotificationRead row
    // as read). The shared row and other members' visibility stay untouched;
    // reconciliation keeps this tombstone when it materializes the other rows.
    await this._deliveryModel.upsert({
      where: {
        notificationId_userId: {
          notificationId: id,
          userId,
        },
      },
      create: {
        notificationId: id,
        userId,
        deletedAt: now,
      },
      update: {
        deletedAt: now,
      },
    });
  }
}
