import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

/** Outcome of claiming a webhook event id for processing. */
export type PaymentEventClaimOutcome = 'claimed' | 'in_progress' | 'done';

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
      select: { leaseUntil: true },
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
    if (existing.leaseUntil.getTime() > now.getTime()) {
      return 'in_progress';
    }
    const takeover = await this._paymentEvent.model.paymentEvent.updateMany({
      where: { id, leaseUntil: { lt: now } },
      data: { leaseUntil },
    });
    return takeover.count === 1 ? 'claimed' : 'in_progress';
  }

  /** Mark a claimed webhook event done so redeliveries are acknowledged. */
  async completeProcessing(id: string, leaseUntil: Date): Promise<void> {
    await this._paymentEvent.model.paymentEvent.updateMany({
      where: { id, leaseUntil },
      data: { leaseUntil: null },
    });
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
