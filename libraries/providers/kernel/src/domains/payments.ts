/**
 * Payments domain — platform-level subscription billing (Stripe, PayPal, the
 * Apple App Store, Google Play, …). Unlike BYOK domains a payments provider is
 * enabled by operator `.env` keys, never per org; `PAYMENTS_PROVIDER` picks
 * the default provider for web checkout.
 *
 * Division of labour:
 * - The **adapter** talks to the vendor only. It creates checkouts, mutates
 *   vendor subscriptions, verifies webhooks/receipts and translates vendor
 *   events into `NormalizedPaymentEvent`s. It never sees the database.
 * - The **orchestrator** (`PaymentsService` in nestjs-libraries) owns every
 *   `Subscription`/`Organization` transition, idempotency, dunning grace,
 *   audit and purchase tracking. `applyEvent()` is the single sink.
 *
 * `checkoutMode` splits providers into two families:
 * - `hosted` / `embedded` — the web app starts the purchase (`createCheckout`).
 * - `native` — a mobile app buys through the store; the server only verifies
 *   the purchase (`verifyPurchase`) and consumes store notifications.
 */

export type PaymentsCheckoutMode = 'hosted' | 'embedded' | 'native';

/** Mirrors `SubscriptionTier` / `pricing.ts` — `libraries/nestjs-libraries/src/payments/payments-tiers.spec.ts` asserts lockstep. */
export type PaymentsTier = 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY';
export type PaymentsPeriod = 'MONTHLY' | 'YEARLY';
export type PaymentsSubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'incomplete'
  | 'past_due'
  | 'canceled';

export interface PaymentsCapabilityFlags {
  checkoutMode: PaymentsCheckoutMode;
  /** `manageUrl` — a vendor-hosted place to change card / see invoices (or the store's subscription page). */
  portal: boolean;
  /** `previewProration` — the vendor can quote the immediate charge of a plan change. */
  proration: boolean;
  /** `upsertAddon` / `cancelAddon` / `cancelAddons` / `listAddonQuantities`. */
  addons: boolean;
  /** `listCharges` + `refund`. */
  refunds: boolean;
  /** `checkDiscount` / `applyDiscount` (auto-apply coupon on checkout). */
  promoCodes: boolean;
  /** The vendor runs the free trial (`allowTrial` honoured on checkout; `finishTrial` for web). */
  trials: boolean;
  /** `verifyPaymentMethod` — an authorise-and-void card check on trial subscriptions. */
  cardCheck: boolean;
  /** `listCharges`. */
  chargesHistory: boolean;
  /**
   * `setCancelAtPeriodEnd(ref, true)` keeps the vendor subscription alive until
   * the period end and can be undone. When false the adapter cancels at the
   * vendor immediately and returns the period end as `cancelAt`; the
   * orchestrator keeps the `Subscription` row until then.
   */
  periodEndCancel: boolean;
  /** `changePlan` — the web app can move an existing subscription between tiers. */
  planChange: boolean;
}

/** Browser-safe view of a configured provider. Never carries a secret. */
export interface PaymentsPublicConfig {
  providerId: string;
  checkoutMode: PaymentsCheckoutMode;
  /** Publishable key / client id the checkout UI needs (Stripe publishable key, PayPal client id). */
  publicKey?: string;
  capabilities: PaymentsCapabilityFlags;
}

export interface NormalizedSubscriptionState {
  tier: PaymentsTier;
  period: PaymentsPeriod;
  status: PaymentsSubscriptionStatus;
  /** App-generated purchase id (`Subscription.identifier`), echoed back by the vendor. */
  identifier: string;
  /** Vendor subscription reference: `sub_…`, `I-…`, originalTransactionId, purchaseToken. */
  providerSubscriptionRef: string;
  isTrialing: boolean;
  /** Set when the subscription is scheduled to end (period-end cancel, store auto-renew off). */
  cancelAt?: Date | null;
  /** A downgrade the vendor will apply at the next renewal. */
  pendingTier?: PaymentsTier | null;
  /** Store-side entitlement expiry, when the vendor exposes it. */
  expiresAt?: Date | null;
  /** End of the current free trial, when the vendor exposes it. */
  trialEndsAt?: Date | null;
  /** End of the current paid billing period, when the vendor exposes it. */
  currentPeriodEnd?: Date | null;
  /** Vendor-reported next charge; the orchestrator falls back to the plan price. */
  upcomingAmountCents?: number;
  upcomingCurrency?: string;
}

