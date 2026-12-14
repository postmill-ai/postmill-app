import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { NotificationCategory } from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';

export interface CreateNotificationInput {
  organizationId: string;
  // Set for a notice private to one user; omit for an org-wide notice.
  userId?: string;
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
    private _user: PrismaRepository<'user'>
  ) {}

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

  async createNotification(input: CreateNotificationInput) {
    const recipientUserIds = input.recipientUserIds ?? [];

    return this._notifications.model.notifications.create({
      data: {
        organizationId: input.organizationId,
        targetUserId: input.targetUserId ?? null,
        type: input.type,
        title: input.title ?? null,
        content: input.content,
        link: input.link ?? null,
        metadata: input.metadata ?? null,
        ...(recipientUserIds.length > 0
          ? {
              reads: {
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
      where: {
        organizationId,
        deletedAt: null,
        ...this._audience(userId),
        reads: {
          some: {
            userId,
            deletedAt: null,
            readAt: null,
          },
        },
      },
    });
  }

  async getNotificationsPaginated(
    organizationId: string,
    userId: string,
    page: number
  ) {
    const limit = 100;
    const skip = page * limit;

    const where: Prisma.NotificationsWhereInput = {
      organizationId,
      deletedAt: null,
      ...this._audience(userId),
      reads: {
        some: {
          userId,
          deletedAt: null,
        },
      },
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
          reads: {
            where: { userId, deletedAt: null },
            select: { readAt: true },
            take: 1,
          },
        },
      }),
      this._notifications.model.notifications.count({ where }),
    ]);

    return {
      notifications: notifications.map((n) => ({
        ...n,
        readAt: n.reads[0]?.readAt ?? null,
        reads: undefined,
      })),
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
      where: {
        organizationId,
        deletedAt: null,
        ...this._audience(userId),
        reads: {
          some: {
            userId,
            deletedAt: null,
          },
        },
      },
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
      },
    });

    return {
      notifications: notifications.map((n) => ({
        ...n,
        readAt: n.reads[0]?.readAt ?? null,
        reads: undefined,
      })),
    };
  }

  async markAsRead(
    notificationId: string,
    userId: string,
    organizationId: string
  ) {
    // Only mark read a notification delivered to this user in their current org.
    const delivered = await this._notifications.model.notifications.findFirst({
      where: {
        id: notificationId,
        organizationId,
        deletedAt: null,
        ...this._audience(userId),
        reads: {
          some: {
            userId,
            deletedAt: null,
          },
        },
      },
      select: { id: true },
    });
    if (!delivered) return;

    await this._notificationRead.model.notificationRead.updateMany({
      where: { notificationId, userId, deletedAt: null },
      data: { readAt: new Date() },
    });
  }

  async markAllAsRead(organizationId: string, userId: string) {
    const unread = await this._notificationRead.model.notificationRead.findMany({
      where: {
        userId,
        deletedAt: null,
        readAt: null,
        notification: {
          organizationId,
          deletedAt: null,
          ...this._audience(userId),
        },
      },
      select: { id: true },
    });

    if (unread.length === 0) return;

    await this._notificationRead.model.notificationRead.updateMany({
      where: {
        id: { in: unread.map((n) => n.id) },
        userId,
        deletedAt: null,
        readAt: null,
      },
      data: { readAt: new Date() },
    });
  }

  async deleteNotification(id: string, organizationId: string, userId: string) {
    // Per-recipient soft delete: another member's delivery row, and the shared
    // Notification row itself, stay visible to everyone else.
    const delivered = await this._notificationRead.model.notificationRead.findFirst({
      where: {
        notificationId: id,
        userId,
        deletedAt: null,
        notification: {
          organizationId,
          deletedAt: null,
          ...this._audience(userId),
        },
      },
      select: { id: true },
    });
    if (!delivered) return;

    await this._notificationRead.model.notificationRead.update({
      where: { id: delivered.id },
      data: { deletedAt: new Date() },
    });
  }
}
