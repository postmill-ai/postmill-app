import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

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
  async record(id: string, type: string, provider: string): Promise<void> {
    await this._paymentEvent.model.paymentEvent.createMany({
      data: [{ id, type, provider }],
      skipDuplicates: true,
    });
  }

  /**
   * Atomically claim an event id before running side effects. The primary-key
   * insert is the lock: exactly one concurrent caller gets `true`; redeliveries
   * and other in-flight copies get `false` and must not replay the transition.
   * Webhooks and reminders release the claim on failure so a retry can run.
   */
  async claim(id: string, type: string, provider: string): Promise<boolean> {
    const claimed = await this._paymentEvent.model.paymentEvent.createMany({
      data: [{ id, type, provider }],
      skipDuplicates: true,
    });
    return claimed.count === 1;
  }

  /** Give up a claim after a failed apply so the event can be retried. */
  async release(id: string): Promise<void> {
    await this._paymentEvent.model.paymentEvent.deleteMany({ where: { id } });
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
