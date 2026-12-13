import { describe, expect, it, vi } from 'vitest';
import { NotificationsRepository } from './notifications.repository';

const makeRepository = () => {
  const notifications = {
    count: vi.fn().mockResolvedValue(0),
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    create: vi.fn().mockResolvedValue({ id: 'notification-1' }),
  };
  const repository = new NotificationsRepository(
    { model: { notifications } } as never,
    { model: { notificationRead: {} } } as never,
    { model: { user: {} } } as never
  );
  return { repository, notifications };
};

const audience = (userId: string) => ({
  OR: [{ targetUserId: null }, { targetUserId: userId }],
});

describe('NotificationsRepository targeted rows', () => {
  it('stores the optional target user on create', async () => {
    const { repository, notifications } = makeRepository();

    await repository.createNotification({
      organizationId: 'org-1',
      targetUserId: 'user-1',
      type: 'media',
      content: 'Exported 1 file',
    });

    expect(notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org-1',
        targetUserId: 'user-1',
      }),
    });
  });

  it('counts only org-wide rows plus the caller’s targeted rows', async () => {
    const { repository, notifications } = makeRepository();

    await repository.getUnreadCount('org-1', 'user-1');

    expect(notifications.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId: 'org-1',
        ...audience('user-1'),
      }),
    });
  });

  it('lists only org-wide rows plus the caller’s targeted rows', async () => {
    const { repository, notifications } = makeRepository();

    await repository.getNotifications('org-1', 'user-1');

    expect(notifications.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          ...audience('user-1'),
        }),
      })
    );
  });

  it('marks all only org-wide rows plus the caller’s targeted rows', async () => {
    const { repository, notifications } = makeRepository();

    await repository.markAllAsRead('org-1', 'user-1');

    expect(notifications.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId: 'org-1',
        ...audience('user-1'),
      }),
      select: { id: true },
    });
  });

  it('hides targeted rows from the organization-wide feed', async () => {
    const { repository, notifications } = makeRepository();

    await repository.getNotificationsPaginated('org-1', '', 0);

    expect(notifications.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          targetUserId: null,
        }),
        select: expect.objectContaining({
          reads: expect.objectContaining({ where: { userId: '' } }),
        }),
      })
    );
  });

  it('refuses to mark another member’s targeted row read', async () => {
    const { repository, notifications } = makeRepository();

    await repository.markAsRead('notif-1', 'user-1', 'org-1');

    expect(notifications.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'notif-1',
        organizationId: 'org-1',
        ...audience('user-1'),
      }),
      select: { id: true },
    });
  });

  it('does not let another member delete a targeted row', async () => {
    const { repository, notifications } = makeRepository();

    await repository.deleteNotification('notification-1', 'org-1', 'user-2');

    expect(notifications.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'notification-1',
        organizationId: 'org-1',
        ...audience('user-2'),
      }),
      data: { deletedAt: expect.any(Date) },
    });
  });
});