interface NormalizedEventBase {
  /**
   * Vendor customer/account reference the org is bound to (`Organization.paymentId`):
   * Stripe customer id, PayPal subscription id, Apple originalTransactionId,
   * Google purchaseToken. For Google this is the NEW token after a plan change
   * (`linkedPurchaseToken`) — the orchestrator re-points the org.
   */
  customerRef: string;
  /**
   * Org id the vendor echoed back (Apple `appAccountToken`, Google
   * `obfuscatedExternalAccountId`, PayPal `custom_id`). Used to bind an org on
   * first activation when no `customerRef` is known yet. Trusted only after the
   * adapter verified the vendor signature, and only on `subscription.activated`
   * — the orchestrator never rebinds an org on any other event. Adapters should
   * omit it on cancel/past-due events: by-ref resolution always finds a live
   * binding, and an unknown ref safely no-ops.
   */
  orgIdHint?: string;
  /**
   * The ref this event supersedes, when the vendor rotates refs (Google
   * `linkedPurchaseToken`). Lets the orchestrator move an org's binding from
   * the old ref to `customerRef`; without it, a hint can never re-point an org
   * that is already bound to this provider.
   */
  previousCustomerRef?: string;
}

export type NormalizedPaymentEvent =
  | (NormalizedEventBase & {
      type: 'subscription.activated' | 'subscription.updated';
      state: NormalizedSubscriptionState;
      /**
       * Ask the orchestrator to run `verifyPaymentMethod`. The orchestrator only
       * does so when `capabilities.cardCheck`, the org's `allowTrial` is set and
       * the state is not `incomplete` (an incomplete subscription creates no row).
       */
      requiresCardCheck?: boolean;
    })
  | (NormalizedEventBase & {
      type: 'subscription.past_due';
      providerSubscriptionRef?: string;
    })
  | (NormalizedEventBase & {
      type: 'subscription.canceled';
      /**
       * Vendor subscription ref the event applies to. The orchestrator ignores a
       * cancel whose ref differs from the live row (a delayed event for a replaced
       * subscription).
       */
      providerSubscriptionRef?: string;
      /** App purchase id (`Subscription.identifier`); fallback matcher for legacy rows without a ref. */
      identifier?: string;
      /**
       * Set only on a mid-period cancellation the vendor applied immediately at
       * the subscription level (PayPal `BILLING.SUBSCRIPTION.CANCELLED`) where
       * paid time may still remain. The orchestrator honors it only when the
       * live row for this same ref already carries a future `cancelAt`: the
       * event is recorded and the expiry sweep tears the row down at `cancelAt`.
       * Refund/void/revoke/delete events must NOT set this — they tear down now.
       */
      preservePaidTime?: boolean;
    })
  | (NormalizedEventBase & {
      type: 'payment.succeeded';
      /** Omitted when the vendor does not expose the amount (Google RTDN); the orchestrator falls back to `pricing`. */
      amountCents?: number;
      currency: string;
      isAddon: boolean;
      providerSubscriptionRef?: string;
      /** Live subscription status at payment time — dunning recovery clears grace only on active/trialing. */
      subscriptionStatus?: PaymentsSubscriptionStatus;
      /** `metadata.userId` — attributes the purchase to a user for conversion tracking. */
      userIdHint?: string;
      /** `metadata.ud` — the tracking cookie captured at checkout. */
      trackingRef?: string;
    })
  | (NormalizedEventBase & {
      type: 'payment.failed';
      providerSubscriptionRef?: string;
      /** Add-on failures notify the billing contact without entering organization dunning. */
      isAddon?: boolean;
    })
  | (NormalizedEventBase & {
      type: 'payment.refunded';
      providerChargeRef?: string;
      /**
       * Subscription the refunded charge paid for (omitted when the vendor
       * cannot resolve one). Auto-revocation is scoped to the live base
       * subscription so refunding a cancelled duplicate, add-on, or replaced
       * subscription's charge cannot tear down the live plan.
       */
      providerSubscriptionRef?: string;
      /** True when the charge paid for an add-on subscription rather than the base plan. */
      isAddon?: boolean;
      amountCents?: number;
      currency?: string;
      /** True when the vendor reports the whole charge refunded (not a partial refund). */
      fullRefund: boolean;
    })
  | (NormalizedEventBase & {
      type: 'payment.disputed';
      providerChargeRef?: string;
      /** Subscription the disputed charge paid for (omitted when unresolved). */
      providerSubscriptionRef?: string;
      /** True when the charge paid for an add-on subscription rather than the base plan. */
      isAddon?: boolean;
      providerDisputeRef?: string;
      amountCents?: number;
      currency?: string;
      reason?: string;
    })
  | (NormalizedEventBase & { type: 'addons.changed' })
  | (NormalizedEventBase & {
      type: 'subscription.renewal_upcoming';
      kind: 'trial_end' | 'renewal';
      amountCents: number;
      currency: string;
      chargeDate: Date;
      tier: PaymentsTier;
      period: PaymentsPeriod;
      providerSubscriptionRef?: string;
    });

