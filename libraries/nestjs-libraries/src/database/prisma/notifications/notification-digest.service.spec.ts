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

  const future = () => new Date(Date.now() + 60_000);
  const past = () => new Date(Date.now() - 60_000);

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

  it('claims unclaimed rows with a fresh delivery id, claim token, and lease', async () => {
    model.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 2 });
    model.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-new', deliveryClaimToken: 'claim-1' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toEqual([
      { id: 'q-1', deliveryId: 'delivery-new', deliveryClaimToken: 'claim-1' },
    ]);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1', deliveryId: null },
      data: {
        deliveryId: expect.any(String),
        deliveryClaimToken: 'claim-1',
        deliveryLeaseUntil: expect.any(Date),
      },
    });
    const deliveryId = model.updateMany.mock.calls[0][0].data.deliveryId;
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId,
        deliveryClaimToken: 'claim-1',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  });

  it('returns the caller\u2019s own active in-progress batch without claiming again', async () => {
    model.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'claim-1',
      deliveryLeaseUntil: future(),
    });
    model.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toEqual([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    ]);
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId: 'delivery-1',
        deliveryClaimToken: 'claim-1',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(model.updateMany).not.toHaveBeenCalled();
  });

  it('returns an empty batch when another caller owns the active claim', async () => {
    model.findFirst.mockResolvedValue({
      deliveryId: 'winner-delivery',
      deliveryClaimToken: 'winner-claim',
      deliveryLeaseUntil: future(),
    });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
    expect(model.updateMany).not.toHaveBeenCalled();
  });

  it('does not return the winner\u2019s batch when a concurrent caller loses the row claim', async () => {
    model.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1', deliveryId: null },
      data: {
        deliveryId: expect.any(String),
        deliveryClaimToken: 'loser-claim',
        deliveryLeaseUntil: expect.any(Date),
      },
    });
  });

  it('takes over an expired claim with the same delivery id and a fresh lease', async () => {
    model.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'old-claim',
      deliveryLeaseUntil: past(),
    });
    model.updateMany.mockResolvedValue({ count: 1 });
    model.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'takeover-claim' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'takeover-claim');

    expect(rows).toEqual([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'takeover-claim' },
    ]);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId: 'delivery-1',
        OR: [
          { deliveryLeaseUntil: null },
          { deliveryLeaseUntil: { lte: expect.any(Date) } },
        ],
      },
      data: {
        deliveryClaimToken: 'takeover-claim',
        deliveryLeaseUntil: expect.any(Date),
      },
    });
    expect(model.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId: 'delivery-1',
        deliveryClaimToken: 'takeover-claim',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  });

  it('treats a released or legacy unleased in-progress batch as abandonable', async () => {
    model.findFirst.mockResolvedValue({
      deliveryId: 'delivery-legacy',
      deliveryClaimToken: null,
      deliveryLeaseUntil: null,
    });
    model.updateMany.mockResolvedValue({ count: 1 });
    model.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-legacy', deliveryClaimToken: 'claim-1' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toHaveLength(1);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId: 'delivery-legacy',
        OR: [
          { deliveryLeaseUntil: null },
          { deliveryLeaseUntil: { lte: expect.any(Date) } },
        ],
      },
      data: {
        deliveryClaimToken: 'claim-1',
        deliveryLeaseUntil: expect.any(Date),
      },
    });
  });

  it('returns an empty batch when it loses the abandoned-claim takeover race', async () => {
    model.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'old-claim',
      deliveryLeaseUntil: past(),
    });
    model.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('returns an empty batch when there is nothing to claim', async () => {
    model.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('marks a delivery as enqueued only for the current claim owner', async () => {
    await service.markDeliveryEnqueued('delivery-1', 'claim-1');

    expect(model.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
      data: { deliveryEnqueuedAt: expect.any(Date) },
    });
  });

  it('deletes exactly the claimed delivery owned by the caller', async () => {
    await service.deleteByDeliveryId('delivery-1', 'claim-1');

    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    });
  });

  it('releases a failed or skipped claim while keeping its delivery id', async () => {
    await service.releaseDeliveryClaim('delivery-1', 'claim-1');

    expect(model.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
      data: { deliveryClaimToken: null, deliveryLeaseUntil: null },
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
