import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { PaymentEventRepository } from './payment-event.repository';

function makeRepo() {
  const prisma = getTestPrisma(inject('dbUrl'));
  const repo = new PaymentEventRepository(
    new PrismaRepository<'paymentEvent'>(prisma as unknown as PrismaService),
    new PrismaRepository<'subscription'>(prisma as unknown as PrismaService),
  );
  return { prisma, repo };
}

describe('PaymentEventRepository reminder claims (integration)', () => {
  it('allows one concurrent claimant and releases a failed claim for retry', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'reminder:test:concurrent-claim';
    try {
      const claims = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.claim(id, 'subscription.renewal_upcoming', 'stripe'),
        ),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(1);

      await repo.release(id);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(0);
      expect(await repo.claim(id, 'subscription.renewal_upcoming', 'stripe')).toBe(true);
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });
});

describe('PaymentEventRepository webhook lease claims (integration)', () => {
  it('lets exactly one concurrent takeover of an expired lease win, and reads done after completion', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'evt:test:lease-takeover';
    const expired = new Date(Date.now() - 60_000);
    const lease = new Date(Date.now() + 60_000);
    try {
      // A crashed delivery left this row behind with an expired lease.
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', expired),
      ).toBe('claimed');

      const outcomes = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
        ),
      );
      expect(outcomes.filter((outcome) => outcome === 'claimed')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === 'in_progress')).toHaveLength(9);

      // The winning lease is unexpired, so a later duplicate must wait.
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
      ).toBe('in_progress');

      await repo.completeProcessing(id, lease);
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
      ).toBe('done');

      // A stale release from the old (expired) owner must not delete the done row.
      await repo.release(id, expired);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(1);
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });

  it('returns applied after markApplied and lets redelivery complete without a new claim', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'evt:test:applied-redelivery';
    const lease = new Date(Date.now() + 60_000);
    const retryLease = new Date(Date.now() + 120_000);
    try {
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
      ).toBe('claimed');
      await repo.markApplied(id, lease);

      // Even while the original lease is unexpired, a redelivery sees the
      // durable applied marker and is told to complete only (never re-apply).
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', retryLease),
      ).toBe('applied');

      await repo.completeProcessing(id, retryLease);
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', retryLease),
      ).toBe('done');
      expect(await prisma.paymentEvent.findUnique({ where: { id } })).toMatchObject({
        leaseUntil: null,
        appliedAt: expect.any(Date),
      });
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });

  it('records event-scoped effect intents/completions idempotently and clears them on completion', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'evt:test:effects';
    const lease = new Date(Date.now() + 60_000);
    try {
      await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease);
      expect(await repo.hasEffect(id, '0:track.purchase')).toBe(false);
      expect(await repo.getEffectResult(id, '0:vendor.verifyPaymentMethod')).toBeNull();

      // An intent row is claimed before the side effect runs; a concurrent or
      // repeated caller sees the pending row and must not run it again.
      expect(await repo.beginEffect(id, '0:track.purchase')).toMatchObject({
        started: true,
        status: 'pending',
      });
      expect(await repo.hasEffect(id, '0:track.purchase')).toBe(true);
      expect(await repo.beginEffect(id, '0:track.purchase')).toMatchObject({
        started: false,
        status: 'pending',
        result: null,
      });
      await repo.recordEffect(id, '0:track.purchase');
      expect(await repo.beginEffect(id, '0:track.purchase')).toMatchObject({
        started: false,
        status: 'done',
        result: null,
      });

      expect(await repo.beginEffect(id, '0:vendor.verifyPaymentMethod')).toMatchObject({
        started: true,
      });
      expect(await repo.getEffectResult(id, '0:vendor.verifyPaymentMethod')).toBeNull();
      await repo.recordEffect(id, '0:vendor.verifyPaymentMethod', 'true');
      expect(await repo.getEffectResult(id, '0:vendor.verifyPaymentMethod')).toBe('true');
      // A duplicate completion never overwrites the stored result or reopens
      // the effect, and discard cannot remove a completed marker.
      await repo.recordEffect(id, '0:vendor.verifyPaymentMethod', 'false');
      await repo.discardEffect(id, '0:vendor.verifyPaymentMethod');
      expect(await repo.getEffectResult(id, '0:vendor.verifyPaymentMethod')).toBe('true');
      expect(await repo.beginEffect(id, '0:vendor.verifyPaymentMethod')).toMatchObject({
        started: false,
        status: 'done',
        result: 'true',
      });

      // A transient effect failure discards its pending intent so redelivery
      // can retry it.
      expect(await repo.beginEffect(id, '0:vendor.cancelAddons')).toMatchObject({ started: true });
      await repo.discardEffect(id, '0:vendor.cancelAddons');
      expect(await repo.hasEffect(id, '0:vendor.cancelAddons')).toBe(false);
      expect(await repo.beginEffect(id, '0:vendor.cancelAddons')).toMatchObject({ started: true });

      // A stale lease must not clear another delivery's markers.
      await repo.completeProcessing(id, new Date(lease.getTime() + 1));
      expect(await repo.hasEffect(id, '0:track.purchase')).toBe(true);

      await repo.completeProcessing(id, lease);
      expect(await repo.hasEffect(id, '0:track.purchase')).toBe(false);
      expect(await prisma.paymentEvent.findUnique({ where: { id } })).toMatchObject({
        leaseUntil: null,
      });
    } finally {
      await prisma.paymentEventEffect.deleteMany({ where: { paymentEventId: id } });
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });

  it('rejects markApplied when the caller no longer owns the lease', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'evt:test:applied-lost-lease';
    const lease = new Date(Date.now() + 60_000);
    try {
      await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease);
      await expect(repo.markApplied(id, new Date(lease.getTime() + 1))).rejects.toThrow(/claim was lost/);
      expect(await prisma.paymentEvent.findUnique({ where: { id } })).toMatchObject({
        appliedAt: null,
        leaseUntil: lease,
      });
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });

  it('reads reminder/expiry ledger rows with a null lease as done', async () => {
    const { prisma, repo } = makeRepo();
    const reminderId = 'reminder:test:done-readable';
    const expiryId = 'expiry:test:done-readable';
    const lease = new Date(Date.now() + 60_000);
    try {
      expect(await repo.claim(reminderId, 'subscription.renewal_upcoming', 'stripe')).toBe(true);
      expect(
        await repo.claimForProcessing(reminderId, 'subscription.renewal_upcoming', 'stripe', lease),
      ).toBe('done');

      await repo.record(expiryId, 'subscription.expired', 'stripe');
      expect(
        await repo.claimForProcessing(expiryId, 'subscription.expired', 'stripe', lease),
      ).toBe('done');
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id: { in: [reminderId, expiryId] } } });
      await prisma.$disconnect();
    }
  });
});


