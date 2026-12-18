import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

/** Outcome of claiming a webhook event id for processing. */
export type PaymentEventClaimOutcome = 'claimed' | 'applied' | 'in_progress' | 'done';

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
   * Whether a webhook side effect was already durably recorded for this event.
   * Callers pair this with `recordEffect` after the effect succeeds so a crash
   * or a failed `markApplied` cannot repeat tracking, notifications or vendor
   * transitions on redelivery.
   */
  async hasEffect(id: string, effectKey: string): Promise<boolean> {
    const found = await this._effectModel.findUnique({
      where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
      select: { effectKey: true },
    });
    return !!found;
  }

  /** Return the stored outcome for an effect, or `null` when it has not run. */
  async getEffectResult(id: string, effectKey: string): Promise<string | null> {
    const found = await this._effectModel.findUnique({
      where: { paymentEventId_effectKey: { paymentEventId: id, effectKey } },
      select: { result: true },
    });
    return found?.result ?? null;
  }

  /**
   * Durably record a completed side effect for an event. Idempotent: a second
   * record for the same key is ignored so concurrent/repeated attempts cannot
   * fail the webhook on a duplicate marker.
   */
  async recordEffect(id: string, effectKey: string, result?: string | null): Promise<void> {
    await this._effectModel.createMany({
      data: [{ paymentEventId: id, effectKey, result: result ?? null }],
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
