import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotificationDigestService } from './notification-digest.service';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

describe('NotificationDigestService delivery claims', () => {
  let model: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  let service: NotificationDigestService;

  beforeEach(() => {
    model = {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    service = new NotificationDigestService({
      model: { notificationDigestQueue: model },
    } as unknown as PrismaRepository<'notificationDigestQueue'>);
  });

  it('returns the in-progress batch without claiming queued rows again', async () => {
    model.findFirst.mockResolvedValue({ deliveryId: 'delivery-1' });
    model.findMany.mockResolvedValue([{ id: 'q-1', deliveryId: 'delivery-1' }]);

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([{ id: 'q-1', deliveryId: 'delivery-1' }]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1', deliveryId: 'delivery-1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(model.updateMany).not.toHaveBeenCalled();
  });

  it('claims unclaimed rows with a fresh delivery id', async () => {
    model.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ deliveryId: 'delivery-new' });
    model.findMany.mockResolvedValue([{ id: 'q-1', deliveryId: 'delivery-new' }]);

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([{ id: 'q-1', deliveryId: 'delivery-new' }]);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1', deliveryId: null },
      data: { deliveryId: expect.any(String) },
    });
  });

  it('returns the winning batch when a concurrent drain claimed first', async () => {
    model.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ deliveryId: 'winner-delivery' });
    model.findMany.mockResolvedValue([{ id: 'q-1', deliveryId: 'winner-delivery' }]);

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([{ id: 'q-1', deliveryId: 'winner-delivery' }]);
  });

  it('returns an empty batch when there is nothing to claim', async () => {
    model.findFirst.mockResolvedValue(null);

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([]);
  });

  it('marks a delivery as enqueued', async () => {
    await service.markDeliveryEnqueued('delivery-1');

    expect(model.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1' },
      data: { deliveryEnqueuedAt: expect.any(Date) },
    });
  });

  it('deletes exactly the claimed delivery', async () => {
    await service.deleteByDeliveryId('delivery-1');

    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1' },
    });
  });

  describe('getOrganizationIdsForUser', () => {
    it('only returns queued organizations where the user is still an active member', async () => {
      model.findMany.mockResolvedValue([{ organizationId: 'org-1' }]);

      const result = await service.getOrganizationIdsForUser('user-1');

      expect(result).toEqual(['org-1']);
      expect(model.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-1',
            organization: {
              users: {
                some: {
                  userId: 'user-1',
                  disabled: false,
                  user: { activated: true },
                },
              },
            },
          },
          distinct: ['organizationId'],
          select: { organizationId: true },
        })
      );
    });

    it('returns no organizations when the user has no matching active membership', async () => {
      model.findMany.mockResolvedValue([]);

      await expect(service.getOrganizationIdsForUser('user-1')).resolves.toEqual([]);
    });
  });
});
