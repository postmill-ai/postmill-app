import Stripe from 'stripe';
import { metadata as providerMetadata } from './metadata';
import {
  NormalizedPaymentEvent,
  NormalizedSubscriptionState,
  PaymentsAddonSpec,
  PaymentsCancelResult,
  PaymentsCapability,
  PaymentsCapabilityFlags,
  PaymentsCharge,
  PaymentsCheckoutRequest,
  PaymentsCheckoutResult,
  PaymentsPeriod,
  PaymentsPlanChangeRequest,
  PaymentsPlanChangeResult,
  PaymentsPlanPrice,
  PaymentsPublicConfig,
  PaymentsSubscriptionStatus,
  PaymentsTier,
  PaymentsWebhookInput,
  PaymentsWebhookVerificationError,
  ProviderModule,
  WebhookReceipt,
  planUnitAmountCents,
} from '@postmill-ai/provider-kernel';

const SERVICE_TAG = 'postmill';
// Billing history can span hundreds of charges. Resolve their metadata with a
// small bounded pool so page loads stay fast without tripping vendor limits.
const CHARGE_LOOKUP_CONCURRENCY = 5;

interface ChargeLookupCache {
  paymentIntents: Map<string, Promise<Stripe.PaymentIntent | null>>;
  invoices: Map<string, Promise<Stripe.Invoice | null>>;
  invoiceOwnership: Map<string, Promise<boolean>>;
  invoiceObjectOwnership: WeakMap<object, Promise<boolean>>;
  subscriptions: Map<string, Promise<Stripe.Subscription | null>>;
  invoicePayments: Map<string, Promise<any[]>>;
}

const createChargeLookupCache = (): ChargeLookupCache => ({
  paymentIntents: new Map(),
  invoices: new Map(),
  invoiceOwnership: new Map(),
  invoiceObjectOwnership: new WeakMap(),
  subscriptions: new Map(),
  invoicePayments: new Map(),
});

const cached = <K, V>(
  map: Map<K, Promise<V>>,
  key: K,
  load: () => Promise<V>,
): Promise<V> => {
  const existing = map.get(key);
  if (existing) {
    return existing;
  }
  const promise = Promise.resolve().then(load);
  map.set(key, promise);
  return promise;
};

/**
 * Stripe payments adapter — the vendor-facing half of the former
 * `StripeService`. Every Stripe API call in the codebase lives here; the
 * database transitions (subscription rows, grace windows, audit, tracking)
 * live in the orchestrator, which drives this adapter through the
 * `PaymentsCapability` contract.
 *
 * Wire contract preserved from the monolith: subscription metadata keys
 * (`service`, `billing`, `period`, `uniqueId`, `userId`, `ud`, `addon`,
 * `pendingTier`, attribution fields), product lookup by name + price lookup by
 * interval/amount (prices are created on demand from the plan table), embedded
 * checkout in `ui_mode: 'custom'`.
 */
export class StripePaymentsAdapter implements PaymentsCapability {
  readonly name = 'stripe';
  readonly capabilities: PaymentsCapabilityFlags = {
    checkoutMode: 'embedded',
    portal: true,
    proration: true,
    addons: true,
    refunds: true,
    promoCodes: true,
    trials: true,
    cardCheck: true,
    chargesHistory: true,
    periodEndCancel: true,
    planChange: true,
  };
  // The first key is the enabling switch (billing master switch of old); the
  // others are validated at boot with a warning when missing.
  readonly requiredEnvKeys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_SIGNING_KEY'];

  private _client: Stripe | null = null;

