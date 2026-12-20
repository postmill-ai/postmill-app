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

describe('NotificationsRepository — query contracts', () => {
  let repository: NotificationsRepository;
  let mockNotifications: Record<string, ReturnType<typeof vi.fn>>;
  let mockNotificationRead: Record<string, ReturnType<typeof vi.fn>>;
  let mockNotificationDelivery: Record<string, ReturnType<typeof vi.fn>>;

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
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({}),
    };
    mockNotificationDelivery = {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({}),
    };

    const notificationsRepo = new (PrismaRepository as any)();
    notificationsRepo.model = { notifications: mockNotifications };
    const notificationReadRepo = new (PrismaRepository as any)();
    notificationReadRepo.model = { notificationRead: mockNotificationRead };
    const userRepo = new (PrismaRepository as any)();
    userRepo.model = { user: {} };
    const notificationDeliveryRepo = new (PrismaRepository as any)();
    notificationDeliveryRepo.model = {
      notificationDelivery: mockNotificationDelivery,
    };

    repository = new NotificationsRepository(
      notificationsRepo,
      notificationReadRepo,
      userRepo,
      notificationDeliveryRepo
    );
  });

  it('creates staged delivery rows on the recipient-aware path', async () => {
    await repository.createNotification({
      organizationId: 'org1',
      type: 'media',
      content: 'Quota reached',
      recipientUserIds: ['u1', 'u2'],
    });

    const data = mockNotifications.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      organizationId: 'org1',
      type: 'media',
      content: 'Quota reached',
      recipientScoped: true,
      deliveries: {
        create: [{ userId: 'u1' }, { userId: 'u2' }],
      },
    });
    // Must not write legacy NotificationRead rows on create: base replicas
    // interpret any such row as already read.
    expect(data.reads).toBeUndefined();
  });

  it('stores the optional target user and dedupes recipients', async () => {
    await repository.createNotification({
      organizationId: 'org-1',
      targetUserId: 'user-1',
      recipientUserIds: ['user-1', 'user-1'],
      type: 'media',
      content: 'Exported 1 file',
    });

    const data = mockNotifications.create.mock.calls[0][0].data;
    expect(data.targetUserId).toBe('user-1');
    expect(data.deliveries.create).toEqual([{ userId: 'user-1' }]);
  });

  it('lists and counts scoped and legacy rows with mixed-version visibility/unread filters', async () => {
    await repository.getUnreadCount('org-1', 'user-1');
    expect(mockNotifications.count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          audience('user-1'),
          {
            OR: [
              {
                recipientScoped: true,
                deliveries: {
                  some: { userId: 'user-1', deletedAt: null, readAt: null },
                },
                reads: {
                  none: {
                    userId: 'user-1',
                  },
                },
              },
              {
                recipientScoped: false,
                reads: { none: { userId: 'user-1' } },
                deliveries: {
                  none: {
                    userId: 'user-1',
                    deletedAt: { not: null },
                  },
                },
              },
            ],
          },
        ],
      },
    });

    await repository.getNotificationsPaginated('org1', 'u1', 0);
    const listCall = mockNotifications.findMany.mock.calls[0][0];
    expect(listCall.where.AND[1]).toEqual({
      OR: [
        {
          recipientScoped: true,
          deliveries: { some: { userId: 'u1', deletedAt: null } },
        },
        {
          recipientScoped: false,
          reads: { none: { userId: 'u1', deletedAt: { not: null } } },
          deliveries: {
            none: { userId: 'u1', deletedAt: { not: null } },
          },
        },
      ],
    });
    expect(listCall.select.deliveries).toEqual({
      where: { userId: 'u1', deletedAt: null },
      select: { readAt: true },
      take: 1,
    });
    expect(listCall.select.reads).toEqual({
      where: { userId: 'u1', deletedAt: null },
      select: { readAt: true },
      take: 1,
    });
  });

  it('keeps the public API list organization-wide and excludes targeted rows', async () => {
    await repository.getNotificationsPaginatedForOrg('org1', 2);
    expect(mockNotifications.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org1', deletedAt: null, targetUserId: null },
        skip: 200,
      })
    );
  });

  it('marks only a visible notification read and dual-writes the legacy marker', async () => {
    mockNotifications.findFirst.mockResolvedValue({
      id: 'n1',
      recipientScoped: true,
    });

    await repository.markAsRead('n1', 'u1', 'org1');

    expect(mockNotificationDelivery.updateMany).toHaveBeenCalledWith({
      where: { notificationId: 'n1', userId: 'u1', deletedAt: null },
      data: { readAt: expect.any(Date) },
    });
    expect(mockNotificationRead.upsert).toHaveBeenCalledWith({
      where: {
        notificationId_userId: { notificationId: 'n1', userId: 'u1' },
      },
      create: {
        notificationId: 'n1',
        userId: 'u1',
        readAt: expect.any(Date),
      },
      update: { readAt: expect.any(Date), deletedAt: null },
    });
  });

  it('does not mark when the notification is hidden from the caller', async () => {
    mockNotifications.findFirst.mockResolvedValue(null);
    await repository.markAsRead('n1', 'u1', 'org1');
    expect(mockNotificationDelivery.updateMany).not.toHaveBeenCalled();
    expect(mockNotificationRead.upsert).not.toHaveBeenCalled();
  });

  it('marks all visible unread rows read in both delivery and legacy stores', async () => {
    mockNotifications.findMany.mockResolvedValue([
      { id: 'n1', recipientScoped: true },
      { id: 'n2', recipientScoped: false },
    ]);

    await repository.markAllAsRead('org1', 'u1');

    expect(mockNotifications.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org1',
          deletedAt: null,
        }),
      })
    );
    expect(mockNotificationDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        notificationId: { in: ['n1'] },
        userId: 'u1',
        deletedAt: null,
        readAt: null,
      },
      data: { readAt: expect.any(Date) },
    });
    expect(mockNotificationRead.createMany).toHaveBeenCalledWith({
      data: [
        { notificationId: 'n1', userId: 'u1', readAt: expect.any(Date) },
        { notificationId: 'n2', userId: 'u1', readAt: expect.any(Date) },
      ],
      skipDuplicates: true,
    });
  });

  it('soft-deletes only the caller delivery row for a scoped notification', async () => {
    mockNotifications.findFirst.mockResolvedValue({
      id: 'n1',
      recipientScoped: true,
    });

    await repository.deleteNotification('n1', 'org1', 'u1');

    expect(mockNotificationDelivery.updateMany).toHaveBeenCalledWith({
      where: { notificationId: 'n1', userId: 'u1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(mockNotificationRead.upsert).not.toHaveBeenCalled();
  });

  it('hides a legacy notification for one recipient through a delivery tombstone', async () => {
    mockNotifications.findFirst.mockResolvedValue({
      id: 'n1',
      recipientScoped: false,
    });

    await repository.deleteNotification('n1', 'org1', 'u1');

    expect(mockNotificationDelivery.upsert).toHaveBeenCalledWith({
      where: {
        notificationId_userId: { notificationId: 'n1', userId: 'u1' },
      },
      create: {
        notificationId: 'n1',
        userId: 'u1',
        deletedAt: expect.any(Date),
      },
      update: { deletedAt: expect.any(Date) },
    });
    expect(mockNotificationRead.upsert).not.toHaveBeenCalled();
  });
});

// In-memory Prisma delegate stand-in honoring the exact filters the repository
// builds, including staged NotificationDelivery and legacy NotificationRead.
describe('NotificationsRepository — mixed old/new backend semantics', () => {
  type LegacyRead = {
    id: string;
    notificationId: string;
    userId: string;
    readAt: Date;
    deletedAt?: Date | null;
  };
  type Delivery = {
    id: string;
    notificationId: string;
    userId: string;
    readAt: Date | null;
    deletedAt: Date | null;
  };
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
    recipientScoped: boolean;
    reads: LegacyRead[];
    deliveries: Delivery[];
  };

  const matchesWhere = (
    row: Row,
    where: any,
    field: 'rows' | 'reads' | 'deliveries' = 'rows'
  ): boolean => {
    if (!where) return true;
    if (Array.isArray(where.AND)) {
      return where.AND.every((clause: any) => matchesWhere(row, clause, field));
    }
    if (Array.isArray(where.OR)) {
      return where.OR.some((clause: any) => matchesWhere(row, clause, field));
    }
    for (const [key, value] of Object.entries(where)) {
      if (key === 'AND' || key === 'OR') continue;
      if (key === 'reads' || key === 'deliveries') {
        const relation =
          field === 'rows'
            ? key === 'reads'
              ? row.reads
              : row.deliveries
            : [];
        const filter = value as any;
        if (filter?.some) {
          const some = filter.some;
          const hit = relation.some((candidate) =>
            matchesWhere(
              {
                ...row,
                id: candidate.id,
                userId: candidate.userId,
                readAt: candidate.readAt,
                deletedAt: candidate.deletedAt,
              } as any,
              some,
              key === 'reads' ? 'reads' : 'deliveries'
            )
          );
          if (!hit) return false;
        }
        if (filter?.none) {
          const none = filter.none;
          const hit = relation.some((candidate) =>
            matchesWhere(
              {
                ...row,
                id: candidate.id,
                userId: candidate.userId,
                readAt: candidate.readAt,
                deletedAt: candidate.deletedAt,
              } as any,
              none,
              key === 'reads' ? 'reads' : 'deliveries'
            )
          );
          if (hit) return false;
        }
        continue;
      }
      if (key === 'notification') {
        if (!matchesWhere(row, value, field)) return false;
        continue;
      }
      if (value && typeof value === 'object' && !(value instanceof Date)) {
        if ('in' in (value as any)) {
          if (!(value as any).in.includes((row as any)[key])) return false;
          continue;
        }
        if ('not' in (value as any)) {
          if ((row as any)[key] === (value as any).not) return false;
          continue;
        }
      }
      if ((row as any)[key] !== value) return false;
    }
    return true;
  };

  const makeStore = () => {
    const rows: Row[] = [];
    const createRead = (data: any): LegacyRead => ({
      id: data.id ?? `nr-${Math.random()}`,
      notificationId: data.notificationId,
      userId: data.userId,
      readAt: data.readAt ?? new Date(),
      deletedAt: data.deletedAt ?? null,
    });
    const createDelivery = (data: any): Delivery => ({
      id: data.id ?? `nd-${Math.random()}`,
      notificationId: data.notificationId,
      userId: data.userId,
      readAt: data.readAt ?? null,
      deletedAt: data.deletedAt ?? null,
    });

    const notificationRead = {
      findMany: vi.fn(async ({ where }: any) =>
        rows.flatMap((r) => r.reads).filter((read) => {
          const owner = rows.find((r) => r.id === read.notificationId)!;
          if (where.notificationId?.in && !where.notificationId.in.includes(read.notificationId)) return false;
          return matchesWhere({ ...owner, ...read } as any, where);
        })
      ),
      createMany: vi.fn(async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const item of data) {
          const row = rows.find((r) => r.id === item.notificationId);
          if (!row) continue;
          if (skipDuplicates && row.reads.some((r) => r.userId === item.userId)) continue;
          row.reads.push(createRead(item));
          count++;
        }
        return { count };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows) {
          for (const read of row.reads) {
            if (
              matchesWhere({ ...row, ...read } as any, where) ||
              matchesWhere(
                {
                  id: read.id,
                  notificationId: read.notificationId,
                  userId: read.userId,
                  readAt: read.readAt,
                  deletedAt: read.deletedAt,
                } as any,
                where
              )
            ) {
              Object.assign(read, data);
              count++;
            }
          }
        }
        return { count };
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const { notificationId, userId } = where.notificationId_userId;
        const row = rows.find((r) => r.id === notificationId);
        if (!row) throw new Error('notification missing');
        const existing = row.reads.find((r) => r.userId === userId);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = createRead(create);
        row.reads.push(created);
        return created;
      }),
    };

    const notificationDelivery = {
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows) {
          for (const delivery of row.deliveries) {
            if (
              matchesWhere(
                {
                  id: delivery.id,
                  notificationId: delivery.notificationId,
                  userId: delivery.userId,
                  readAt: delivery.readAt,
                  deletedAt: delivery.deletedAt,
                } as any,
                where
              )
            ) {
              Object.assign(delivery, data);
              count++;
            }
          }
        }
        return { count };
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const { notificationId, userId } = where.notificationId_userId;
        const row = rows.find((r) => r.id === notificationId);
        if (!row) throw new Error('notification missing');
        const existing = row.deliveries.find((d) => d.userId === userId);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = createDelivery(create);
        row.deliveries.push(created);
        return created;
      }),
    };

    const notifications = {
      create: vi.fn(async ({ data }: any) => {
        const { deliveries, ...rest } = data;
        const row: Row = {
          id: `notif-${rows.length + 1}`,
          title: null,
          link: null,
          metadata: null,
          createdAt: new Date(),
          deletedAt: null,
          recipientScoped: false,
          ...rest,
          reads: [],
          deliveries: (deliveries?.create ?? []).map((d: any) =>
            createDelivery({ ...d, notificationId: `notif-${rows.length + 1}` })
          ),
        };
        rows.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where, skip = 0, take = 100, select }: any) => {
        const matched = rows
          .filter((row) => matchesWhere(row, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(skip, skip + take);
        return matched.map((row) => {
          const projected: any = { ...row };
          if (select?.reads) {
            projected.reads = row.reads.filter((r) =>
              matchesWhere({ ...row, ...r } as any, select.reads.where)
            );
          }
          if (select?.deliveries) {
            projected.deliveries = row.deliveries.filter((d) =>
              matchesWhere({ ...row, ...d } as any, select.deliveries.where)
            );
          }
          return projected;
        });
      }),
      count: vi.fn(async ({ where }: any) => rows.filter((row) => matchesWhere(row, where)).length),
      findFirst: vi.fn(async ({ where }: any) => rows.find((row) => matchesWhere(row, where)) ?? null),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const hit = rows.filter((row) => matchesWhere(row, where));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      }),
    };

    return { rows, notifications, notificationRead, notificationDelivery };
  };

  const makeRepository = (store: ReturnType<typeof makeStore>) =>
    new NotificationsRepository(
      { model: { notifications: store.notifications } } as any,
      { model: { notificationRead: store.notificationRead } } as any,
      { model: {} } as any,
      { model: { notificationDelivery: store.notificationDelivery } } as any
    );

  it('new writer -> old reader: head create writes no NotificationRead rows, so a base reader counts it unread', async () => {
    const store = makeStore();
    const repository = makeRepository(store);

    await repository.createNotification({
      organizationId: 'org-1',
      type: 'post_published',
      content: 'Published',
      recipientUserIds: ['u1'],
    });

    // Base getUnreadCount predicate: reads.none { userId }.
    const oldUnread = store.notifications.count({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        reads: { none: { userId: 'u1' } },
      },
    });
    expect(await oldUnread).toBe(1);
    // Old reader list sees the row (legacy audience only).
    expect(await store.notifications.count({ where: { organizationId: 'org-1' } })).toBe(1);
  });

  it('new writer -> old reader -> new reader: old mark-read marker is honored by head reads', async () => {
    const store = makeStore();
    const repository = makeRepository(store);

    await repository.createNotification({
      organizationId: 'org-1',
      type: 'announcements',
      content: 'Hello',
      recipientUserIds: ['u1'],
    });
    const row = store.rows[0];

    // Old reader marks it read by writing NotificationRead.
    await store.notificationRead.upsert({
      where: { notificationId_userId: { notificationId: row.id, userId: 'u1' } },
      create: { notificationId: row.id, userId: 'u1', readAt: new Date() },
      update: { readAt: new Date() },
    });

    expect(await repository.getUnreadCount('org-1', 'u1')).toBe(0);
    const list = await repository.getNotifications('org-1', 'u1');
    expect(list.notifications).toHaveLength(1);
    expect(list.notifications[0].readAt).toBeInstanceOf(Date);
  });

  it('old writer -> new reader: a base-written notification with no deliveries is visible and unread', async () => {
    const store = makeStore();
    const repository = makeRepository(store);

    // Base writer inserts Notifications only (recipientScoped defaults false).
    store.rows.push({
      id: 'legacy-1',
      organizationId: 'org-1',
      targetUserId: null,
      type: 'announcements',
      title: 'Legacy',
      content: 'Written by a base replica',
      link: null,
      metadata: null,
      createdAt: new Date(),
      deletedAt: null,
      recipientScoped: false,
      reads: [],
      deliveries: [],
    });

    expect(await repository.getUnreadCount('org-1', 'u1')).toBe(1);
    const list = await repository.getNotifications('org-1', 'u1');
    expect(list.notifications.map((n) => n.id)).toEqual(['legacy-1']);
    expect(list.notifications[0].readAt).toBeNull();

    // Head mark-read records both the legacy marker and is visible in head reads.
    await repository.markAsRead('legacy-1', 'u1', 'org-1');
    expect(await repository.getUnreadCount('org-1', 'u1')).toBe(0);
    expect(store.rows[0].reads[0].readAt).toBeInstanceOf(Date);
  });

  it('old writer -> new reader: reading by another member does not hide it from the caller', async () => {
    const store = makeStore();
    const repository = makeRepository(store);
    store.rows.push({
      id: 'legacy-1',
      organizationId: 'org-1',
      targetUserId: null,
      type: 'announcements',
      title: 'Legacy',
      content: 'Shared',
      link: null,
      metadata: null,
      createdAt: new Date(),
      deletedAt: null,
      recipientScoped: false,
      reads: [
        {
          id: 'r1',
          notificationId: 'legacy-1',
          userId: 'other-user',
          readAt: new Date(),
          deletedAt: null,
        },
      ],
      deliveries: [],
    });

    expect(await repository.getUnreadCount('org-1', 'u1')).toBe(1);
    const list = await repository.getNotifications('org-1', 'u1');
    expect(list.notifications).toHaveLength(1);
    expect(list.notifications[0].readAt).toBeNull();

    // Deleting for u1 hides only u1, not other-user.
    await repository.deleteNotification('legacy-1', 'org-1', 'u1');
    expect((await repository.getNotifications('org-1', 'u1')).notifications).toHaveLength(0);
    expect((await repository.getNotifications('org-1', 'other-user')).notifications).toHaveLength(1);
  });

  it('recipient-scoped rows remain scoped to their delivery recipients only', async () => {
    const store = makeStore();
    const repository = makeRepository(store);

    await repository.createNotification({
      organizationId: 'org-1',
      targetUserId: 'uploader',
      recipientUserIds: ['uploader'],
      type: 'media',
      title: 'Files were added to your media library',
      content: 'Saved',
    });

    expect((await repository.getNotifications('org-1', 'uploader')).notifications).toHaveLength(1);
    expect((await repository.getNotifications('org-1', 'teammate')).notifications).toHaveLength(0);
    expect(await repository.getUnreadCount('org-1', 'uploader')).toBe(1);
    expect(await repository.getUnreadCount('org-1', 'teammate')).toBe(0);

    // Head mark-all updates the delivery row and the legacy marker for old replicas.
    await repository.markAllAsRead('org-1', 'uploader');
    expect(await repository.getUnreadCount('org-1', 'uploader')).toBe(0);
    expect(store.rows[0].deliveries[0].readAt).toBeInstanceOf(Date);
    expect(store.rows[0].reads[0].readAt).toBeInstanceOf(Date);
  });
});
