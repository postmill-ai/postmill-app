import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { randomUUID } from 'crypto';

/** Outcome of claiming a webhook event id for processing. */
export type PaymentEventClaimOutcome = 'claimed' | 'applied' | 'in_progress' | 'done';

/** Result of claiming an event-scoped side-effect slot before running it. */
export interface PaymentEventEffectClaim {
  /** True when this caller inserted the intent row and must run the effect. */
  started: boolean;
  /** Existing row state when `started` is false. */
  status: 'pending' | 'done';
  /** Stored result for a completed effect, if any. */
  result: string | null;
}

/** Durable record of the operator refund path's decision for one vendor charge. */
export interface PaymentRefundDecisionRecord {
  provider: string;
  chargeId: string;
  organizationId: string | null;
  cancelSubscription: boolean;
  pending: boolean;
  attemptId: string | null;
  cancelled: boolean;
  cancellationError: string | null;
  subscriptionId: string | null;
  providerSubscriptionRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Billing-webhook persistence for every payment provider. Keeps Prisma access
 * inside a repository (layering law):
 *  - the PaymentEvent ledger (historical `StripeEvent` table) backs webhook idempotency (C1);
 *  - the Subscription.gracePeriodEnd marker backs dunning/grace (C2).
 * Rows are addressed by the vendor customer ref (`Organization.paymentId`) scoped
 * to the provider that issued it.
 *
 * `id` stays the sole primary key on purpose: vendor event ids are disjoint by
 * construction (Stripe `evt_…`, PayPal `WH-…`, Apple notification UUIDs, numeric
 * Pub/Sub message ids, and our own `expiry:` / `apple:` / `google:` synthetic
 * prefixes), so a `(id, provider)` key would be a destructive rewrite of the
 * table for nothing. Adapters must never fall back to wall-clock ids.
 */
@Injectable()
export class PaymentEventRepository {
  constructor(
    private readonly _paymentEvent: PrismaRepository<'paymentEvent'>,
    private readonly _subscription: PrismaRepository<'subscription'>
  ) {}

  private get _effectModel() {
    return (
      this._paymentEvent.model as unknown as {
        paymentEventEffect: PrismaRepository<'paymentEventEffect'>['model']['paymentEventEffect'];
      }
    ).paymentEventEffect;
  }

  private get _refundDecisionModel() {
    return (
      this._paymentEvent.model as unknown as {
        paymentRefundDecision: PrismaRepository<'paymentRefundDecision'>['model']['paymentRefundDecision'];
      }
    ).paymentRefundDecision;
  }

  async exists(id: string): Promise<boolean> {
    const found = await this._paymentEvent.model.paymentEvent.findUnique({
      where: { id },
      select: { id: true },
    });
    return !!found;
  }

  // Race-safe insert: a concurrent redelivery that loses the race is skipped, not errored.
  // The row is terminal (null lease), so it reads as done to webhook claimers.
  async record(id: string, type: string, provider: string): Promise<void> {
    await this._paymentEvent.model.paymentEvent.createMany({
      data: [{ id, type, provider }],
      skipDuplicates: true,
    });
  }

  /**
   * Atomically claim an event id as already done (null lease). Reminders use
   * this: the row is the dedupe marker for a charge, so it is terminal even
   * while the send is running. Webhooks use `claimForProcessing` instead.
   */
  async claim(id: string, type: string, provider: string): Promise<boolean> {
    const claimed = await this._paymentEvent.model.paymentEvent.createMany({
      data: [{ id, type, provider }],
      skipDuplicates: true,
    });
    return claimed.count === 1;
  }

