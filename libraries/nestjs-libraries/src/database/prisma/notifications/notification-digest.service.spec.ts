import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS,
  DIGEST_DELIVERY_CLAIM_LEASE_MS,
  NotificationDigestService,
} from './notification-digest.service';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

describe('NotificationDigestService delivery claims', () => {
  let model: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  let deliveryModel: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    createMany: ReturnType<typeof vi.fn>;
  };
  let transaction: ReturnType<typeof vi.fn>;
  let service: NotificationDigestService;

  const future = () => new Date(Date.now() + 60_000);
  const past = () => new Date(Date.now() - 60_000);

  const queuedRow = (deliveryId: string, claimToken: string) => ({
    id: 'q-1',
    userId: 'user-1',
    organizationId: 'org-1',
    title: 'T1',
    message: 'M1',
    html: null,
    category: 'comments',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    deliveryId,
    deliveryEnqueuedAt: null,
    deliveryClaimToken: claimToken,
    deliveryLeaseUntil: future(),
  });

  beforeEach(() => {
    model = {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    deliveryModel = {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    const client = {
      notificationDigestQueue: model,
      notificationDigestDelivery: deliveryModel,
    };
    transaction = vi.fn(async (fn: (tx: typeof client) => Promise<unknown>) =>
      fn(client)
    );
    service = new NotificationDigestService({
      model: { ...client, $transaction: transaction },
    } as unknown as PrismaRepository<'notificationDigestQueue'>);
  });

  it('claims unclaimed rows by staging them out of the legacy queue table', async () => {
    deliveryModel.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 1 });
    model.findMany.mockResolvedValue([queuedRow(null as any, null as any)]);
    model.deleteMany.mockResolvedValue({ count: 1 });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'q-1',
      deliveryClaimToken: 'claim-1',
      deliveryLeaseUntil: expect.any(Date),
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deliveryModel.findFirst).toHaveBeenCalledWith({
      where: { userId: 'user-1', organizationId: 'org-1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        deliveryId: true,
        deliveryClaimToken: true,
        deliveryLeaseUntil: true,
      },
    });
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
    expect(deliveryModel.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          id: 'q-1',
          userId: 'user-1',
          organizationId: 'org-1',
          title: 'T1',
          message: 'M1',
          category: 'comments',
          deliveryId,
          deliveryEnqueuedAt: null,
          deliveryClaimToken: 'claim-1',
          deliveryLeaseUntil: expect.any(Date),
        }),
      ],
    });
    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { deliveryId, deliveryClaimToken: 'claim-1' },
    });
    expect(rows[0].deliveryId).toBe(deliveryId);
  });

  it('returns the caller\u2019s own active in-progress batch without claiming again', async () => {
    deliveryModel.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'claim-1',
      deliveryLeaseUntil: future(),
    });
    deliveryModel.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toEqual([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    ]);
    expect(deliveryModel.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        organizationId: 'org-1',
        deliveryId: 'delivery-1',
        deliveryClaimToken: 'claim-1',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(deliveryModel.updateMany).not.toHaveBeenCalled();
    expect(model.updateMany).not.toHaveBeenCalled();
  });

  it('returns an empty batch when another caller owns the active claim', async () => {
    deliveryModel.findFirst.mockResolvedValue({
      deliveryId: 'winner-delivery',
      deliveryClaimToken: 'winner-claim',
      deliveryLeaseUntil: future(),
    });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(deliveryModel.findMany).not.toHaveBeenCalled();
    expect(deliveryModel.updateMany).not.toHaveBeenCalled();
  });

  it('does not return the winner\u2019s batch when a concurrent caller loses the row claim', async () => {
    deliveryModel.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
    expect(deliveryModel.createMany).not.toHaveBeenCalled();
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
    deliveryModel.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'old-claim',
      deliveryLeaseUntil: past(),
    });
    deliveryModel.updateMany.mockResolvedValue({ count: 1 });
    deliveryModel.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'takeover-claim' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'takeover-claim');

    expect(rows).toEqual([
      { id: 'q-1', deliveryId: 'delivery-1', deliveryClaimToken: 'takeover-claim' },
    ]);
    expect(deliveryModel.updateMany).toHaveBeenCalledWith({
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
    expect(deliveryModel.findMany).toHaveBeenCalledWith({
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
    deliveryModel.findFirst.mockResolvedValue({
      deliveryId: 'delivery-legacy',
      deliveryClaimToken: null,
      deliveryLeaseUntil: null,
    });
    deliveryModel.updateMany.mockResolvedValue({ count: 1 });
    deliveryModel.findMany.mockResolvedValue([
      { id: 'q-1', deliveryId: 'delivery-legacy', deliveryClaimToken: 'claim-1' },
    ]);

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'claim-1');

    expect(rows).toHaveLength(1);
    expect(deliveryModel.updateMany).toHaveBeenCalledWith({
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
    deliveryModel.findFirst.mockResolvedValue({
      deliveryId: 'delivery-1',
      deliveryClaimToken: 'old-claim',
      deliveryLeaseUntil: past(),
    });
    deliveryModel.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1', 'loser-claim');

    expect(rows).toEqual([]);
    expect(deliveryModel.findMany).not.toHaveBeenCalled();
  });

  it('returns an empty batch when there is nothing to claim', async () => {
    deliveryModel.findFirst.mockResolvedValue(null);
    model.updateMany.mockResolvedValue({ count: 0 });

    const rows = await service.claimPendingForUser('user-1', 'org-1');

    expect(rows).toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('marks a delivery as enqueued only for the current claim owner', async () => {
    await service.markDeliveryEnqueued('delivery-1', 'claim-1');

    expect(deliveryModel.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
      data: { deliveryEnqueuedAt: expect.any(Date) },
    });
  });

  it('deletes exactly the claimed delivery owned by the caller', async () => {
    await service.deleteByDeliveryId('delivery-1', 'claim-1');

    expect(deliveryModel.deleteMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
    });
  });

  it('releases a failed or skipped claim while keeping its delivery id', async () => {
    await service.releaseDeliveryClaim('delivery-1', 'claim-1');

    expect(deliveryModel.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
      data: { deliveryClaimToken: null, deliveryLeaseUntil: null },
    });
  });

  it('renews only its own claim lease', async () => {
    deliveryModel.updateMany.mockResolvedValue({ count: 1 });
    const now = new Date('2026-01-01T00:00:00Z');

    const owned = await service.renewDeliveryClaim('delivery-1', 'claim-1', now);

    expect(owned).toBe(true);
    expect(deliveryModel.updateMany).toHaveBeenCalledWith({
      where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
      data: {
        deliveryLeaseUntil: new Date(now.getTime() + DIGEST_DELIVERY_CLAIM_LEASE_MS),
      },
    });
  });

  it('reports lost ownership when renewing a claim another caller took over', async () => {
    deliveryModel.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.renewDeliveryClaim('delivery-1', 'stale-claim')
    ).resolves.toBe(false);
  });

  it('heartbeats a claim lease while the send is in flight and stops after it settles', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      deliveryModel.updateMany.mockResolvedValue({ count: 1 });
      let resolveSend!: (value: string) => void;
      const send = new Promise<string>((resolve) => {
        resolveSend = resolve;
      });

      const pending = service.withDeliveryClaimLease(
        'delivery-1',
        'claim-1',
        () => send
      );

      await vi.advanceTimersByTimeAsync(DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS);
      expect(deliveryModel.updateMany).toHaveBeenCalledTimes(1);
      expect(deliveryModel.updateMany).toHaveBeenCalledWith({
        where: { deliveryId: 'delivery-1', deliveryClaimToken: 'claim-1' },
        data: {
          deliveryLeaseUntil: new Date(
            Date.now() + DIGEST_DELIVERY_CLAIM_LEASE_MS
          ),
        },
      });

      resolveSend('sent');
      await expect(pending).resolves.toBe('sent');
      await vi.advanceTimersByTimeAsync(DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS * 2);
      expect(deliveryModel.updateMany).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail the send when a heartbeat renewal throws', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      deliveryModel.updateMany.mockRejectedValue(new Error('db blip'));
      let resolveSend!: (value: string) => void;
      const send = new Promise<string>((resolve) => {
        resolveSend = resolve;
      });

      const pending = service.withDeliveryClaimLease(
        'delivery-1',
        'claim-1',
        () => send
      );
      await vi.advanceTimersByTimeAsync(DIGEST_DELIVERY_CLAIM_HEARTBEAT_MS);
      expect(deliveryModel.updateMany).toHaveBeenCalledTimes(1);

      resolveSend('sent');
      await expect(pending).resolves.toBe('sent');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('getOrganizationIdsForUser', () => {
    it('only returns queued or claimed organizations where the user is still an active member', async () => {
      model.findMany.mockResolvedValue([{ organizationId: 'org-1' }]);
      deliveryModel.findMany.mockResolvedValue([{ organizationId: 'org-2' }]);

      const result = await service.getOrganizationIdsForUser('user-1');

      expect(result).toEqual(['org-1', 'org-2']);
      const expectedWhere = {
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
      };
      expect(model.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expectedWhere,
          distinct: ['organizationId'],
          select: { organizationId: true },
        })
      );
      expect(deliveryModel.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expectedWhere,
          distinct: ['organizationId'],
          select: { organizationId: true },
        })
      );
    });

    it('returns no organizations when the user has no matching active membership', async () => {
      model.findMany.mockResolvedValue([]);
      deliveryModel.findMany.mockResolvedValue([]);

      await expect(service.getOrganizationIdsForUser('user-1')).resolves.toEqual([]);
    });
  });

  describe('delete paths', () => {
    it('deletes both unclaimed queue rows and staged claim rows for a user/organization', async () => {
      await service.deleteForUser('user-1', 'org-1');

      expect(model.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', organizationId: 'org-1' },
      });
      expect(deliveryModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', organizationId: 'org-1' },
      });
    });

    it('deletes both tables across organizations', async () => {
      await service.deleteForUserAcrossOrganizations('user-1');

      expect(model.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
      expect(deliveryModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
    });
  });
});
