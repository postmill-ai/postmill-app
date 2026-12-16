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

// Minimal in-memory stand-in for the Prisma delegate that honours the exact
// filters the repository builds. Proves the reviewer's two-member scenario:
// a private row reaches its target and nobody else in the organization.
describe('NotificationsRepository — two-member organization', () => {
  type Row = {
    id: string;
    organizationId: string;
    targetUserId: string | null;
    type: string;
    title: string | null;
    content: string;
    link: string | null;
    metadata: Record<string, any> | null;
    createdAt: Date;
    deletedAt: Date | null;
    reads: { userId: string; readAt: Date | null; deletedAt?: Date | null }[];
  };

  const makeStore = (rows: Row[]) => {
    const matches = (row: Row, where: any): boolean => {
      if (where.organizationId && row.organizationId !== where.organizationId) return false;
      if (where.deletedAt === null && row.deletedAt !== null) return false;
      if (where.id && row.id !== where.id) return false;
      if (
        Object.prototype.hasOwnProperty.call(where, 'targetUserId') &&
        row.targetUserId !== where.targetUserId
      ) {
        return false;
      }
      if (where.OR && !where.OR.some((c: any) => row.targetUserId === c.targetUserId)) return false;
      if (where.reads?.none?.userId && row.reads.some((r) => r.userId === where.reads.none.userId)) {
        return false;
      }
      if (where.reads?.some) {
        const some = where.reads.some;
        if (
          !row.reads.some(
            (r) =>
              r.userId === some.userId &&
              (some.deletedAt === undefined || r.deletedAt == null) &&
              (!Object.prototype.hasOwnProperty.call(some, 'readAt') ||
                r.readAt === some.readAt)
          )
        ) {
          return false;
        }
      }
      return true;
    };

    const store = {
      rows,
      notifications: {
        create: vi.fn(async ({ data }: any) => {
          const { reads, ...rest } = data;
          const row: Row = {
            id: `notif-${rows.length + 1}`,
            title: null,
            link: null,
            metadata: null,
            createdAt: new Date(),
            deletedAt: null,
            ...rest,
            reads: (reads?.create ?? []).map((r: any) => ({
              userId: r.userId,
              readAt: r.readAt ?? null,
            })),
            targetUserId: data.targetUserId ?? null,
          };
          rows.push(row);
          return row;
        }),
        findMany: vi.fn(async ({ where }: any) =>
          rows.filter((row) => matches(row, where)).map((row) => ({ ...row, reads: row.reads }))
        ),
        count: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where)).length),
        findFirst: vi.fn(async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const hit = rows.filter((row) => matches(row, where));
          hit.forEach((row) => Object.assign(row, data));
          return { count: hit.length };
        }),
      },
    };
    return store;
  };

  it('shows the media-saved notice to the uploader only', async () => {
    const store = makeStore([]);
    const repository = new NotificationsRepository(
      { model: store } as any,
      { model: store } as any,
      { model: store } as any
    );

    await repository.createNotification({
      organizationId: 'org-1',
      targetUserId: 'uploader',
      recipientUserIds: ['uploader'],
      type: 'media',
      title: 'Files were added to your media library',
      content: 'These uploads were saved to Files: a.png.',
    });

    const uploaderList = await repository.getNotifications('org-1', 'uploader');
    const teammateList = await repository.getNotifications('org-1', 'teammate');

    expect(uploaderList.notifications).toHaveLength(1);
    expect(uploaderList.notifications[0].content).toContain('saved to Files');
    expect(teammateList.notifications).toHaveLength(0);

    expect(await repository.getUnreadCount('org-1', 'uploader')).toBe(1);
    expect(await repository.getUnreadCount('org-1', 'teammate')).toBe(0);
  });
});