  /**
   * Claim a webhook event id for processing with a lease before any side
   * effect. The primary-key insert is the lock: exactly one concurrent caller
   * gets `claimed`. A row that is already done (`leaseUntil === null`) yields
   * `done` and is acknowledged. A row whose lease has not expired yields
   * `in_progress`, so the duplicate can answer a retryable non-2xx without
   * replaying transitions. An expired lease (crashed or stalled delivery) is
   * taken over with a conditional update; exactly one concurrent takeover wins.
   *
   * A row with `appliedAt` set has already committed its side effects (only
   * completion is outstanding, e.g. after a completion write failure): the
   * caller reacquires the lease and receives `applied`, so it retries only
   * completion and never replays the apply.
   */
  async claimForProcessing(
    id: string,
    type: string,
    provider: string,
    leaseUntil: Date
  ): Promise<PaymentEventClaimOutcome> {
    const now = new Date();
    const inserted = await this._paymentEvent.model.paymentEvent.createMany({
      data: [{ id, type, provider, leaseUntil }],
      skipDuplicates: true,
    });
    if (inserted.count === 1) {
      return 'claimed';
    }
    const existing = await this._paymentEvent.model.paymentEvent.findUnique({
      where: { id },
      select: { leaseUntil: true, appliedAt: true },
    });
    if (!existing) {
      // The row disappeared between the insert conflict and this read (a
      // concurrent failure released it). Retry the insert once instead of
      // deferring a delivery that could run now.
      const retried = await this._paymentEvent.model.paymentEvent.createMany({
        data: [{ id, type, provider, leaseUntil }],
        skipDuplicates: true,
      });
      return retried.count === 1 ? 'claimed' : 'in_progress';
    }
    if (existing.leaseUntil === null) {
      return 'done';
    }
    if (existing.appliedAt) {
      // Side effects already committed: reacquire the lease so completion can
      // be retried, but tell the caller not to apply again. The `leaseUntil`
      // guard prevents resurrecting a row another delivery just completed.
      const completion = await this._paymentEvent.model.paymentEvent.updateMany({
        where: { id, appliedAt: { not: null }, leaseUntil: { not: null } },
        data: { leaseUntil },
      });
      if (completion.count === 1) {
        return 'applied';
      }
      const current = await this._paymentEvent.model.paymentEvent.findUnique({
        where: { id },
        select: { leaseUntil: true },
      });
      return current?.leaseUntil === null ? 'done' : 'in_progress';
    }
    if (existing.leaseUntil.getTime() > now.getTime()) {
      return 'in_progress';
    }
    const takeover = await this._paymentEvent.model.paymentEvent.updateMany({
      where: { id, leaseUntil: { lt: now } },
      data: { leaseUntil },
    });
    return takeover.count === 1 ? 'claimed' : 'in_progress';
  }

  /**
   * Durably record that a claimed webhook event's apply committed. This runs
   * before completion so a completion failure (or crash) on a redelivery
   * replays only completion instead of the whole apply. Throws when our lease
   * was lost before the marker could be persisted.
   */
  async markApplied(id: string, leaseUntil: Date): Promise<void> {
    const marked = await this._paymentEvent.model.paymentEvent.updateMany({
      where: { id, leaseUntil, appliedAt: null },
      data: { appliedAt: new Date() },
    });
    if (marked.count !== 1) {
      throw new Error(`Payment event ${id} claim was lost before apply completion`);
    }
  }

  /**
   * Whether any durable marker (pending intent or completed effect) exists for
   * this event. Callers guard one-shot side effects with `beginEffect` before
   * invoking them so a crash or post-effect marker-write failure cannot repeat
   * tracking, notifications or vendor transitions on redelivery.
   */
  async hasEffect(id: string, effectKey: string): Promise<boolean> {
    const found = await this._effectModel.findUnique({
      where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
      select: { effectKey: true },
    });
    return !!found;
  }

  /** Return the stored outcome for a completed effect, or `null` when absent/pending. */
  async getEffectResult(id: string, effectKey: string): Promise<string | null> {
    const found = await this._effectModel.findUnique({
      where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
      select: { result: true, completedAt: true },
    });
    return found?.completedAt ? found.result ?? null : null;
  }