export interface WebhookReceipt {
  /** Vendor event id — recorded for idempotency (Stripe `evt_…`, PayPal `WH-…`, Apple notificationUUID, Pub/Sub messageId). */
  eventId: string;
  eventType: string;
  /** Empty ⇒ nothing to apply; the event is still recorded and acknowledged unless `skipRecord`. */
  events: NormalizedPaymentEvent[];
  /** Foreign traffic (another app on the same vendor account): acknowledge without a ledger row. */
  skipRecord?: boolean;
  /** Body the webhook controller must return verbatim (defaults to `{ ok: true }`). */
  ackBody?: unknown;
}

/** Signature / token verification failed — the controller answers 401. */
export class PaymentsWebhookVerificationError extends Error {
  constructor(message = 'Webhook verification failed') {
    super(message);
    this.name = 'PaymentsWebhookVerificationError';
  }
}

/** The bound provider cannot do this (e.g. un-cancel on PayPal) — the controller answers 400. */
export class PaymentsUnsupportedOperationError extends Error {
  constructor(
    public readonly provider: string,
    public readonly operation: string,
    message?: string,
  ) {
    super(message ?? `${provider} does not support ${operation}`);
    this.name = 'PaymentsUnsupportedOperationError';
  }
}

/**
 * A plan price as the orchestrator resolves it from `pricing.ts`. Adapters
 * cannot import the pricing table (provider packages depend on the kernel
 * only), so every price-creating call carries the amount explicitly.
 */
export interface PaymentsPlanPrice {
  tier: PaymentsTier;
  monthlyCents: number;
  yearlyCents: number;
  currency: string;
}

export function planUnitAmountCents(plan: PaymentsPlanPrice, period: PaymentsPeriod): number {
  return period === 'MONTHLY' ? plan.monthlyCents : plan.yearlyCents;
}

/** An add-on pack as the orchestrator resolves it from `ADDONS`. */
export interface PaymentsAddonSpec {
  /** `ADDONS` key, e.g. `storage`. */
  type: string;
  /** Vendor-facing product name, e.g. `Postmill Extra Storage`. */
  productName: string;
  /** Monthly price of one pack. */
  unitAmountCents: number;
  currency: string;
}

