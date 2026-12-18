import { describe, expect, it, vi } from 'vitest';
import { BackfillService } from './backfill.service';

type NotificationRow = {
  id: string;
  organizationId: string;
  targetUserId: string | null;
  recipientScoped: boolean;
};

const makeDb = () => {
  const notifications: NotificationRow[] = [];
  const deliveries: any[] = [];
  const memberships: { organizationId: string; userId: string }[] = [];
  const users: { id: string }[] = [];
  const legacyReads: {
    notificationId: string;
    userId: string;
    readAt: Date | null;
    deletedAt: Date | null;
  }[] = [];

  const matchNotification = (row: NotificationRow, where: any) => {
    if (where.id?.gt && row.id <= where.id.gt) return false;
    if (
      where.recipientScoped !== undefined &&
      row.recipientScoped !== where.recipientScoped
    ) {
      return false;
    }
    if (!where.OR) return true;
    return where.OR.some((clause: any) => {
      if (clause.recipientScoped !== undefined) {
        return row.recipientScoped === clause.recipientScoped;
      }
      if (clause.deliveries?.none) {
        return !deliveries.some((delivery) => delivery.notificationId === row.id);
      }
      return false;
    });
  };

  const db = {
    notifications: {
      findMany: vi.fn(async ({ where, take }: any) =>
        notifications
          .filter((row) => matchNotification(row, where))
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, take)
      ),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const ids: string[] = where.id.in;
        let count = 0;
        for (const row of notifications) {
          if (ids.includes(row.id)) {
            Object.assign(row, data);
            count++;
          }
        }
        return { count };
      }),
    },
    userOrganization: {
      findMany: vi.fn(async ({ where }: any) =>
        memberships.filter((m) => where.organizationId.in.includes(m.organizationId))
      ),
    },
    user: {
      findMany: vi.fn(async ({ where }: any) =>
        users.filter((user) => where.id.in.includes(user.id))
      ),
    },
    notificationRead: {
      findMany: vi.fn(async ({ where }: any) =>
        legacyReads.filter((r) => where.notificationId.in.includes(r.notificationId))
      ),
    },
    notificationDelivery: {
      createMany: vi.fn(async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const item of data) {
          if (
            skipDuplicates &&
            deliveries.some(
              (d) =>
                d.notificationId === item.notificationId &&
                d.userId === item.userId
            )
          ) {
            continue;
          }
          deliveries.push(item);
          count++;
        }
        return { count };
      }),
    },
  };
  return { db, notifications, deliveries, memberships, users, legacyReads };
};