  /**
   * Atomically claim the right to run an event-scoped side effect. The primary
   * key insert is the dedupe lock: exactly one caller gets `started: true`
   * (after inserting a pending intent row) and must then call `recordEffect`
   * with the outcome, or `discardEffect` if the effect itself throws before it
   * commits. Once an intent exists, redeliveries skip the effect rather than
   * risking a duplicate — at-most-once for crashes/marker-write failures.
   */
  async beginEffect(id: string, effectKey: string): Promise<PaymentEventEffectClaim> {
    const inserted = await this._effectModel.createMany({
      data: [{ paymentEventId: id, effectKey }],
      skipDuplicates: true,
    });
    if (inserted.count === 1) {
      return { started: true, status: 'pending', result: null };
    }
    let existing = await this._effectModel.findUnique({
      where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
      select: { result: true, completedAt: true },
    });
    if (!existing) {
      // The pending row disappeared between the insert conflict and this read
      // (a concurrent effect failure discarded it). Retry the insert once so a
      // delivery that could run the effect is not forced to wait for a retry.
      const retried = await this._effectModel.createMany({
        data: [{ paymentEventId: id, effectKey }],
        skipDuplicates: true,
      });
      if (retried.count === 1) {
        return { started: true, status: 'pending', result: null };
      }
      existing = await this._effectModel.findUnique({
        where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
        select: { result: true, completedAt: true },
      });
    }
    if (!existing) {
      return { started: false, status: 'pending', result: null };
    }
    return {
      started: false,
      status: existing.completedAt ? 'done' : 'pending',
      result: existing.result ?? null,
    };
  }

  /**
   * Remove a pending intent after its side effect threw before committing, so
   * a later redelivery may retry the effect. A completed row is never removed.
   */
  async discardEffect(id: string, effectKey: string): Promise<void> {
    await this._effectModel.deleteMany({
      where: { paymentEventId: id, effectKey, completedAt: null },
    });
  }