export interface PaymentsCheckoutRequest {
  /** Existing vendor customer ref, or null on first purchase. */
  customerRef: string | null;
  orgId: string;
  userId: string;
  email: string;
  plan: PaymentsPlanPrice;
  period: PaymentsPeriod;
  allowTrial: boolean;
  /** App-generated purchase id; the vendor must echo it back (`NormalizedSubscriptionState.identifier`). */
  identifier: string;
  trackingRef?: string;
  /** Free-form attribution the adapter forwards as vendor metadata (utm, dub, datafast…). */
  metadata: Record<string, string>;
  returnUrls: { success: string; cancel: string };
  /** `'embedded'` asks for a client-side checkout when the provider supports it. */
  mode: 'embedded' | 'hosted';
}

export type PaymentsCheckoutResult =
  | { kind: 'redirect'; url: string }
  | { kind: 'client_secret'; clientSecret: string; autoApplyCoupon?: string }
  | { kind: 'applied' }
  | { kind: 'portal'; url: string };

export interface PaymentsPlanChangeRequest {
  customerRef: string;
  currentTier: PaymentsTier;
  /** The target plan and its prices (`currentTier` again for an `undo`). */
  plan: PaymentsPlanPrice;
  /** The org's current billing period (adapters may prefer the live vendor interval). */
  period: PaymentsPeriod;
  /**
   * `undo` cancels a scheduled downgrade and restores renewal at `currentTier`;
   * adapters must remove their pending-tier marker and keep proration at none
   * (the downgrade never refunded the period already paid for).
   */
  direction: 'upgrade' | 'downgrade' | 'undo';
  identifier: string;
  userId: string;
  metadata: Record<string, string>;
}

export type PaymentsPlanChangeResult =
  | { kind: 'applied' }
  | { kind: 'pending'; tier: PaymentsTier }
  | { kind: 'redirect'; url: string }
  | { kind: 'portal'; url: string };

export interface PaymentsCharge {
  id: string;
  amountCents: number;
  currency: string;
  createdAt: Date;
  refunded: boolean;
  amountRefundedCents: number;
  description?: string | null;
  receiptUrl?: string | null;
  invoicePdfUrl?: string | null;
}

export interface PaymentsWebhookInput {
  rawBody: Buffer;
  headers: Record<string, string | undefined>;
  query: Record<string, string>;
}

/**
 * Outcome of an immediate vendor teardown. `canceled: false` is the vendor
 * confirming there was no live subscription left (already canceled, or a 404
 * for an absent customer/subscription), not a transient failure — failures
 * still throw so callers can keep refusing the operation.
 */
export interface PaymentsCancelResult {
  canceled: boolean;
}

export interface PaymentsCapability {
  name: string;
  capabilities: PaymentsCapabilityFlags;
  /** Every env key the adapter reads; the first one is the "enabled" switch. */
  requiredEnvKeys: string[];
  isConfigured(): boolean;
  publicConfig(): PaymentsPublicConfig;

  /** Verify and translate a vendor webhook. Throws `PaymentsWebhookVerificationError` on a bad signature. */
  receiveWebhook(input: PaymentsWebhookInput): Promise<WebhookReceipt>;

  // ---- web checkout (hosted / embedded) ----
  /** Return the vendor customer ref to bind the org to, or null when the vendor has no customer object. */
  ensureCustomer?(input: {
    orgId: string;
    orgName: string;
    email: string;
    existingRef: string | null;
  }): Promise<string | null>;
  createCheckout?(request: PaymentsCheckoutRequest): Promise<PaymentsCheckoutResult>;
  changePlan?(request: PaymentsPlanChangeRequest): Promise<PaymentsPlanChangeResult>;
  /** Called once a pending downgrade has been applied locally, so vendor metadata agrees. */
  commitPendingTier?(
    customerRef: string,
    tier: PaymentsTier,
    providerSubscriptionRef?: string,
  ): Promise<void>;
  previewProration?(input: {
    customerRef: string;
    plan: PaymentsPlanPrice;
    period: PaymentsPeriod;
  }): Promise<{ amountCents: number }>;
  /**
   * `true` schedules the cancel and `false` resumes; the application service
   * always uses these explicit actions. `'toggle'` remains available at the
   * adapter boundary for compatibility. `canceledNow` means the
   * adapter cancelled immediately (e.g. the last payment already failed) and
   * the orchestrator must drop the subscription row.
   */
  setCancelAtPeriodEnd?(
    customerRef: string,
    cancel: boolean | 'toggle',
  ): Promise<{ cancelAt: Date | null; cancelAtPeriodEnd: boolean; canceledNow: boolean }>;
  /** Immediate teardown; reports whether the vendor still had anything to cancel. */
  cancelNow?(customerRef: string): Promise<PaymentsCancelResult>;
  /**
   * Cancel one specific subscription at the vendor without touching the org's
   * other subscriptions on the same customer (used to stop a duplicate
   * subscription created by a second completed checkout). Reports whether the
   * vendor still had anything to cancel; absent on providers whose vendors
   * cannot cancel server-side (the native stores).
   */
  cancelSubscription?(
    customerRef: string,
    providerSubscriptionRef: string,
  ): Promise<PaymentsCancelResult>;
  finishTrial?(customerRef: string): Promise<void>;
  checkDiscount?(customerRef: string): Promise<boolean>;
  applyDiscount?(customerRef: string): Promise<boolean>;
  manageUrl?(customerRef: string | null, returnUrl: string): Promise<string>;

