import { describe, it, expect, vi } from 'vitest';
import { SubscriptionRepository } from './subscription.repository';

describe('SubscriptionRepository.recordCredit', () => {
  function build() {
    const create = vi.fn();
    const findFirst = vi.fn();
    const credits = {
      model: { credits: { create, findFirst } },
    };
    const repository = new SubscriptionRepository(
      {} as any,
      {} as any,
      {} as any,
      credits as any,
      {} as any,
      {} as any
    );
    return { repository, create, findFirst };
  }

  it('stores the job id so the (jobId, type) key can dedupe retries', async () => {
    const { repository, create } = build();
    create.mockResolvedValue({ id: 'credit-1' });

    await repository.recordCredit('org-1', 'video_export', 'job-1');

    expect(create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-1',
        credits: 1,
        type: 'video_export',
        jobId: 'job-1',
      },
    });
  });

  it('returns the existing credit instead of throwing on a duplicate job id', async () => {
    const { repository, create, findFirst } = build();
    create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));
    findFirst.mockResolvedValue({ id: 'credit-existing' });

    await expect(
      repository.recordCredit('org-1', 'video_export', 'job-1')
    ).resolves.toEqual({ id: 'credit-existing' });

    expect(findFirst).toHaveBeenCalledWith({
      where: { jobId: 'job-1', type: 'video_export' },
    });
  });

  it('rethrows a non-duplicate insert failure so the caller can retry', async () => {
    const { repository, create } = build();
    create.mockRejectedValue(Object.assign(new Error('connection lost'), { code: 'P1001' }));

    await expect(
      repository.recordCredit('org-1', 'video_export', 'job-1')
    ).rejects.toThrow('connection lost');
  });

  it('leaves non-job credits on the plain insert path', async () => {
    const { repository, create, findFirst } = build();
    create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));

    await expect(repository.recordCredit('org-1', 'video_export')).rejects.toThrow(
      'Unique constraint'
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('SubscriptionRepository.deleteSubscriptionByCustomerId', () => {
  function build() {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const repository = new SubscriptionRepository(
      { model: { subscription: { deleteMany } } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    return { repository, deleteMany };
  }

  it('leaves lifetime rows in place when a vendor customer is cancelled', async () => {
    const { repository, deleteMany } = build();

    await repository.deleteSubscriptionByCustomerId('cus_1', 'stripe');

    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        organization: { paymentId: 'cus_1', paymentProvider: 'stripe' },
        provider: 'stripe',
        isLifetime: false,
      },
    });
  });

  it('does not constrain the row provider when no provider is given', async () => {
    const { repository, deleteMany } = build();

    await repository.deleteSubscriptionByCustomerId('cus_1');

    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        organization: { paymentId: 'cus_1' },
        isLifetime: false,
      },
    });
  });
});

/**
 * KAN-1354: a manual/lifetime grant is a fresh entitlement. The shared upsert
 * must clear a stale dunning marker left by an earlier vendor row, or the org
 * stays on STARTER limits (and, after KAN-1046, loses public API access)
 * despite the grant. Vendor events keep their own grace handling in
 * PaymentsService.applyEvent, which deliberately preserves the marker on unpaid
 * states, so the clear is scoped to manual grants.
 *
 * KAN-1413: the same grant must also clear a deferred downgrade left by the
 * lapsed vendor row. Otherwise Settings keeps offering "Switches to {tier}…"
 * with an Undo button for a plan the org is no longer on, and the next renewal
 * would apply a tier the operator already replaced.
 */
describe('SubscriptionRepository.createOrUpdateSubscription manual-grant markers', () => {
  const makeRepo = () => {
    const upsert = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    const tx = { subscription: { upsert }, organization: { update } };
    const repo = new SubscriptionRepository(
      { model: { subscription: { upsert } } } as any,
      { model: { organization: { update } } } as any,
      {} as any,
      {} as any,
      {} as any,
      { $transaction: vi.fn(async (cb: any) => cb(tx)) } as any
    );
    return { repo, upsert, update };
  };

  const grant = (repo: SubscriptionRepository, provider: string) =>
    repo.createOrUpdateSubscription(
      false,
      'identifier',
      'customer-1',
      5,
      'TEAM',
      'MONTHLY',
      null,
      undefined,
      { id: 'org-1' },
      provider
    );

  it('clears a stale gracePeriodEnd on a manual grant', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'manual');

    expect(upsert.mock.calls[0][0].update.gracePeriodEnd).toBeNull();
  });

  it('clears stale pending tier, period and approval markers on a manual grant', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'manual');

    expect(upsert.mock.calls[0][0].update.pendingTier).toBeNull();
    expect(upsert.mock.calls[0][0].update.pendingPeriod).toBeNull();
    expect(upsert.mock.calls[0][0].update.pendingApprovalTier).toBeNull();
    expect(upsert.mock.calls[0][0].update.pendingApprovalPeriod).toBeNull();
  });

  it('leaves vendor-event grace handling to PaymentsService.applyEvent', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'stripe');

    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('gracePeriodEnd');
  });

  it('leaves vendor-event pendingTier handling to PaymentsService.applyEvent', async () => {
    const { repo, upsert } = makeRepo();

    await grant(repo, 'stripe');

    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('pendingTier');
  });

  it('binds the org to manual inside the subscription transaction', async () => {
    const { repo, upsert, update } = makeRepo();

    await grant(repo, 'manual');

    // The manual customer relation is written atomically with the upsert, not
    // pre-bound in a separate call that would survive a failed upsert.
    expect(upsert.mock.calls[0][0].where).toEqual({ organizationId: 'org-1' });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'org-1' },
      data: {
        isTrailing: false,
        allowTrial: false,
        paymentId: 'customer-1',
        paymentProvider: 'manual',
      },
    });
  });

  it('does not rebind the org when the manual subscription upsert fails', async () => {
    const { repo, upsert, update } = makeRepo();
    upsert.mockRejectedValue(new Error('upsert failed'));

    await expect(grant(repo, 'manual')).rejects.toThrow('upsert failed');
    expect(update).not.toHaveBeenCalled();
  });
});