  /**
   * Durably complete a side effect marker for an event. Idempotent: it updates
   * this caller's pending intent row (setting `completedAt` and result), or
   * inserts a standalone completed marker when called directly; a second
   * record never overwrites an existing completed result.
   */
  async recordEffect(id: string, effectKey: string, result?: string | null): Promise<void> {
    const updated = await this._effectModel.updateMany({
      where: { paymentEventId: id, effectKey, completedAt: null },
      data: { result: result ?? null, completedAt: new Date() },
    });
    if (updated.count === 1) {
      return;
    }
    await this._effectModel.createMany({
      data: [
        {
          paymentEventId: id,
          effectKey,
          result: result ?? null,
          completedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
  }

  /** Mark a claimed webhook event done so redeliveries are acknowledged. */
  async completeProcessing(id: string, leaseUntil: Date): Promise<void> {
    const completed = await this._paymentEvent.model.paymentEvent.updateMany({
      where: { id, leaseUntil },
      data: { leaseUntil: null },
    });
    if (completed.count === 1) {
      // Best-effort cleanup: leftover markers are harmless once the ledger row
      // is terminal, but keeping them would grow the table without bound.
      await this._effectModel
        .deleteMany({ where: { paymentEventId: id } })
        .catch(() => undefined);
    }
  }

  /**
   * Give up a claim after a failed apply so the event can be retried.
   * Webhooks pass their lease so a claim already taken over by another delivery
   * is left for its new owner; reminders (unconditional claims) pass only id.
   */
  async release(id: string, leaseUntil?: Date): Promise<void> {
    await this._paymentEvent.model.paymentEvent.deleteMany({
      where: leaseUntil ? { id, leaseUntil } : { id },
    });
  }

  /**
   * Persist the operator refund path's per-charge cancellation choice. Upserts
   * on `(provider, chargeId)` so a repeated operator refund for the same charge
   * records the latest decision. `refundCharges` writes a pending row before
   * invoking the vendor refund, then finalizes it or deletes it when the charge
   * was not refunded. This is read by the asynchronous `payment.refunded`
   * webhook handler, never by the vendor adapter.
   */
  async recordRefundDecision(data: {
    provider: string;
    chargeId: string;
    organizationId: string | null;
    cancelSubscription: boolean;
    cancelled: boolean;
    pending?: boolean;
    attemptId?: string | null;
    cancellationError?: string | null;
    subscriptionId?: string | null;
    providerSubscriptionRef?: string | null;
  }): Promise<PaymentRefundDecisionRecord> {
    const pending = data.pending ?? false;
    const subscriptionId = data.subscriptionId ?? null;
    const providerSubscriptionRef = data.providerSubscriptionRef ?? null;
    const attemptId = data.attemptId ?? null;
    return this._refundDecisionModel.upsert({
      where: {
        provider_chargeId: {
          provider: data.provider,
          chargeId: data.chargeId,
        },
      },
      create: {
        provider: data.provider,
        chargeId: data.chargeId,
        organizationId: data.organizationId,
        cancelSubscription: data.cancelSubscription,
        pending,
        attemptId,
        cancelled: data.cancelled,
        cancellationError: data.cancellationError ?? null,
        subscriptionId,
        providerSubscriptionRef,
      },
      update: {
        organizationId: data.organizationId,
        cancelSubscription: data.cancelSubscription,
        pending,
        attemptId,
        cancelled: data.cancelled,
        cancellationError: data.cancellationError ?? null,
        subscriptionId,
        providerSubscriptionRef,
      },
    });
  }

  /**
   * Reserve an attempt-scoped pending decision for a charge before the vendor
   * refund call. A finalized decision (pending=false) is durable and is never
   * overwritten or deleted by a later retry: return false so the caller leaves
   * it intact unless the vendor confirms a new refund. An existing pending row
   * from another attempt can be taken over so a crashed attempt cannot wedge
   * the charge forever.
   */
  async beginRefundDecision(data: {
    provider: string;
    chargeId: string;
    organizationId: string | null;
    cancelSubscription: boolean;
    attemptId: string;
    subscriptionId?: string | null;
    providerSubscriptionRef?: string | null;
  }): Promise<boolean> {
    const inserted = await this._refundDecisionModel.createMany({
      data: [
        {
          id: randomUUID(),
          provider: data.provider,
          chargeId: data.chargeId,
          organizationId: data.organizationId,
          cancelSubscription: data.cancelSubscription,
          pending: true,
          attemptId: data.attemptId,
          cancelled: false,
          cancellationError: null,
          subscriptionId: data.subscriptionId ?? null,
          providerSubscriptionRef: data.providerSubscriptionRef ?? null,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 1) {
      return true;
    }
    const existing = await this._refundDecisionModel.findUnique({
      where: {
        provider_chargeId: { provider: data.provider, chargeId: data.chargeId },
      },
      select: { pending: true },
    });
    if (!existing?.pending) {
      return false;
    }
    const claimed = await this._refundDecisionModel.updateMany({
      where: { provider: data.provider, chargeId: data.chargeId, pending: true },
      data: {
        organizationId: data.organizationId,
        cancelSubscription: data.cancelSubscription,
        pending: true,
        attemptId: data.attemptId,
        cancelled: false,
        cancellationError: null,
        subscriptionId: data.subscriptionId ?? null,
        providerSubscriptionRef: data.providerSubscriptionRef ?? null,
      },
    });
    return claimed.count === 1;
  }

  async getRefundDecision(
    provider: string,
    chargeId: string
  ): Promise<PaymentRefundDecisionRecord | null> {
    return this._refundDecisionModel.findUnique({
      where: {
        provider_chargeId: { provider, chargeId },
      },
    });
  }

  async markRefundDecisionCancelled(
    provider: string,
    chargeIds: string[]
  ): Promise<void> {
    if (chargeIds.length === 0) {
      return;
    }
    await this._refundDecisionModel.updateMany({
      where: { provider, chargeId: { in: chargeIds } },
      data: { pending: false, cancelled: true, cancellationError: null },
    });
  }

  /**
   * Remove only the pending decisions written by this attempt for charges the
   * vendor did not refund. Finalized rows and pending rows owned by another
   * attempt are preserved.
   */
  async deletePendingRefundDecisions(
    provider: string,
    chargeIds: string[],
    attemptId: string
  ): Promise<void> {
    if (chargeIds.length === 0) {
      return;
    }
    await this._refundDecisionModel.deleteMany({
      where: {
        provider,
        chargeId: { in: chargeIds },
        pending: true,
        attemptId,
      },
    });
  }

  // `until: null` clears the marker (dunning recovery) — the column is nullable.
  async setGracePeriod(customerId: string, provider: string, until: Date | null): Promise<void> {
    await this._subscription.model.subscription.updateMany({
      where: { organization: { paymentId: customerId, paymentProvider: provider } },
      data: { gracePeriodEnd: until },
    });
  }

  async getGracePeriod(customerId: string, provider: string): Promise<Date | null> {
    const sub = await this._subscription.model.subscription.findFirst({
      where: { organization: { paymentId: customerId, paymentProvider: provider } },
      select: { gracePeriodEnd: true },
    });
    return sub?.gracePeriodEnd ?? null;
  }
}