describe('BackfillService — notification delivery reconciliation', () => {
  it('materializes legacy rows, preserves read/delete state, and is repeatable', async () => {
    const { db, notifications, deliveries, memberships, users, legacyReads } = makeDb();
    const service = new BackfillService({} as never, {} as never);
    const run = () => (service as any).backfillNotificationDeliveries(db as any);

    memberships.push(
      { organizationId: 'org-1', userId: 'u1' },
      { organizationId: 'org-1', userId: 'u2' }
    );
    users.push({ id: 'u1' }, { id: 'u2' });
    notifications.push(
      {
        id: 'n-org',
        organizationId: 'org-1',
        targetUserId: null,
        recipientScoped: false,
      },
      {
        id: 'n-target',
        organizationId: 'org-1',
        targetUserId: 'u2',
        recipientScoped: false,
      }
    );
    const readAt = new Date('2026-01-01T00:00:00Z');
    const deletedAt = new Date('2026-01-02T00:00:00Z');
    legacyReads.push(
      { notificationId: 'n-org', userId: 'u1', readAt, deletedAt: null },
      // Head per-user delete on a legacy row is preserved as a delivery tombstone.
      { notificationId: 'n-target', userId: 'u2', readAt, deletedAt }
    );

    await run();

    expect(
      deliveries.map((d) => [
        d.notificationId,
        d.userId,
        d.readAt ?? null,
        d.deletedAt ?? null,
      ])
    ).toEqual([
      ['n-org', 'u1', readAt, null],
      ['n-org', 'u2', null, null],
      ['n-target', 'u2', readAt, deletedAt],
    ]);
    expect(notifications.every((n) => n.recipientScoped)).toBe(true);

    // A second boot does not re-scan or duplicate the converged rows.
    db.notificationDelivery.createMany.mockClear();
    db.notifications.updateMany.mockClear();
    await run();
    expect(db.notificationDelivery.createMany).not.toHaveBeenCalled();
    expect(db.notifications.updateMany).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(3);
  });

  it('reconciles rows written by an old replica after an earlier reconciliation', async () => {
    const { db, notifications, deliveries, memberships, users } = makeDb();
    const service = new BackfillService({} as never, {} as never);
    const run = () => (service as any).backfillNotificationDeliveries(db as any);

    memberships.push({ organizationId: 'org-1', userId: 'u1' });
    users.push({ id: 'u1' });
    notifications.push({
      id: 'n1',
      organizationId: 'org-1',
      targetUserId: null,
      recipientScoped: true,
    });
    deliveries.push({
      notificationId: 'n1',
      userId: 'u1',
      readAt: null,
      deletedAt: null,
    });
    // Old writer creates a notification after the first boot.
    notifications.push({
      id: 'n2',
      organizationId: 'org-1',
      targetUserId: null,
      recipientScoped: false,
    });

    await run();

    expect(deliveries.map((d) => [d.notificationId, d.userId])).toEqual([
      ['n1', 'u1'],
      ['n2', 'u1'],
    ]);
    expect(notifications.find((n) => n.id === 'n2')?.recipientScoped).toBe(true);
  });

  it('never re-expands a recipient-scoped row whose deliveries were all removed', async () => {
    const { db, notifications, deliveries, memberships, users } = makeDb();
    const service = new BackfillService({} as never, {} as never);
    const run = () => (service as any).backfillNotificationDeliveries(db as any);

    memberships.push(
      { organizationId: 'org-1', userId: 'u1' },
      { organizationId: 'org-1', userId: 'u2' }
    );
    users.push({ id: 'u1' }, { id: 'u2' });
    // A scoped admin notice whose sole recipient was deleted (delivery cascade).
    notifications.push({
      id: 'n-scoped',
      organizationId: 'org-1',
      targetUserId: null,
      recipientScoped: true,
    });

    await run();

    expect(deliveries).toEqual([]);
    expect(db.notificationDelivery.createMany).not.toHaveBeenCalled();
    expect(notifications[0].recipientScoped).toBe(true);
  });

  it('skips a deleted target user and still reconciles the rest of the batch', async () => {
    const { db, notifications, deliveries, memberships, users } = makeDb();
    const service = new BackfillService({} as never, {} as never);
    const run = () => (service as any).backfillNotificationDeliveries(db as any);

    memberships.push({ organizationId: 'org-1', userId: 'u1' });
    users.push({ id: 'u1' });
    notifications.push(
      {
        id: 'n-stale-target',
        organizationId: 'org-1',
        targetUserId: 'deleted-user',
        recipientScoped: false,
      },
      {
        id: 'n-normal',
        organizationId: 'org-1',
        targetUserId: null,
        recipientScoped: false,
      }
    );

    await expect(run()).resolves.toBeUndefined();

    expect(deliveries.map((d) => [d.notificationId, d.userId])).toEqual([
      ['n-normal', 'u1'],
    ]);
    expect(notifications.every((n) => n.recipientScoped)).toBe(true);
    // The stale targeted row stops matching the legacy predicate on later boots.
    db.notifications.findMany.mockClear();
    db.notificationDelivery.createMany.mockClear();
    await run();
    expect(db.notifications.findMany).toHaveBeenCalledTimes(1);
    expect(db.notificationDelivery.createMany).not.toHaveBeenCalled();
  });
});