  // ---- add-ons ----
  upsertAddon?(customerRef: string, addon: PaymentsAddonSpec, packs: number): Promise<void>;
  cancelAddon?(customerRef: string, type: string): Promise<void>;
  /**
   * Immediately cancel every add-on subscription that is not already terminal
   * (`canceled`, `incomplete_expired`). Used when the base subscription ends so
   * separately billed add-ons do not keep charging. Must be idempotent: a repeat
   * call with no live add-ons left resolves without touching the vendor.
   */
  cancelAddons?(customerRef: string): Promise<void>;
  /** Packs per add-on type (keys are `ADDONS` keys); absent types mean 0. */
  listAddonQuantities?(customerRef: string): Promise<Record<string, number>>;
  /**
   * Add-on types whose vendor subscription is `past_due` (in dunning). The
   * orchestrator preserves their previously paid capacity during dunning instead
   * of treating their absence from `listAddonQuantities` as a decrease.
   */
  listPastDueAddonTypes?(customerRef: string): Promise<string[]>;

  // ---- charges ----
  listCharges?(customerRef: string): Promise<PaymentsCharge[]>;
  refund?(
    customerRef: string,
    chargeIds: string[],
  ): Promise<{ refunded: string[]; failed: string[] }>;

  // ---- orchestrator hooks ----
  /**
   * Authorise-and-void card check. `false` is a definitive rejection (a decline,
   * or a request the vendor will never accept for this payment method) and means
   * the adapter already cancelled the vendor subscription. Transient
   * vendor/network failures must throw so the webhook stays unrecorded and
   * retryable; only a definitive rejection may cancel the trial.
   */
  verifyPaymentMethod?(input: {
    customerRef: string;
    providerSubscriptionRef: string;
  }): Promise<boolean>;
  /**
   * Live vendor state, used to guard dunning transitions against out-of-order
   * webhooks. `null` means the vendor definitively has no such subscription;
   * a lookup or verification outage MUST reject so the webhook stays retryable
   * rather than being acknowledged as a successful no-op.
   */
  fetchSubscriptionState?(input: {
    customerRef: string;
    providerSubscriptionRef?: string;
  }): Promise<NormalizedSubscriptionState | null>;
  /** Post-checkout poll: has the purchase identified by `identifier` been abandoned? */
  checkoutStatus?(input: {
    customerRef: string | null;
    identifier: string;
    providerRef?: string;
  }): Promise<'pending' | 'canceled' | 'unknown'>;
  /** Pull the current vendor state as events (for providers whose webhooks lag the redirect). */
  pullSubscription?(providerRef: string): Promise<NormalizedPaymentEvent[]>;

  // ---- native (store) purchases ----
  /** Verify a store purchase handed over by the mobile app and translate it into events. */
  verifyPurchase?(input: { orgId: string; payload: unknown }): Promise<NormalizedPaymentEvent[]>;
}
