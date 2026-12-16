import { describe, expect, it, vi } from 'vitest';
import { SubscriptionRepository } from './subscription.repository';

function makeRepository(options: {
  usedCode?: unknown;
  tombstone?: unknown;
  transactionTx?: any;
}) {
  const usedCodesFindFirst = vi.fn().mockResolvedValue(options.usedCode ?? null);
  const tombstoneFindUnique = vi
    .fn()
    .mockResolvedValue(options.tombstone ?? null);
  const prisma = {
    redeemedLifetimeCode: { findUnique: tombstoneFindUnique },
    $transaction: vi.fn(async (cb: any) => cb(options.transactionTx)),
  } as any;
  const repository = new SubscriptionRepository(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {
      model: { usedCodes: { findFirst: usedCodesFindFirst } },
    } as any,
    prisma,
  );
  return { repository, usedCodesFindFirst, tombstoneFindUnique, prisma };
}

describe('SubscriptionRepository lifetime code tombstones', () => {
  it('returns the tombstone when the UsedCodes row is gone', async () => {
    const tombstone = { code: 'kept', createdAt: new Date() };
    const { repository, tombstoneFindUnique } = makeRepository({ tombstone });

    await expect(repository.getCode('kept')).resolves.toEqual(tombstone);
    expect(tombstoneFindUnique).toHaveBeenCalledWith({ where: { code: 'kept' } });
  });

  it('returns null when neither table has the code', async () => {
    const { repository } = makeRepository({});

    await expect(repository.getCode('unknown')).resolves.toBeNull();
  });

  it('returns false and grants nothing when the tombstone insert hits P2002', async () => {
    const subscriptionUpsert = vi.fn();
    const usedCodeCreate = vi.fn();
    const { repository } = makeRepository({
      transactionTx: {
        redeemedLifetimeCode: {
          create: vi.fn().mockRejectedValue({
            code: 'P2002',
            meta: { target: ['code'] },
          }),
        },
        usedCodes: { create: usedCodeCreate },
        subscription: { upsert: subscriptionUpsert },
        organization: { update: vi.fn() },
      },
    });

    await expect(
      repository.createOrUpdateSubscription(
        false,
        'identifier',
        'customer',
        10,
        'AGENCY',
        'MONTHLY',
        null,
        'already-used',
        { id: 'org-1' },
        'manual',
      ),
    ).resolves.toBe(false);

    expect(usedCodeCreate).not.toHaveBeenCalled();
    expect(subscriptionUpsert).not.toHaveBeenCalled();
  });

  it('records the tombstone before the per-org UsedCodes row on a fresh redemption', async () => {
    const calls: string[] = [];
    const tombstoneCreate = vi.fn(async () => {
      calls.push('redeemedLifetimeCode.create');
      return { code: 'fresh' };
    });
    const usedCodeCreate = vi.fn(async () => {
      calls.push('usedCodes.create');
      return { code: 'fresh', orgId: 'org-1' };
    });
    const { repository } = makeRepository({
      transactionTx: {
        redeemedLifetimeCode: { create: tombstoneCreate },
        usedCodes: { create: usedCodeCreate },
        subscription: { upsert: vi.fn().mockResolvedValue({}) },
        organization: { update: vi.fn().mockResolvedValue({}) },
      },
    });

    await repository.createOrUpdateSubscription(
      false,
      'identifier',
      'customer',
      10,
      'AGENCY',
      'MONTHLY',
      null,
      'fresh',
      { id: 'org-1' },
      'manual',
    );

    expect(tombstoneCreate).toHaveBeenCalledWith({ data: { code: 'fresh' } });
    expect(usedCodeCreate).toHaveBeenCalledWith({
      data: { code: 'fresh', orgId: 'org-1' },
    });
    expect(calls).toEqual([
      'redeemedLifetimeCode.create',
      'usedCodes.create',
    ]);
  });
});
