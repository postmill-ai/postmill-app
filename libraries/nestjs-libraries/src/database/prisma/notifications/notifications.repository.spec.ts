import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function () {
    return { model: {} };
  }),
}));

import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationsRepository } from './notifications.repository';

const audience = (userId: string) => ({
  OR: [{ targetUserId: null }, { targetUserId: userId }],
});

describe('NotificationsRepository', () => {
  let repository: NotificationsRepository;
  let mockNotifications: Record<string, ReturnType<typeof vi.fn>>;
  let mockNotificationRead: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockNotifications = {
      create: vi.fn().mockResolvedValue({ id: 'n1' }),
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    mockNotificationRead = {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      update: vi.fn().mockResolvedValue({}),
    };

    const notificationsRepo = new (PrismaRepository as any)();
    notificationsRepo.model = { notifications: mockNotifications };

    const notificationReadRepo = new (PrismaRepository as any)();
    notificationReadRepo.model = { notificationRead: mockNotificationRead };

    const userRepo = new (PrismaRepository as any)();
    userRepo.model = { user: {} };

    repository = new NotificationsRepository(
      notificationsRepo,
      notificationReadRepo,
      userRepo
    );
  });

  describe('createNotification', () => {
    it('creates one delivery row per recipient', async () => {
      await repository.createNotification({
        organizationId: 'org1',
        type: 'media',
        content: 'Quota reached',
        recipientUserIds: ['u1', 'u2'],
      });

      expect(mockNotifications.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org1',
          type: 'media',
          content: 'Quota reached',
          reads: {
            create: [{ userId: 'u1' }, { userId: 'u2' }],
          },
        }),
      });
    });

    it('stores the optional target user on create', async () => {
      await repository.createNotification({
        organizationId: 'org-1',
        targetUserId: 'user-1',
        recipientUserIds: ['user-1'],
        type: 'media',
        content: 'Exported 1 file',
      });

      expect(mockNotifications.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-1',
          targetUserId: 'user-1',
          reads: {
            create: [{ userId: 'user-1' }],
          },
        }),
      });
    });

    it('omits delivery rows when there are no recipients', async () => {
      await repository.createNotification({
        organizationId: 'org1',
        type: 'media',
        content: 'Quota reached',
      });

      const data = mockNotifications.create.mock.calls[0][0].data;
      expect(data.reads).toBeUndefined();
    });
  });

  describe('getUnreadCount', () => {
    it('counts only org-wide rows plus the caller’s targeted rows delivered to the user and still unread', async () => {
      await repository.getUnreadCount('org-1', 'user-1');

      expect(mockNotifications.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          ...audience('user-1'),
          reads: {
            some: {
              userId: 'user-1',
              deletedAt: null,
              readAt: null,
            },
          },
        },
      });
    });
  });

  describe('getNotifications / getNotificationsPaginated', () => {
    it('lists only org-wide rows plus the caller’s targeted rows delivered to the caller', async () => {
      mockNotifications.findMany.mockResolvedValue([
        {
          id: 'n1',
          title: 'Targeted',
          createdAt: new Date(),
          reads: [{ readAt: new Date('2026-01-01') }],
        },
      ]);

      const result = await repository.getNotifications('org1', 'u1');

      expect(mockNotifications.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: 'org1',
            deletedAt: null,
            ...audience('u1'),
            reads: { some: { userId: 'u1', deletedAt: null } },
          },
        })
      );
      expect(result.notifications[0]).toMatchObject({
        id: 'n1',
        readAt: new Date('2026-01-01'),
      });
      expect(result.notifications[0].reads).toBeUndefined();
    });

    it('filters the paginated list to the caller delivery row and audience', async () => {
      await repository.getNotificationsPaginated('org1', 'u1', 0);

      expect(mockNotifications.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: 'org1',
            deletedAt: null,
            ...audience('u1'),
            reads: { some: { userId: 'u1', deletedAt: null } },
          },
          take: 100,
          skip: 0,
        })
      );
      expect(mockNotifications.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org1',
          deletedAt: null,
          ...audience('u1'),
          reads: { some: { userId: 'u1', deletedAt: null } },
        },
      });
    });
  });

  describe('getNotificationsPaginatedForOrg', () => {
    it('keeps the public-API list organization-wide but excludes targeted rows', async () => {
      await repository.getNotificationsPaginatedForOrg('org1', 2);

      expect(mockNotifications.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org1', deletedAt: null, targetUserId: null },
          skip: 200,
        })
      );
    });
  });

  describe('markAsRead', () => {
    it('marks only a delivered notification read', async () => {
      mockNotifications.findFirst.mockResolvedValue({ id: 'n1' });

      await repository.markAsRead('n1', 'u1', 'org1');

      expect(mockNotifications.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'n1',
          organizationId: 'org1',
          deletedAt: null,
          ...audience('u1'),
          reads: { some: { userId: 'u1', deletedAt: null } },
        },
        select: { id: true },
      });
      expect(mockNotificationRead.updateMany).toHaveBeenCalledWith({
        where: { notificationId: 'n1', userId: 'u1', deletedAt: null },
        data: { readAt: expect.any(Date) },
      });
    });

    it('does not write when the notification was not delivered to the user', async () => {
      mockNotifications.findFirst.mockResolvedValue(null);

      await repository.markAsRead('n1', 'u1', 'org1');

      expect(mockNotificationRead.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('markAllAsRead', () => {
    it('updates only the caller live delivery rows in the org', async () => {
      mockNotificationRead.findMany.mockResolvedValue([
        { id: 'nr1' },
        { id: 'nr2' },
      ]);

      await repository.markAllAsRead('org1', 'u1');

      expect(mockNotificationRead.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'u1',
          deletedAt: null,
          readAt: null,
          notification: {
            organizationId: 'org1',
            deletedAt: null,
            ...audience('u1'),
          },
        },
        select: { id: true },
      });
      expect(mockNotificationRead.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['nr1', 'nr2'] },
          userId: 'u1',
          deletedAt: null,
          readAt: null,
        },
        data: { readAt: expect.any(Date) },
      });
    });
  });

  describe('deleteNotification', () => {
    it('soft-deletes only the caller delivery row', async () => {
      mockNotificationRead.findFirst.mockResolvedValue({ id: 'nr1' });

      await repository.deleteNotification('n1', 'org1', 'u1');

      expect(mockNotificationRead.findFirst).toHaveBeenCalledWith({
        where: {
          notificationId: 'n1',
          userId: 'u1',
          deletedAt: null,
          notification: {
            organizationId: 'org1',
            deletedAt: null,
            ...audience('u1'),
          },
        },
        select: { id: true },
      });
      expect(mockNotificationRead.update).toHaveBeenCalledWith({
        where: { id: 'nr1' },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it('does not let another member delete a targeted row', async () => {
      mockNotificationRead.findFirst.mockResolvedValue(null);

      await repository.deleteNotification('n1', 'org1', 'u2');

      expect(mockNotificationRead.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            notificationId: 'n1',
            userId: 'u2',
            notification: expect.objectContaining({
              organizationId: 'org1',
              ...audience('u2'),
            }),
          }),
        })
      );
      expect(mockNotificationRead.update).not.toHaveBeenCalled();
    });
  });
});