describe('PaymentEventRepository refund decisions (integration)', () => {
  it('preserves existing pending/finalized rows across retries and deletes only rows inserted by the attempt', async () => {
    const { prisma, repo } = makeRepo();
    const provider = 'stripe';
    const chargeId = 'ch_test_refund_decision';
    const decisionBase = {
      provider,
      chargeId,
      organizationId: null,
      subscriptionId: 'sub_legacy',
      providerSubscriptionRef: null,
      subscriptionIdentifier: 'purchase_old',
    };
    try {
      await prisma.paymentRefundDecision.deleteMany({ where: { provider, chargeId } });

      expect(
        await repo.beginRefundDecision({
          ...decisionBase,
          cancelSubscription: false,
          attemptId: 'attempt-1',
        }),
      ).toBe(true);

      // A retry for the same charge must not take over or overwrite the
      // pending keep-active row left by the first attempt.
      expect(
        await repo.beginRefundDecision({
          ...decisionBase,
          cancelSubscription: true,
          attemptId: 'attempt-2',
          subscriptionIdentifier: 'purchase_new',
        }),
      ).toBe(false);
      expect(await repo.getRefundDecision(provider, chargeId)).toMatchObject({
        pending: true,
        cancelSubscription: false,
        attemptId: 'attempt-1',
        subscriptionIdentifier: 'purchase_old',
      });

      // Cleanup owned by the failed retry leaves the earlier pending row intact.
      await repo.deletePendingRefundDecisions(provider, [chargeId], 'attempt-2');
      expect(await repo.getRefundDecision(provider, chargeId)).toMatchObject({
        pending: true,
        cancelSubscription: false,
        attemptId: 'attempt-1',
      });

      // Only the inserting attempt's own pending row can be removed.
      await repo.deletePendingRefundDecisions(provider, [chargeId], 'attempt-1');
      expect(await repo.getRefundDecision(provider, chargeId)).toBeNull();

      // A finalized decision is equally durable against a failed retry.
      await repo.recordRefundDecision({
        ...decisionBase,
        cancelSubscription: false,
        cancelled: false,
        pending: false,
        attemptId: 'attempt-1',
      });
      expect(
        await repo.beginRefundDecision({
          ...decisionBase,
          cancelSubscription: true,
          attemptId: 'attempt-3',
        }),
      ).toBe(false);
      await repo.deletePendingRefundDecisions(provider, [chargeId], 'attempt-3');
      expect(await repo.getRefundDecision(provider, chargeId)).toMatchObject({
        pending: false,
        cancelSubscription: false,
        subscriptionIdentifier: 'purchase_old',
      });
    } finally {
      await prisma.paymentRefundDecision.deleteMany({ where: { provider, chargeId } });
      await prisma.$disconnect();
    }
  });
});