  private get stripe(): Stripe {
    if (!this._client) {
      this._client = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_nothing', {
        // Pinned deliberately: dahlia (the SDK default from v21 on) renamed the
        // Checkout ui_mode enum and dropped 'custom', which the embedded
        // checkout relies on. Move to dahlia only with that flow migrated —
        // never silently via an SDK bump.
        apiVersion: '2025-09-30.clover' as Stripe.LatestApiVersion,
      });
    }
    return this._client;
  }

  isConfigured(): boolean {
    return !!process.env.STRIPE_PUBLISHABLE_KEY;
  }

  publicConfig(): PaymentsPublicConfig {
    return {
      providerId: this.name,
      checkoutMode: this.capabilities.checkoutMode,
      publicKey: process.env.STRIPE_PUBLISHABLE_KEY,
      capabilities: this.capabilities,
    };
  }

  // ---------------------------------------------------------------- webhooks

  async receiveWebhook(input: PaymentsWebhookInput): Promise<WebhookReceipt> {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        input.rawBody,
        input.headers['stripe-signature'] || '',
        process.env.STRIPE_SIGNING_KEY || '',
      );
    } catch (err) {
      throw new PaymentsWebhookVerificationError((err as Error)?.message);
    }

    const object: any = event.data?.object ?? {};
    const metadata: Record<string, string> = object.metadata || {};
    const isInvoiceEvent =
      event.type === 'invoice.payment_succeeded' ||
      event.type === 'invoice.payment_failed' ||
      event.type === 'invoice.upcoming';
    const isChargeOwnershipEvent =
      event.type === 'charge.refunded' || event.type === 'charge.dispute.created';

    // Maybe it comes from another app on the same Stripe account — ignore and
    // don't even ledger it. Invoice and charge-lifecycle objects carry no
    // guaranteed service metadata, so their cases below resolve ownership
    // through the subscription/payment intent instead.
    if (metadata.service !== SERVICE_TAG && !isInvoiceEvent && !isChargeOwnershipEvent) {
      return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
    }

    const events: NormalizedPaymentEvent[] = [];
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        const customerRef = sub.customer as string;
        if (metadata.addon) {
          events.push({ type: 'addons.changed', customerRef });
          break;
        }
        if (event.type === 'customer.subscription.deleted') {
          events.push({
            type: 'subscription.canceled',
            customerRef,
            providerSubscriptionRef: sub.id,
            // Legacy rows have no stored ref yet; the app purchase id still tells
            // A's late teardown apart from the org's live subscription B.
            ...(metadata.uniqueId ? { identifier: metadata.uniqueId } : {}),
          });
          break;
        }
        if (sub.status === 'past_due') {
          events.push({ type: 'subscription.past_due', customerRef, providerSubscriptionRef: sub.id });
          break;
        }
        events.push({
          type: event.type === 'customer.subscription.created' ? 'subscription.activated' : 'subscription.updated',
          customerRef,
          state: this._toState(sub),
          // The orchestrator gates this on capabilities.cardCheck, org.allowTrial
          // and a non-incomplete state — see NormalizedPaymentEvent.
          requiresCardCheck: true,
        });
        break;
      }
      case 'customer.subscription.trial_will_end': {
        const sub = event.data.object as Stripe.Subscription;
        if (sub.status !== 'trialing' || sub.cancel_at || sub.cancel_at_period_end) {
          break;
        }
        const invoice = await this.stripe.invoices.createPreview({ subscription: sub.id });
        const reminder = this._toReminder(sub, invoice, 'trial_end');
        if (reminder) {
          events.push(reminder);
        }
        break;
      }
      case 'invoice.upcoming': {
        const invoice = event.data.object as Stripe.Invoice;
        const sub = await this._ownedInvoiceSubscription(invoice);
        if (!sub) {
          return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
        }
        // Trials are covered by customer.subscription.trial_will_end at the
        // ticketed 3 days; invoice.upcoming fires on the dashboard's upcoming-
        // events horizon (7 days) and would send the trial email a week early.
        if (sub.status === 'trialing') {
          break;
        }
        const reminder = this._toReminder(sub, invoice, 'renewal');
        if (reminder) {
          events.push(reminder);
        }
        break;
      }
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        const sub = await this._ownedInvoiceSubscription(invoice);
        if (!sub) {
          return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
        }
        events.push({
          type: 'payment.succeeded',
          customerRef: sub.customer as string,
          amountCents: invoice.amount_paid,
          currency: invoice.currency,
          isAddon: !!sub.metadata?.addon,
          providerSubscriptionRef: sub.id,
          subscriptionStatus: this._toStatus(sub.status),
          userIdHint: sub.metadata?.userId,
          trackingRef: sub.metadata?.ud,
        });
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        // A deleted customer's invoice has no customer to put in grace.
        if (!invoice.customer) {
          break;
        }
        const sub = await this._ownedInvoiceSubscription(invoice);
        if (!sub) {
          return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
        }
        events.push({
          type: 'payment.failed',
          customerRef: typeof invoice.customer === 'string' ? invoice.customer : invoice.customer.id,
          providerSubscriptionRef: sub.id,
          isAddon: !!sub.metadata?.addon,
        });
        break;
      }
      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge;
        const lookup = createChargeLookupCache();
        if (!(await this._chargeIsOwned(charge, true, lookup))) {
          return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
        }
        const customerRef = this._chargeCustomerId(charge);
        if (!customerRef) {
          break;
        }
        const target = await this._chargeSubscriptionInfo(charge, lookup, true);
        events.push({
          type: 'payment.refunded',
          customerRef,
          ...(charge.id ? { providerChargeRef: charge.id } : {}),
          ...(target.providerSubscriptionRef
            ? { providerSubscriptionRef: target.providerSubscriptionRef }
            : {}),
          isAddon: target.isAddon,
          amountCents: charge.amount_refunded,
          currency: charge.currency,
          fullRefund: charge.refunded === true,
        });
        break;
      }
      case 'charge.dispute.created': {
        const dispute = event.data.object as Stripe.Dispute;
        let charge: Stripe.Charge | null = null;
        try {
          charge =
            typeof dispute.charge === 'string'
              ? await this.stripe.charges.retrieve(dispute.charge)
              : (dispute.charge as Stripe.Charge | null);
        } catch (err) {
          if (this._isStripeNotFound(err)) {
            return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
          }
          throw err;
        }
        const lookup = createChargeLookupCache();
        if (!charge || !(await this._chargeIsOwned(charge, true, lookup))) {
          return { eventId: event.id, eventType: event.type, events: [], skipRecord: true };
        }
        const customerRef = this._chargeCustomerId(charge);
        if (!customerRef) {
          break;
        }
        const target = await this._chargeSubscriptionInfo(charge, lookup, true);
        events.push({
          type: 'payment.disputed',
          customerRef,
          ...(charge.id ? { providerChargeRef: charge.id } : {}),
          ...(target.providerSubscriptionRef
            ? { providerSubscriptionRef: target.providerSubscriptionRef }
            : {}),
          isAddon: target.isAddon,
          ...(dispute.id ? { providerDisputeRef: dispute.id } : {}),
          amountCents: dispute.amount,
          currency: dispute.currency,
          ...(dispute.reason ? { reason: dispute.reason } : {}),
        });
        break;
      }
      default:
        break;
    }

    return { eventId: event.id, eventType: event.type, events };
  }

  private _currentPeriodEnd(sub: Stripe.Subscription): Date | null {
    const timestamp = sub.items?.data?.[0]?.current_period_end;
    return timestamp ? new Date(timestamp * 1000) : null;
  }

  private _toReminder(
    sub: Stripe.Subscription,
    invoice: Stripe.Invoice,
    kind: 'trial_end' | 'renewal',
  ): NormalizedPaymentEvent | null {
    if (
      sub.metadata?.addon ||
      sub.cancel_at ||
      sub.cancel_at_period_end ||
      (sub.status !== 'active' && sub.status !== 'trialing')
    ) {
      return null;
    }
    const currentPeriodEnd = this._currentPeriodEnd(sub);
    const timestamp =
      kind === 'trial_end'
        ? sub.trial_end
        : invoice.next_payment_attempt ??
          invoice.period_end ??
          (currentPeriodEnd ? currentPeriodEnd.getTime() / 1000 : undefined);
    const tier = sub.metadata?.billing as PaymentsTier | undefined;
    const period = sub.metadata?.period as PaymentsPeriod | undefined;
    if (!timestamp || !tier || !period || !Number.isFinite(invoice.amount_due)) {
      return null;
    }
    return {
      type: 'subscription.renewal_upcoming',
      customerRef: sub.customer as string,
      providerSubscriptionRef: sub.id,
      kind,
      amountCents: invoice.amount_due,
      currency: invoice.currency,
      chargeDate: new Date(timestamp * 1000),
      tier,
      period,
    };
  }

  /**
   * An invoice object carries no `service` metadata — that tag lives on the
   * subscription. Retrieve it and treat the invoice as foreign unless the
   * subscription is Postmill-tagged. Verifying the signature proves the event
   * came from Stripe, not that the subscription is ours: one Stripe customer
   * can carry subscriptions for several applications, so acting on a foreign
   * invoice would clear grace, open dunning, track a purchase, or apply a
   * pending tier on the Postmill row that shares the customer id.
   */
  private async _ownedInvoiceSubscription(
    invoice: Stripe.Invoice,
  ): Promise<Stripe.Subscription | null> {
    const subscriptionId = this._invoiceSubscriptionId(invoice);
    if (!subscriptionId) {
      return null;
    }
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId);
    return sub.metadata?.service === SERVICE_TAG ? sub : null;
  }

  private _invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
    const ref = (invoice as any).parent?.subscription_details?.subscription;
    if (!ref) {
      return undefined;
    }
    return typeof ref === 'string' ? ref : ref.id;
  }

  private _toStatus(status: Stripe.Subscription.Status): PaymentsSubscriptionStatus {
    switch (status) {
      case 'active':
        return 'active';
      case 'trialing':
        return 'trialing';
      case 'past_due':
        return 'past_due';
      case 'incomplete':
      case 'incomplete_expired':
        return 'incomplete';
      default:
        return 'canceled';
    }
  }

  private _toState(sub: Stripe.Subscription): NormalizedSubscriptionState {
    const md = sub.metadata || {};
    return {
      tier: md.billing as PaymentsTier,
      period: md.period as PaymentsPeriod,
      status: this._toStatus(sub.status),
      identifier: md.uniqueId,
      providerSubscriptionRef: sub.id,
      // Only a Stripe `trialing` subscription is a trial. A trial that ended in
      // past_due/canceled is dunning (or dead), and must not keep the org's
      // trial marker set — see PaymentsService clearing it on past_due.
      isTrialing: sub.status === 'trialing',
      cancelAt: sub.cancel_at ? new Date(sub.cancel_at * 1000) : null,
      pendingTier: (md.pendingTier as PaymentsTier) || null,
      trialEndsAt: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
      currentPeriodEnd: this._currentPeriodEnd(sub),
    };
  }

  // ---------------------------------------------------------------- customers

  async ensureCustomer(input: {
    orgId: string;
    orgName: string;
    email: string;
    existingRef: string | null;
  }): Promise<string | null> {
    if (input.existingRef) {
      return input.existingRef;
    }
    const customer = await this.stripe.customers.create({
      email: this._email(input.email),
      name: input.orgName,
    });
    return customer.id;
  }

  private _email(email: string): string {
    return email.indexOf('@') > -1 ? email : `${email}@postmill.ai`;
  }

  // ---------------------------------------------------------------- catalog

  /**
   * Follow Stripe's cursor pagination. Stripe list endpoints return at most 10
   * rows by default, so a catalog entry beyond the first page would look
   * missing and be duplicated.
   *
   * `stopWhen` ends paging early once a page holds what the caller is looking
   * for.
   */
  private async _paginate<T extends { id: string }>(
    fetchPage: (startingAfter?: string) => Promise<{ data: T[]; has_more?: boolean }>,
    stopWhen?: (page: T[]) => boolean,
  ): Promise<T[]> {
    const rows: T[] = [];
    let startingAfter: string | undefined;
    for (;;) {
      const page = await fetchPage(startingAfter);
      rows.push(...page.data);
      const lastId = page.data[page.data.length - 1]?.id;
      if (!page.has_more || !lastId || stopWhen?.(page.data)) {
        break;
      }
      startingAfter = lastId;
    }
    return rows;
  }

  private async _getOrCreateProduct(name: string, extraMetadata: Record<string, string> = {}) {
    const allProducts = await this._paginate((startingAfter) =>
      this.stripe.products.list({
        active: true,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    return (
      allProducts.find(
        (p) =>
          p.name.toUpperCase() === name.toUpperCase() && p.metadata?.service === SERVICE_TAG,
      ) ||
      (await this.stripe.products.create({
        active: true,
        name,
        metadata: { service: SERVICE_TAG, ...extraMetadata },
      }))
    );
  }

  private async _getOrCreatePrice(plan: PaymentsPlanPrice, period: PaymentsPeriod) {
    const product = await this._getOrCreateProduct(plan.tier);
    const interval = period === 'MONTHLY' ? 'month' : 'year';
    const unitAmount = planUnitAmountCents(plan, period);
    const prices = await this._paginate((startingAfter) =>
      this.stripe.prices.list({
        active: true,
        product: product.id,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    return (
      prices.find(
        (p) =>
          p?.recurring?.interval?.toLowerCase() === interval &&
          p?.recurring?.interval_count === 1 &&
          p?.recurring?.usage_type === 'licensed' &&
          p?.unit_amount === unitAmount &&
          p?.currency?.toLowerCase() === plan.currency.toLowerCase(),
      ) ||
      (await this.stripe.prices.create({
        active: true,
        product: product.id,
        currency: plan.currency,
        nickname: `${plan.tier} ${period}`,
        unit_amount: unitAmount,
        recurring: { interval },
        metadata: { service: SERVICE_TAG, tier: plan.tier },
      }))
    );
  }

  private async _getOrCreateAddonPrice(addon: PaymentsAddonSpec) {
    const product = await this._getOrCreateProduct(addon.productName, { addon: addon.type });
    const prices = await this._paginate((startingAfter) =>
      this.stripe.prices.list({
        active: true,
        product: product.id,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    return (
      prices.find(
        (p) =>
          p.recurring?.interval?.toLowerCase() === 'month' &&
          p.recurring?.interval_count === 1 &&
          p.recurring?.usage_type === 'licensed' &&
          p.unit_amount === addon.unitAmountCents &&
          p.currency?.toLowerCase() === addon.currency.toLowerCase(),
      ) ||
      (await this.stripe.prices.create({
        active: true,
        product: product.id,
        currency: addon.currency,
        nickname: `${addon.productName} monthly`,
        unit_amount: addon.unitAmountCents,
        recurring: { interval: 'month' },
        metadata: { service: SERVICE_TAG, addon: addon.type },
      }))
    );
  }

  /**
   * List every subscription for a customer, following Stripe's pagination.
   * Stripe returns at most 10 rows by default (newest first) and counts
   * canceled rows toward that limit when `status: 'all'`, so a customer with
   * more subscriptions would otherwise lose the oldest live add-on or base plan.
   */
  private async _listSubscriptions(
    customer: string,
    options: {
      status?: Stripe.SubscriptionListParams.Status;
      expandPrice?: boolean;
      expandDiscounts?: boolean;
    } = {},
  ): Promise<Stripe.Subscription[]> {
    const { status = 'all', expandPrice = false, expandDiscounts = false } = options;
    const expand = [
      ...(expandPrice ? ['data.items.data.price'] : []),
      ...(expandDiscounts ? ['data.discounts'] : []),
    ];
    const subscriptions: Stripe.Subscription[] = [];
    let startingAfter: string | undefined;
    for (;;) {
      const page = await this.stripe.subscriptions.list({
        customer,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
        ...(expand.length ? { expand } : {}),
      });
      subscriptions.push(...page.data);
      // `has_more` is absent on legacy mocks/old SDK versions; an empty page or
      // a row without an id is also terminal, so a missing cursor can never
      // re-request the same page forever.
      const lastId = page.data[page.data.length - 1]?.id;
      if (!page.has_more || !lastId) {
        break;
      }
      startingAfter = lastId;
    }
    // One Stripe account/customer can carry another application's subscriptions.
    // Only Postmill-tagged ones may be selected as this org's base or add-on
    // subscription — the same ownership check the webhook path applies.
    return subscriptions.filter((f) => f.metadata?.service === SERVICE_TAG);
  }

  private async _activeSubscriptions(
    customer: string,
    expandPrice = false,
    expandDiscounts = false,
  ) {
    // Only live rows matter here, so ask Stripe for active and trialing rather
    // than paging through every historical (canceled) subscription.
    const pages = await Promise.all([
      this._listSubscriptions(customer, { status: 'active', expandPrice, expandDiscounts }),
      this._listSubscriptions(customer, { status: 'trialing', expandPrice, expandDiscounts }),
    ]);
    const byId = new Map<string, Stripe.Subscription>();
    for (const sub of pages.flat()) {
      // Keep the status guard even though the queries are scoped: it protects
      // against a page containing an unexpected terminal row.
      if ((sub.status === 'active' || sub.status === 'trialing') && !byId.has(sub.id)) {
        byId.set(sub.id, sub);
      }
    }
    return [...byId.values()].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  }

  private async _getBaseSubscription(customer: string, expandDiscounts = false) {
    return (await this._activeSubscriptions(customer, true, expandDiscounts)).find(
      (s) => !s.metadata?.addon,
    );
  }

  // Cancellation must also accept `past_due`: the org is still in its dunning
  // grace window, so it has a live base subscription that must be cancellable
  // (KAN-650). Active/trialing still wins when both exist. `unpaid` is
  // deliberately absent — this adapter maps it to `canceled` in _toStatus, so
  // it is not treated as live anywhere else.
  private async _getCancellableBaseSubscription(customer: string) {
    const baseSubs = (await this._listSubscriptions(customer, { expandPrice: true })).filter(
      (s) => !s.metadata?.addon
    );
    return (
      baseSubs.find((s) => s.status === 'active' || s.status === 'trialing') ||
      baseSubs.find((s) => s.status === 'past_due')
    );
  }

  private async _getAddonSubscriptions(customer: string) {
    return (await this._activeSubscriptions(customer)).filter((s) => s.metadata?.addon);
  }

  // A subscription still exists at Stripe unless it was canceled or its
  // incomplete checkout expired. Teardown paths must reach these rows too:
  // past_due/unpaid add-ons are not "active", but they still exist and can
  // bill again once paid.
  private _isCancelable(sub: Stripe.Subscription) {
    return sub.status !== 'canceled' && sub.status !== 'incomplete_expired';
  }

  private async _getAddonSubscriptionsForCancellation(customer: string) {
    const list = await this._listSubscriptions(customer);
    return list.filter((s) => s.metadata?.addon && this._isCancelable(s));
  }

  // ---------------------------------------------------------------- checkout

  async createCheckout(request: PaymentsCheckoutRequest): Promise<PaymentsCheckoutResult> {
    const price = await this._getOrCreatePrice(request.plan, request.period);
    const customer = request.customerRef!;
    const { dub, datafast_session_id, datafast_visitor_id } = request.metadata;

    // Same keys the monolith wrote: service + the subscribe body (billing, period,
    // utm, dub, datafast_*) + userId + the app purchase id + tracking cookie.
    const subscriptionMetadata = {
      service: SERVICE_TAG,
      ...request.metadata,
      billing: request.plan.tier,
      period: request.period,
      userId: request.userId,
      uniqueId: request.identifier,
      ud: request.trackingRef ?? '',
    };
    const dubMetadata = dub ? { dubCustomerExternalId: request.userId, dubClickId: dub } : undefined;

    if (request.mode === 'embedded') {
      try {
        await this.stripe.customers.update(customer, {
          email: this._email(request.email),
          ...(dubMetadata ? { metadata: dubMetadata } : {}),
        });
      } catch (err) {
        /* best effort — a stale customer record must not block checkout */
      }

      // Auto-apply promotion codes only for monthly plans.
      const autoApplyCoupon =
        request.period === 'MONTHLY' ? await this._findAutoApplyPromotionCode() : null;

      const { client_secret } = await this.stripe.checkout.sessions.create({
        ui_mode: 'custom',
        customer,
        return_url: request.returnUrls.success,
        mode: 'subscription',
        subscription_data: {
          ...(request.allowTrial ? { trial_period_days: 30 } : {}),
          metadata: subscriptionMetadata,
        },
        ...(datafast_session_id && datafast_visitor_id
          ? { metadata: { datafast_visitor_id, datafast_session_id } }
          : {}),
        allow_promotion_codes: request.period === 'MONTHLY',
        line_items: [{ price: price.id, quantity: 1 }],
      });

      return {
        kind: 'client_secret',
        clientSecret: client_secret!,
        ...(autoApplyCoupon ? { autoApplyCoupon } : {}),
      };
    }

    if (dubMetadata) {
      await this.stripe.customers.update(customer, { metadata: dubMetadata });
    }
    const { url } = await this.stripe.checkout.sessions.create({
      customer,
      cancel_url: request.returnUrls.cancel,
      success_url: request.returnUrls.success,
      mode: 'subscription',
      subscription_data: {
        ...(request.allowTrial ? { trial_period_days: 30 } : {}),
        metadata: subscriptionMetadata,
      },
      allow_promotion_codes: request.period === 'MONTHLY',
      line_items: [{ price: price.id, quantity: 1 }],
    });
    return { kind: 'redirect', url: url! };
  }

  /**
   * Find an active promotion code with autoapply: true metadata.
   * Only returns codes that are active and not expired; the code string (not
   * the id) is what the embedded checkout applies client-side.
   */
  private async _findAutoApplyPromotionCode(): Promise<string | null> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const isUsable = (promoCode: Stripe.PromotionCode): boolean => {
        const coupon =
          typeof promoCode.promotion.coupon === 'string' ? null : promoCode.promotion.coupon;
        const autoApply = Object.assign({}, promoCode.metadata, coupon?.metadata)?.autoapply;
        if (autoApply !== 'true') return false;
        if (promoCode.expires_at && promoCode.expires_at < now) return false;
        if (coupon?.redeem_by && coupon.redeem_by < now) return false;
        if (promoCode.max_redemptions && promoCode.times_redeemed >= promoCode.max_redemptions) {
          return false;
        }
        return true;
      };
      const promotionCodes = await this._paginate(
        (startingAfter) =>
          this.stripe.promotionCodes.list({
            active: true,
            limit: 100,
            ...(startingAfter ? { starting_after: startingAfter } : {}),
          }),
        (page) => page.some(isUsable),
      );
      return promotionCodes.find(isUsable)?.code ?? null;
    } catch {
      return null;
    }
  }

  async changePlan(request: PaymentsPlanChangeRequest): Promise<PaymentsPlanChangeResult> {
    const customer = request.customerRef;
    // A plan change must never resume a subscription the customer cancelled:
    // omitting `cancel_at_period_end` leaves the scheduled cancellation intact.
    // Resuming is the explicit `/billing/resume` action only.

    if (request.direction === 'upgrade') {
      const price = await this._getOrCreatePrice(request.plan, request.period);
      const baseSub = await this._getBaseSubscription(customer);
      if (!baseSub) {
        return { kind: 'portal', url: await this.manageUrl(customer, request.metadata.returnUrl || '') };
      }
      try {
        await this.stripe.subscriptions.update(baseSub.id, {
          metadata: {
            ...request.metadata,
            service: SERVICE_TAG,
            billing: request.plan.tier,
            period: request.period,
            userId: request.userId,
            id: request.identifier,
            ud: request.identifier,
            // An upgrade abandons any scheduled downgrade. Stripe metadata
            // updates preserve unspecified keys, and an empty string deletes a
            // key — without this the old `pendingTier` survives and the next
            // subscription snapshot writes it back into Postmill.
            pendingTier: '',
          },
          proration_behavior: 'always_invoice',
          items: [{ id: baseSub.items.data[0].id, price: price.id, quantity: 1 }],
        });
        return { kind: 'applied' };
      } catch (err) {
        const url = await this.manageUrl(customer, request.metadata.returnUrl || '');
        return { kind: 'portal', url };
      }
    }

    if (request.direction === 'undo') {
      // Cancelling a scheduled downgrade: the earlier downgrade swapped the
      // renewal price immediately with no proration, so restore the current
      // tier's price with no proration too. Unset `pendingTier` (an empty string
      // deletes the key) so a later snapshot cannot resurrect the downgrade.
      const baseSub = await this._getBaseSubscription(customer);
      if (!baseSub) {
        throw new Error('No active base subscription to undo');
      }
      const period: PaymentsPeriod =
        baseSub.items.data[0]?.price?.recurring?.interval === 'year' ? 'YEARLY' : 'MONTHLY';
      const currentPrice = await this._getOrCreatePrice(request.plan, period);
      await this.stripe.subscriptions.update(baseSub.id, {
        proration_behavior: 'none',
        items: [{ id: baseSub.items.data[0].id, price: currentPrice.id, quantity: 1 }],
        metadata: {
          ...(baseSub.metadata || {}),
          service: SERVICE_TAG,
          billing: request.plan.tier,
          period,
          uniqueId: baseSub.metadata?.uniqueId || request.identifier,
          pendingTier: '',
        },
      });
      return { kind: 'applied' };
    }

    // Downgrade: swap the price now (no proration) and tag the pending tier so
    // the next `customer.subscription.updated` keeps the current entitlements
    // until the renewal invoice applies the lower tier.
    const baseSub = await this._getBaseSubscription(customer);
    if (!baseSub) {
      throw new Error('No active base subscription to downgrade');
    }
    const period: PaymentsPeriod =
      baseSub.items.data[0]?.price?.recurring?.interval === 'year' ? 'YEARLY' : 'MONTHLY';
    const newPrice = await this._getOrCreatePrice(request.plan, period);
    const uniqueId = baseSub.metadata?.uniqueId || request.identifier;
    await this.stripe.subscriptions.update(baseSub.id, {
      proration_behavior: 'none',
      items: [{ id: baseSub.items.data[0].id, price: newPrice.id, quantity: 1 }],
      metadata: {
        ...(baseSub.metadata || {}),
        service: SERVICE_TAG,
        billing: request.currentTier,
        period,
        uniqueId,
        pendingTier: request.plan.tier,
      },
    });
    return { kind: 'pending', tier: request.plan.tier };
  }

  async commitPendingTier(
    customerRef: string,
    tier: PaymentsTier,
    providerSubscriptionRef?: string,
  ): Promise<void> {
    const sub = providerSubscriptionRef
      ? await this.stripe.subscriptions.retrieve(providerSubscriptionRef)
      : await this._getBaseSubscription(customerRef);
    if (!sub) {
      return;
    }
    // Stripe metadata updates merge, so an existing `pendingTier` survives
    // unless explicitly unset (an empty value removes the key). Leaving it
    // behind lets a later subscription snapshot resurrect the downgrade we just
    // committed.
    await this.stripe.subscriptions.update(sub.id, {
      metadata: { ...sub.metadata, billing: tier, pendingTier: '' },
    });
  }

  async previewProration(input: {
    customerRef: string;
    plan: PaymentsPlanPrice;
    period: PaymentsPeriod;
  }): Promise<{ amountCents: number }> {
    const price = await this._getOrCreatePrice(input.plan, input.period);
    const baseSub = await this._getBaseSubscription(input.customerRef);
    if (!baseSub) {
      return { amountCents: 0 };
    }
    try {
      const preview = await this.stripe.invoices.createPreview({
        customer: input.customerRef,
        subscription: baseSub.id,
        subscription_details: {
          proration_behavior: 'create_prorations',
          billing_cycle_anchor: 'now',
          items: [{ id: baseSub.items.data[0]?.id, price: price.id, quantity: 1 }],
          proration_date: Math.floor(Date.now() / 1000),
        },
      });
      return { amountCents: preview?.amount_remaining ?? 0 };
    } catch {
      return { amountCents: 0 };
    }
  }

  async setCancelAtPeriodEnd(customerRef: string, cancel: boolean | 'toggle') {
    const baseSub = await this._getCancellableBaseSubscription(customerRef);
    const addonSubs = await this._getAddonSubscriptionsForCancellation(customerRef);
    if (!baseSub) {
      throw new Error('No active subscription found');
    }
    const wantCancel = cancel === 'toggle' ? !baseSub.cancel_at_period_end : cancel;

    if (!wantCancel) {
      const { cancel_at } = await this.stripe.subscriptions.update(baseSub.id, {
        cancel_at_period_end: false,
        metadata: { service: SERVICE_TAG },
      });
      await Promise.all(
        addonSubs.map((s) =>
          s.cancel_at_period_end
            ? this.stripe.subscriptions.update(s.id, { cancel_at_period_end: false })
            : Promise.resolve(),
        ),
      );
      return {
        cancelAt: cancel_at ? new Date(cancel_at * 1000) : null,
        cancelAtPeriodEnd: false,
        canceledNow: false,
      };
    }

    // A failed latest payment means there is nothing to keep alive — cancel now.
    // A failed renewal already makes the subscription `past_due`. On an active
    // subscription an `open` latest invoice is a payment still processing
    // (SEPA, ACH), so only a written-off (`uncollectible`) one counts. The list
    // returns `latest_invoice` as an id, so fetch it only when it can matter.
    const latestInvoice =
      baseSub.status !== 'past_due' && typeof baseSub.latest_invoice === 'string'
        ? await this.stripe.invoices.retrieve(baseSub.latest_invoice)
        : null;
    const hasFailedPayment =
      baseSub.status === 'past_due' || latestInvoice?.status === 'uncollectible';
    if (hasFailedPayment) {
      await this.stripe.subscriptions.cancel(baseSub.id);
      await Promise.all(addonSubs.map((s) => this.stripe.subscriptions.cancel(s.id)));
      return { cancelAt: new Date(), cancelAtPeriodEnd: false, canceledNow: true };
    }

    const { cancel_at } = await this.stripe.subscriptions.update(baseSub.id, {
      cancel_at_period_end: true,
      metadata: { service: SERVICE_TAG },
    });
    await Promise.all(
      addonSubs.map((s) =>
        // `incomplete` subscriptions only accept metadata/default_source updates,
        // so cancel_at_period_end is rejected. They also have no paid period to
        // run out; cancel instead so a pending first payment can't start a
        // subscription that outlives the base.
        s.status === 'incomplete'
          ? this.stripe.subscriptions.cancel(s.id)
          : this.stripe.subscriptions.update(s.id, { cancel_at_period_end: true }),
      ),
    );
    return {
      cancelAt: cancel_at ? new Date(cancel_at * 1000) : null,
      cancelAtPeriodEnd: true,
      canceledNow: false,
    };
  }

  async cancelNow(customerRef: string): Promise<PaymentsCancelResult> {
    let subscriptions: Stripe.Subscription[];
    try {
      subscriptions = (await this._listSubscriptions(customerRef)).filter((s) =>
        this._isCancelable(s),
      );
    } catch (err) {
      // The customer is already gone from Stripe (deleted account/data). There
      // is nothing left to cancel, so this is a confirmed teardown — not an
      // auth/network failure, which still throws.
      if (this._isStripeNotFound(err)) {
        return { canceled: false };
      }
      throw err;
    }
    if (!subscriptions.length) {
      return { canceled: false };
    }
    // Tear down the base AND every add-on. Cancelling one arbitrary row (the
    // list is newest-first, so usually an add-on) left the rest billing while
    // the caller deleted the org's subscription row (KAN-711). Handle a raced
    // 404 per row so one lost race cannot hide another row's real error.
    const cancelled = await Promise.all(
      subscriptions.map((s) =>
        this.stripe.subscriptions.cancel(s.id).then(
          () => true,
          (err) => {
            if (this._isStripeNotFound(err)) {
              return false;
            }
            throw err;
          },
        ),
      ),
    );
    return { canceled: cancelled.some(Boolean) };
  }

  async cancelSubscription(
    customerRef: string,
    providerSubscriptionRef: string,
  ): Promise<PaymentsCancelResult> {
    let sub: Stripe.Subscription;
    try {
      sub = await this.stripe.subscriptions.retrieve(providerSubscriptionRef);
    } catch (err) {
      if (this._isStripeNotFound(err)) {
        return { canceled: false };
      }
      throw err;
    }
    const owner = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
    // Only cancel a Postmill-owned subscription belonging to this customer that
    // can still bill — never a foreign app's subscription or a terminal row.
    if (
      sub.metadata?.service !== SERVICE_TAG ||
      (owner && owner !== customerRef) ||
      !this._isCancelable(sub)
    ) {
      return { canceled: false };
    }
    try {
      await this.stripe.subscriptions.cancel(providerSubscriptionRef);
      return { canceled: true };
    } catch (err) {
      if (this._isStripeNotFound(err)) {
        return { canceled: false };
      }
      throw err;
    }
  }

  private _isStripeNotFound(err: unknown): boolean {
    const error = err as { statusCode?: number; code?: string };
    return error?.statusCode === 404 || error?.code === 'resource_missing';
  }

  async finishTrial(customerRef: string): Promise<void> {
    const baseSub = (await this._listSubscriptions(customerRef, { status: 'trialing' })).find(
      (f) => f.status === 'trialing' && !f.metadata?.addon,
    );
    if (!baseSub) {
      // The trial already ended at Stripe but the webhook that clears
      // `Organization.isTrialing` has not landed yet — there is nothing left to
      // finish, so treat a repeat request as a no-op.
      return;
    }
    await this.stripe.subscriptions.update(baseSub.id, { trial_end: 'now' });
  }

  async checkDiscount(customerRef: string): Promise<boolean> {
    if (!process.env.STRIPE_DISCOUNT_ID) {
      return false;
    }
    // A customer can be shared with another application on the same Stripe
    // account. Only Postmill-owned charges may satisfy the discount threshold;
    // the foreign charge may be the newest one on the customer.
    const charges = await this.stripe.charges.list({ customer: customerRef, limit: 100 });
    let hasQualifyingOwnedCharge = false;
    for (const charge of charges.data) {
      if (charge.status !== 'succeeded' || charge.amount <= 1000) {
        continue;
      }
      if (await this._chargeIsOwned(charge, true)) {
        hasQualifyingOwnedCharge = true;
        break;
      }
    }
    if (!hasQualifyingOwnedCharge) {
      return false;
    }
    const current = await this._getBaseSubscription(customerRef, true);
    if (!current) {
      return false;
    }
    if (current.items.data[0]?.price.recurring?.interval === 'year' || current.discounts.length) {
      return false;
    }
    return true;
  }

  async applyDiscount(customerRef: string): Promise<boolean> {
    // The monolith forgot to await this check, so it was always truthy.
    if (!(await this.checkDiscount(customerRef))) {
      return false;
    }
    const current = await this._getBaseSubscription(customerRef, true);
    if (!current) {
      return false;
    }
    await this.stripe.subscriptions.update(current.id, {
      discounts: [{ coupon: process.env.STRIPE_DISCOUNT_ID! }],
    });
    return true;
  }

  async manageUrl(customerRef: string | null, returnUrl: string): Promise<string> {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: customerRef!,
      return_url: returnUrl,
    });
    return session.url;
  }

  // ---------------------------------------------------------------- add-ons

  /**
   * Stripe deduplicates identical creates with the same key (and retries the
   * same key automatically). The key is stable for a purchase generation derived
   * from the latest terminal or incomplete add-on subscription (or `initial`
   * before any purchase), not wall-clock time: a retry after the orchestrator
   * lock expired still dedupes against the first attempt, while a later
   * re-purchase after the previous add-on was canceled gets a new key so
   * Stripe's 24h idempotency window cannot return the canceled subscription.
   * Treating an `incomplete` subscription as the current generation means the
   * attempt that cancels it and a retry that finds it already canceled derive
   * the same replacement key, so Stripe creates at most one replacement while
   * the fresh create still differs from the key that created the incomplete row.
   */
  private async _addonPurchaseGeneration(customer: string, type: string): Promise<string> {
    const generationRows = (await this._listSubscriptions(customer, { status: 'all' }))
      .filter(
        (sub) =>
          sub.metadata?.addon === type &&
          (sub.status === 'canceled' ||
            sub.status === 'incomplete_expired' ||
            sub.status === 'incomplete'),
      )
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || b.id.localeCompare(a.id));
    return generationRows[0]?.id ?? 'initial';
  }

  private async _addonCreateIdempotencyKey(customerRef: string, type: string): Promise<string> {
    const generation = await this._addonPurchaseGeneration(customerRef, type);
    return `postmill-addon:${customerRef}:${type}:${generation}`;
  }

  async upsertAddon(customerRef: string, addon: PaymentsAddonSpec, packs: number): Promise<void> {
    const quantity = Math.max(1, Math.floor(packs));
    // KAN-1530: never resume or start an add-on while the base is scheduled to
    // cancel. Postmill's `cancelAt` can lag Stripe (a portal cancel whose webhook
    // has not been applied yet), so check the vendor state too.
    const base = await this._getBaseSubscription(customerRef);
    if (base?.cancel_at_period_end || base?.cancel_at) {
      throw new Error('Add-ons cannot be changed while the subscription is scheduled to cancel');
    }
    // Use the non-terminal lookup: a past_due/unpaid/incomplete add-on still
    // exists and must be updated or canceled, never duplicated by a create.
    const existing = (await this._getAddonSubscriptionsForCancellation(customerRef)).find(
      (s) => s.metadata?.addon === addon.type,
    );
    if (existing?.status === 'incomplete') {
      // `incomplete` subscriptions only accept metadata/default_source updates,
      // so cancel_at_period_end and item updates are rejected (KAN-711). They
      // never provided capacity; cancel the stale row and create a fresh one.
      // Its id is part of the purchase generation, so the replacement key is
      // stable whether the retry sees it incomplete or already canceled.
      await this.stripe.subscriptions.cancel(existing.id);
    } else if (existing) {
      const currentQuantity = existing.items.data[0]?.quantity ?? 1;
      await this.stripe.subscriptions.update(existing.id, {
        cancel_at_period_end: false,
        items: [{ id: existing.items.data[0].id, quantity }],
        metadata: { service: SERVICE_TAG, addon: addon.type },
        // Charge an increase immediately so added capacity is paid up front.
        // A reduction takes effect without proration: no credit is issued for
        // the unused time, so packs cannot be raised, consumed and lowered for
        // a prorated refund on the next invoice (KAN-2795).
        ...(quantity > currentQuantity
          ? { proration_behavior: 'always_invoice' as const }
          : quantity < currentQuantity
            ? { proration_behavior: 'none' as const }
            : {}),
      });
      return;
    }
    const price = await this._getOrCreateAddonPrice(addon);
    // A checkout-created base subscription carries the saved card on the
    // subscription, not necessarily as the customer's default. Inherit it so
    // the add-on's first invoice can be charged immediately.
    const basePaymentMethodRef = base?.default_payment_method;
    const defaultPaymentMethod =
      typeof basePaymentMethodRef === 'string'
        ? basePaymentMethodRef
        : basePaymentMethodRef?.id;
    const created = await this.stripe.subscriptions.create(
      {
        customer: customerRef,
        items: [{ price: price.id, quantity }],
        metadata: { service: SERVICE_TAG, addon: addon.type },
        ...(defaultPaymentMethod ? { default_payment_method: defaultPaymentMethod } : {}),
      },
      {
        idempotencyKey: await this._addonCreateIdempotencyKey(customerRef, addon.type),
      },
    );
    // `allow_incomplete` can return a created incomplete subscription instead
    // of throwing when the first invoice cannot be paid. Without this check the
    // endpoint would answer ok while listAddonQuantities grants no capacity.
    if (created?.status !== 'active') {
      throw new Error(
        `Add-on subscription ${created?.id ?? addon.type} was created with status ${
          created?.status ?? 'unknown'
        }; expected active`
      );
    }
  }

  async cancelAddon(customerRef: string, type: string): Promise<void> {
    const matches = (await this._getAddonSubscriptionsForCancellation(customerRef)).filter(
      (s) => s.metadata?.addon === type,
    );
    await Promise.all(
      matches.map((s) =>
        s.status === 'incomplete'
          ? this.stripe.subscriptions.cancel(s.id)
          : this.stripe.subscriptions.update(s.id, {
              cancel_at_period_end: true,
              metadata: { service: SERVICE_TAG, addon: type },
            }),
      ),
    );
  }

  async cancelAddons(customerRef: string): Promise<void> {
    const addons = (await this._listSubscriptions(customerRef)).filter(
      (s) =>
        s.metadata?.service === SERVICE_TAG &&
        !!s.metadata?.addon &&
        s.status !== 'canceled' &&
        s.status !== 'incomplete_expired',
    );
    await Promise.all(addons.map((s) => this.stripe.subscriptions.cancel(s.id)));
  }

  async listAddonQuantities(customerRef: string): Promise<Record<string, number>> {
    const quantities: Record<string, number> = {};
    for (const sub of await this._getAddonSubscriptions(customerRef)) {
      const type = sub.metadata?.addon;
      if (!type) continue;
      quantities[type] = (quantities[type] || 0) + (sub.items.data[0]?.quantity ?? 1);
    }
    return quantities;
  }

  async listPastDueAddonTypes(customerRef: string): Promise<string[]> {
    const addons = (await this._listSubscriptions(customerRef, { status: 'past_due' })).filter(
      (s) => s.status === 'past_due' && s.metadata?.addon,
    );
    return [...new Set(addons.map((s) => s.metadata!.addon as string))];
  }

  // ---------------------------------------------------------------- charges

  private _chargeCustomerId(charge: Stripe.Charge): string | undefined {
    const customer = charge.customer;
    if (!customer) {
      return undefined;
    }
    return typeof customer === 'string' ? customer : customer.id;
  }

  /**
   * `Charge.invoice` was removed in API 2025-03-31.basil, and a subscription's
   * `service` tag lives on the subscription (copied to the invoice's
   * `parent.subscription_details.metadata`). A one-off charge may carry the tag
   * on its payment intent instead. Treat anything we cannot prove is ours as
   * foreign: one Stripe customer can carry charges from several applications,
   * so showing or counting an unowned charge would leak another app's billing
   * into this org.
   */
  private async _chargeIsOwned(
    charge: Stripe.Charge,
    propagateTransient = false,
    cache: ChargeLookupCache = createChargeLookupCache(),
  ): Promise<boolean> {
    if (charge.metadata?.service === SERVICE_TAG) {
      return true;
    }
    const invoice = await this._resolveInvoice(
      (charge as any).invoice,
      cache,
      propagateTransient,
    );
    if (invoice && (await this._invoiceIsOwned(invoice, cache, propagateTransient))) {
      return true;
    }

    const paymentIntentId = this._chargePaymentIntentId(charge);
    if (!paymentIntentId) {
      return false;
    }
    const paymentIntent = await this._resolvePaymentIntent(
      (charge as any).payment_intent,
      cache,
      propagateTransient,
    );
    if (paymentIntent?.metadata?.service === SERVICE_TAG) {
      return true;
    }

    // Current API: follow the charge's payment intent to its invoice payment,
    // then apply the subscription ownership rule the webhook path uses.
    const linkedInvoice = await this._invoiceForPaymentIntent(
      paymentIntentId,
      cache,
      propagateTransient,
    );
    return (
      !!linkedInvoice && (await this._invoiceIsOwned(linkedInvoice, cache, propagateTransient))
    );
  }

  private _chargePaymentIntentId(charge: Stripe.Charge): string | undefined {
    const ref = (charge as any).payment_intent;
    if (!ref) {
      return undefined;
    }
    return typeof ref === 'string' ? ref : ref.id;
  }

  /**
   * Ownership lookups treat a Stripe 404/resource_missing as a proven-absent
   * resource and fail closed (not ours). Any other failure (timeout, 5xx, auth)
   * is indeterminate: billing history and discount checks propagate it so the
   * caller can retry instead of silently dropping owned charges, while refunds
   * keep failing closed because an unproven charge must never be refunded.
   */
  private _ownershipLookupFallback<T>(
    err: unknown,
    fallback: T,
    propagateTransient: boolean,
  ): T {
    if (propagateTransient && !this._isStripeNotFound(err)) {
      throw err;
    }
    return fallback;
  }

  private _resolveInvoice(
    ref: unknown,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<Stripe.Invoice | null> {
    if (!ref) {
      return Promise.resolve(null);
    }
    if (typeof ref === 'object') {
      return Promise.resolve(
        (ref as Stripe.DeletedInvoice).deleted ? null : (ref as Stripe.Invoice),
      );
    }
    if (typeof ref !== 'string') {
      return Promise.resolve(null);
    }
    return cached(cache.invoices, ref, async () => {
      try {
        const invoice = await this.stripe.invoices.retrieve(ref);
        return (invoice as any)?.deleted ? null : invoice;
      } catch (err) {
        return this._ownershipLookupFallback(err, null, propagateTransient);
      }
    });
  }

  private _resolvePaymentIntent(
    ref: unknown,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<Stripe.PaymentIntent | null> {
    if (!ref) {
      return Promise.resolve(null);
    }
    if (typeof ref === 'object') {
      return Promise.resolve(ref as Stripe.PaymentIntent);
    }
    if (typeof ref !== 'string') {
      return Promise.resolve(null);
    }
    return cached(cache.paymentIntents, ref, async () => {
      try {
        return await this.stripe.paymentIntents.retrieve(ref);
      } catch (err) {
        return this._ownershipLookupFallback(err, null, propagateTransient);
      }
    });
  }

  private _invoiceIsOwned(
    invoice: Stripe.Invoice,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<boolean> {
    const id = (invoice as any).id;
    if (typeof id === 'string') {
      return cached(cache.invoiceOwnership, id, () =>
        this._resolveInvoiceOwnership(invoice, cache, propagateTransient),
      );
    }
    const objectKey = invoice as unknown as object;
    const existing = cache.invoiceObjectOwnership.get(objectKey);
    if (existing) {
      return existing;
    }
    const promise = this._resolveInvoiceOwnership(invoice, cache, propagateTransient);
    cache.invoiceObjectOwnership.set(objectKey, promise);
    return promise;
  }

  private async _resolveInvoiceOwnership(
    invoice: Stripe.Invoice,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<boolean> {
    const details = (invoice as any).parent?.subscription_details;
    if (details?.metadata?.service === SERVICE_TAG) {
      return true;
    }
    const ref = details?.subscription ?? (invoice as any).subscription;
    if (!ref) {
      return false;
    }
    if (typeof ref === 'object') {
      return ref.metadata?.service === SERVICE_TAG;
    }
    const subscription = await this._resolveSubscription(
      ref as string,
      cache,
      propagateTransient,
    );
    return subscription?.metadata?.service === SERVICE_TAG;
  }

  private _resolveSubscription(
    ref: string,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<Stripe.Subscription | null> {
    return cached(cache.subscriptions, ref, async () => {
      try {
        return await this.stripe.subscriptions.retrieve(ref);
      } catch (err) {
        return this._ownershipLookupFallback(err, null, propagateTransient);
      }
    });
  }

  /**
   * Resolve the vendor subscription a charge paid for and whether it is an
   * add-on. Refunds/disputes must only revoke the live base subscription: a
   * charge can belong to a cancelled duplicate checkout, an add-on invoice, or
   * a subscription the customer has since replaced (`Charge.invoice` is absent
   * in current API versions, so the invoice is resolved through the payment
   * intent when needed).
   */
  private async _chargeSubscriptionInfo(
    charge: Stripe.Charge,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<{ providerSubscriptionRef?: string; isAddon: boolean }> {
    const directInvoice = await this._resolveInvoice(
      (charge as any).invoice,
      cache,
      propagateTransient,
    );
    const paymentIntentId = this._chargePaymentIntentId(charge);
    const invoice =
      directInvoice ??
      (paymentIntentId
        ? await this._invoiceForPaymentIntent(paymentIntentId, cache, propagateTransient)
        : null);
    if (!invoice) {
      return { isAddon: false };
    }
    const details = (invoice as any).parent?.subscription_details;
    const ref = details?.subscription ?? (invoice as any).subscription;
    if (!ref) {
      return { isAddon: false };
    }
    if (typeof ref === 'object') {
      const subscription = ref as Stripe.Subscription;
      const id = typeof subscription.id === 'string' ? subscription.id : undefined;
      if (!id) {
        return { isAddon: false };
      }
      const metadata = subscription.metadata ?? details?.metadata;
      return { providerSubscriptionRef: id, isAddon: !!metadata?.addon };
    }
    if (typeof ref !== 'string') {
      return { isAddon: false };
    }
    const subscription = await this._resolveSubscription(ref, cache, propagateTransient);
    const metadata = subscription?.metadata ?? details?.metadata;
    return { providerSubscriptionRef: ref, isAddon: !!metadata?.addon };
  }

  private _listInvoicePayments(
    paymentIntentId: string,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<any[]> {
    return cached(cache.invoicePayments, paymentIntentId, async () => {
      try {
        const invoicePayments = await this.stripe.invoicePayments.list({
          payment: { type: 'payment_intent', payment_intent: paymentIntentId },
          limit: 100,
          expand: ['data.invoice'],
        });
        return invoicePayments.data ?? [];
      } catch (err) {
        return this._ownershipLookupFallback(err, [], propagateTransient);
      }
    });
  }

  private async _invoiceForPaymentIntent(
    paymentIntentId: string,
    cache: ChargeLookupCache,
    propagateTransient = false,
  ): Promise<Stripe.Invoice | null> {
    for (const invoicePayment of await this._listInvoicePayments(
      paymentIntentId,
      cache,
      propagateTransient,
    )) {
      const invoice = await this._resolveInvoice(
        invoicePayment.invoice,
        cache,
        propagateTransient,
      );
      if (invoice) {
        return invoice;
      }
    }
    return null;
  }

  private async _mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) {
          return;
        }
        results[index] = await fn(items[index]);
      }
    });
    await Promise.all(workers);
    return results;
  }

  private async _ownedCharges(
    charges: Stripe.Charge[],
    cache: ChargeLookupCache = createChargeLookupCache(),
  ): Promise<Stripe.Charge[]> {
    const ownedFlags = await this._mapWithConcurrency(
      charges,
      CHARGE_LOOKUP_CONCURRENCY,
      (charge) => this._chargeIsOwned(charge, true, cache),
    );
    return charges.filter((_, index) => ownedFlags[index]);
  }

  async listCharges(customerRef: string): Promise<PaymentsCharge[]> {
    const charges = await this._paginate((startingAfter) =>
      this.stripe.charges.list({
        customer: customerRef,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    const lookup = createChargeLookupCache();
    const succeeded = await this._ownedCharges(
      charges.filter((f) => f.status === 'succeeded'),
      lookup,
    );

    // Charge.invoice was removed in API 2025-03-31.basil, so the invoice is
    // resolved from the payment intent through the Invoice Payments API.
    const paymentIntentId = (charge: Stripe.Charge) =>
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    const uniqueIntentIds = Array.from(
      new Set(
        succeeded
          .map(paymentIntentId)
          .filter((intentId): intentId is string => !!intentId),
      ),
    );
    const invoicePdfs = await this._mapWithConcurrency(
      uniqueIntentIds,
      CHARGE_LOOKUP_CONCURRENCY,
      (intentId) => this._invoicePdfForPaymentIntent(intentId, lookup),
    );
    const invoicePdfMap: Record<string, string> = {};
    uniqueIntentIds.forEach((intentId, index) => {
      const invoicePdf = invoicePdfs[index];
      if (invoicePdf) {
        invoicePdfMap[intentId] = invoicePdf;
      }
    });

    return succeeded.map((charge) => {
      const intentId = paymentIntentId(charge);
      return {
        id: charge.id,
        amountCents: charge.amount,
        currency: charge.currency,
        createdAt: new Date(charge.created * 1000),
        refunded: charge.refunded,
        amountRefundedCents: charge.amount_refunded,
        description: charge.description,
        receiptUrl: charge.receipt_url || null,
        invoicePdfUrl: (intentId && invoicePdfMap[intentId]) || null,
      };
    });
  }

  /**
   * Resolve the PDF for the invoice paid by a payment intent. `Charge.invoice`
   * no longer exists (removed in API 2025-03-31.basil), and an invoice's
   * payment intent can only be read from the invoice-payments side.
   */
  private async _invoicePdfForPaymentIntent(
    paymentIntentId: string,
    cache: ChargeLookupCache,
  ): Promise<string | null> {
    for (const invoicePayment of await this._listInvoicePayments(paymentIntentId, cache)) {
      const invoice = invoicePayment.invoice;
      if (invoice && typeof invoice !== 'string' && invoice.deleted !== true) {
        const pdf = invoice.invoice_pdf;
        if (pdf) {
          return pdf;
        }
      }
    }
    return null;
  }

  async refund(customerRef: string, chargeIds: string[]) {
    const refunded: string[] = [];
    const failed: string[] = [];
    for (const chargeId of chargeIds) {
      try {
        const charge = await this.stripe.charges.retrieve(chargeId);
        const chargeCustomer =
          typeof charge.customer === 'string' ? charge.customer : charge.customer?.id;
        if (chargeCustomer !== customerRef) {
          failed.push(chargeId);
          continue;
        }
        // A customer can be shared with another application on the same Stripe
        // account. Only refund charges this app can prove it owns; the
        // same-customer check alone still lets another app's charge through.
        if (!(await this._chargeIsOwned(charge))) {
          failed.push(chargeId);
          continue;
        }
        await this.stripe.refunds.create({ charge: chargeId });
        refunded.push(chargeId);
      } catch {
        failed.push(chargeId);
      }
    }
    return { refunded, failed };
  }

  // ---------------------------------------------------------------- orchestrator hooks

  /**
   * Authorise $1 on the latest payment method and void it. A definitive
   * rejection (an issuer decline, or a request Stripe will never accept for
   * this payment method) detaches the method and cancels the subscription at
   * Stripe, so a trial cannot start on a method that will never charge.
   * Transient vendor/network failures are rethrown instead: the payment webhook
   * must stay unrecorded so the vendor can retry the activation.
   */
  async verifyPaymentMethod(input: {
    customerRef: string;
    providerSubscriptionRef: string;
  }): Promise<boolean> {
    const paymentMethods = await this.stripe.paymentMethods.list({ customer: input.customerRef });
    const latestMethod = paymentMethods.data.reduce(
      (prev, current) => (prev.created < current.created ? current : prev),
      { created: -100 } as Stripe.PaymentMethod,
    );
    if (!latestMethod.id) {
      // No card to verify. `false` promises the vendor subscription was
      // cancelled, otherwise the recorded webhook would leave it billing.
      await this.stripe.subscriptions.cancel(input.providerSubscriptionRef);
      return false;
    }
    const detachAndCancel = async () => {
      try {
        await this.stripe.paymentMethods.detach(paymentMethods.data[0].id);
      } catch {
        /* best effort: cancelling the trial is what must succeed */
      }
      // Not swallowed: if the vendor subscription survives, the webhook must
      // stay retryable rather than acknowledging an activation we dropped.
      await this.stripe.subscriptions.cancel(input.providerSubscriptionRef);
    };
    let paymentIntent: Stripe.PaymentIntent;
    try {
      paymentIntent = await this.stripe.paymentIntents.create({
        amount: 100,
        currency: 'usd',
        payment_method: latestMethod.id,
        customer: input.customerRef,
        off_session: true,
        capture_method: 'manual',
        confirm: true,
      });
    } catch (err) {
      // Only a definitive rejection is terminal: an issuer decline, or a request
      // Stripe will never accept for this payment method (for example a debit
      // type that manual capture cannot authorise). Anything else (connection,
      // rate limit, API outage, lock timeout) must leave the trial and card
      // intact for a retry.
      if (this._isDefinitiveCardRejection(err)) {
        await detachAndCancel();
        return false;
      }
      throw err;
    }
    if (paymentIntent.status !== 'requires_capture') {
      await detachAndCancel();
      return false;
    }
    // The card authorised; a failure to void the $1 hold is transient too. Never
    // detach the card or cancel the trial because the void call failed.
    await this.stripe.paymentIntents.cancel(paymentIntent.id);
    return true;
  }

  /**
   * A decline (`StripeCardError`), or a request Stripe will never accept for
   * this payment method (`StripeInvalidRequestError`). `lock_timeout` is a
   * retryable conflict and must stay retryable.
   */
  private _isDefinitiveCardRejection(err: unknown): boolean {
    const error = err as { type?: string; code?: string };
    return (
      error?.type === 'StripeCardError' ||
      (error?.type === 'StripeInvalidRequestError' && error.code !== 'lock_timeout')
    );
  }

  async fetchSubscriptionState(input: {
    customerRef: string;
    providerSubscriptionRef?: string;
  }): Promise<NormalizedSubscriptionState | null> {
    const sub = input.providerSubscriptionRef
      ? await this.stripe.subscriptions.retrieve(input.providerSubscriptionRef)
      : await this._getBaseSubscription(input.customerRef);
    return sub ? this._toState(sub) : null;
  }

  async checkoutStatus(input: {
    customerRef: string | null;
    identifier: string;
  }): Promise<'pending' | 'canceled' | 'unknown'> {
    if (!input.customerRef) {
      return 'unknown';
    }
    const subs = await this._listSubscriptions(input.customerRef);
    if (subs.length === 0) {
      return 'unknown';
    }
    return subs.find((p) => p.metadata.uniqueId === input.identifier)?.canceled_at
      ? 'canceled'
      : 'pending';
  }
}

const _meta = new StripePaymentsAdapter();

export const stripePaymentsModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'payments',
    providerId: _meta.name,
    version: 'v1',
    displayName: 'Stripe',
    status: 'active',
    credentialFields: [],
    capabilities: _meta.capabilities,
    platformConnect: 'env',
    docsUrl: 'https://docs.stripe.com/billing/subscriptions/overview',
    webhookInstructions:
      'Stripe Dashboard → Developers → Webhooks → add `https://<backend>/payments/webhooks/stripe` for customer.subscription.created, customer.subscription.updated, customer.subscription.deleted, customer.subscription.trial_will_end, invoice.upcoming, invoice.payment_succeeded, invoice.payment_failed, charge.refunded, and charge.dispute.created; paste the signing secret into STRIPE_SIGNING_KEY. Set Billing → Subscriptions and emails → Upcoming renewal events to 7 days.',
  },
  create: () => new StripePaymentsAdapter(),
};
