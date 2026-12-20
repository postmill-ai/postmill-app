import { metadata as providerMetadata } from './metadata';
import {
  NormalizedPaymentEvent,
  NormalizedSubscriptionState,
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
  PaymentsUnsupportedOperationError,
  PaymentsWebhookInput,
  PaymentsWebhookVerificationError,
  ProviderModule,
  ProviderRuntimeContext,
  SafeFetchPort,
  WebhookReceipt,
  planUnitAmountCents,
} from '@postmill-ai/provider-kernel';

const LIVE_BASE = 'https://api-m.paypal.com';
const SANDBOX_BASE = 'https://api-m.sandbox.paypal.com';
const TIERS: PaymentsTier[] = ['STARTER', 'PRO', 'TEAM', 'AGENCY'];
const PERIODS: PaymentsPeriod[] = ['MONTHLY', 'YEARLY'];
const TRIAL_DAYS = 30;

interface PaypalLink {
  rel: string;
  href: string;
}

function parsePaypalDate(value?: string): Date | null {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Add one plan period to a payment date in UTC, clamping to the last day of a
 * shorter target month (Jan 31 + 1 month = Feb 28/29) to match PayPal's
 * fixed-day billing cycle.
 */
function addBillingPeriod(date: Date, period: PaymentsPeriod): Date {
  const months = period === 'YEARLY' ? 12 : 1;
  const targetIndex = date.getUTCMonth() + months;
  const targetYear = date.getUTCFullYear() + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds()
    )
  );
}

function amountMatches(paidCents: number, expectedCents: number): boolean {
  return Math.abs(paidCents - expectedCents) <= Math.max(1, Math.round(expectedCents * 0.05));
}

interface PaypalSubscription {
  id: string;
  status: string;
  plan_id: string;
  custom_id?: string;
  status_update_time?: string;
  start_time?: string;
  billing_info?: {
    next_billing_time?: string;
    last_payment?: {
      amount?: { currency_code?: string; value?: string };
      time?: string;
    };
    cycle_executions?: Array<{
      tenure_type?: string;
      cycles_remaining?: number;
      cycles_completed?: number;
      current_cycle?: {
        stage?: string;
        period?: { start_time?: string; end_time?: string };
      };
    }>;
  };
  links?: PaypalLink[];
}

interface PaypalPlanInfo {
  tier: PaymentsTier;
  period: PaymentsPeriod;
  amountCents?: number;
  currency?: string;
  /** Plan-list price parsed from the name when PayPal did not return billing cycles. */
  listedAmountCents?: number;
  listedCurrency?: string;
  productId?: string;
}

interface PaypalPlanPriceEntry {
  period: PaymentsPeriod;
  amountCents: number;
  currency: string;
}

/** The sale/capture fields needed to reach the payment that owns its refunds. */
interface PaypalPaymentResource {
  parent_payment?: string;
}

/** PayPal's v1 amount shape (sales/refunds) and v2/dispute money shape. */
interface PaypalAmount {
  total?: string;
  value?: string;
  currency?: string;
  currency_code?: string;
}

/** A v1 sale — the only PayPal payment object that names its subscription. */
interface PaypalSale {
  id?: string;
  state?: string;
  billing_agreement_id?: string;
  amount?: PaypalAmount;
  sale_id?: string;
}

/** A v1 payment: each transaction lists the sale/capture and its refunds. */
interface PaypalPayment {
  transactions?: Array<{
    related_resources?: Array<{
      refund?: {
        state?: string;
        amount?: { total?: string };
        sale_id?: string;
        capture_id?: string;
      };
    }>;
  }>;
}

/** A vendor call that did not complete — retryable, never "not ours". */
class PaypalApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'PaypalApiError';
  }
}

/**
 * PayPal payments adapter — hosted checkout through the PayPal Subscriptions
 * API (Catalog Products → Billing Plans → Subscriptions) over plain REST.
 *
 * What PayPal does differently, and how the flags reflect it:
 * - No customer object: the subscription id (`I-…`) is the org's customer ref
 *   and the org id rides `custom_id` (`<orgId>|<identifier>`) so the first
 *   ACTIVATED webhook can bind the org (`orgIdHint`).
 * - No period-end cancel (`periodEndCancel: false`): cancelling is immediate
 *   at PayPal; the adapter returns the next billing time as `cancelAt` and the
 *   orchestrator keeps access until then.
 * - No portal and no proration preview: PayPal does not prorate plan
 *   revisions, and an approved revision takes effect at the next cycle. The
 *   orchestrator records the target as pending and keeps the paid tier until
 *   the next `payment.succeeded`. No promo codes, no add-ons in v1.
 * - Webhook verification is PayPal's own `verify-webhook-signature` API — the
 *   only outbound URLs are PayPal's, never the attacker-influenced `cert_url`.
 * - Webhooks can lag the approval redirect by minutes; `pullSubscription`
 *   lets the post-checkout poll reconcile from the `subscription_id` PayPal
 *   appends to the return URL.
 */
export class PaypalPaymentsAdapter implements PaymentsCapability {
  readonly name = 'paypal';
  readonly capabilities: PaymentsCapabilityFlags = {
    checkoutMode: 'hosted',
    portal: false,
    proration: false,
    addons: false,
    refunds: true,
    promoCodes: false,
    trials: true,
    cardCheck: false,
    chargesHistory: true,
    periodEndCancel: false,
    planChange: true,
  };
  readonly requiredEnvKeys = ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID'];

  private _token: { value: string; expiresAt: number } | null = null;
  /** plan name → id and the reverse, both memoised per process. */
  private readonly _planIds = new Map<string, string>();
  private readonly _planNames = new Map<string, string>();
  private readonly _planPricing = new Map<string, { amountCents: number; currency: string }>();
  private readonly _planProductIds = new Map<string, string>();
  /** Priced Postmill plans per product, used to verify which period a charge covered. */
  private readonly _productPlanPrices = new Map<string, PaypalPlanPriceEntry[]>();
  /** All Postmill catalog product ids, discovered once for cross-tier plan lookups. */
  private _postmillProductIds: string[] | null = null;
  private readonly _productIds = new Map<string, string>();

  constructor(private readonly _fetch: SafeFetchPort) {}

  private get base(): string {
    return (process.env.PAYPAL_ENV || 'live').toLowerCase() === 'sandbox' ? SANDBOX_BASE : LIVE_BASE;
  }

  isConfigured(): boolean {
    return !!process.env.PAYPAL_CLIENT_ID;
  }

  publicConfig(): PaymentsPublicConfig {
    return {
      providerId: this.name,
      checkoutMode: this.capabilities.checkoutMode,
      publicKey: process.env.PAYPAL_CLIENT_ID,
      capabilities: this.capabilities,
    };
  }

  // ---------------------------------------------------------------- REST plumbing

  private async _accessToken(): Promise<string> {
    if (this._token && this._token.expiresAt > Date.now()) {
      return this._token.value;
    }
    const basic = Buffer.from(
      `${process.env.PAYPAL_CLIENT_ID || ''}:${process.env.PAYPAL_CLIENT_SECRET || ''}`,
    ).toString('base64');
    const res = await this._fetch(`${this.base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) {
      throw new Error(`PayPal token request failed: ${res.status}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this._token = {
      value: body.access_token,
      expiresAt: Date.now() + Math.max(0, body.expires_in - 60) * 1000,
    };
    return body.access_token;
  }

  private async _api<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    retried = false,
  ): Promise<T> {
    const token = await this._accessToken();
    const res = await this._fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401 && !retried) {
      // A cached token PayPal no longer honours — refresh once and retry.
      this._token = null;
      return this._api<T>(method, path, body, extraHeaders, true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PaypalApiError(`PayPal ${method} ${path} failed: ${res.status} ${text}`.trim(), res.status);
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  // ---------------------------------------------------------------- catalog

  private _productName(tier: PaymentsTier): string {
    return `Postmill ${tier}`;
  }

  /**
   * Plan names carry the amount + currency: a `pricing.ts` change therefore
   * creates a fresh plan for new subscribers (existing subscriptions keep the
   * old plan and price — the same grandfathering rule as Stripe).
   */
  private _planName(plan: PaymentsPlanPrice, period: PaymentsPeriod, trial: boolean): string {
    const amount = (planUnitAmountCents(plan, period) / 100).toFixed(2);
    return `Postmill ${plan.tier} ${period} ${amount} ${plan.currency.toUpperCase()}${trial ? ' TRIAL' : ''}`;
  }

  /** Walk every page of a PayPal list endpoint (they page at 20 by default). */
  private async _listAll<T>(path: string, key: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const res = await this._api<Record<string, unknown> & { total_pages?: number }>(
        'GET',
        `${path}${path.includes('?') ? '&' : '?'}page_size=20&page=${page}&total_required=true`,
      );
      items.push(...((res[key] as T[]) || []));
      if (!res.total_pages || page >= res.total_pages) {
        break;
      }
    }
    return items;
  }

  private async _getOrCreateProduct(tier: PaymentsTier): Promise<string> {
    const name = this._productName(tier);
    const cached = this._productIds.get(name);
    if (cached) {
      return cached;
    }
    const products = await this._listAll<{ id: string; name: string }>('/v1/catalogs/products', 'products');
    let product = products.find((p) => p.name === name);
    if (!product) {
      product = await this._api<{ id: string; name: string }>(
        'POST',
        '/v1/catalogs/products',
        { name, type: 'SERVICE', category: 'SOFTWARE' },
        { 'PayPal-Request-Id': `product-${tier}` },
      );
    }
    this._productIds.set(name, product.id);
    return product.id;
  }

  private async _getOrCreatePlan(
    plan: PaymentsPlanPrice,
    period: PaymentsPeriod,
    trial: boolean,
  ): Promise<string> {
    const name = this._planName(plan, period, trial);
    const cached = this._planIds.get(name);
    if (cached) {
      return cached;
    }
    const productId = await this._getOrCreateProduct(plan.tier);
    const plans = await this._listAll<{ id: string; name: string }>(
      `/v1/billing/plans?product_id=${encodeURIComponent(productId)}`,
      'plans',
    );
    let found = plans.find((p) => p.name === name);
    if (!found) {
      const amount = (planUnitAmountCents(plan, period) / 100).toFixed(2);
      const cycles: unknown[] = [];
      if (trial) {
        cycles.push({
          tenure_type: 'TRIAL',
          sequence: 1,
          total_cycles: 1,
          frequency: { interval_unit: 'DAY', interval_count: TRIAL_DAYS },
          pricing_scheme: { fixed_price: { value: '0', currency_code: plan.currency.toUpperCase() } },
        });
      }
      cycles.push({
        tenure_type: 'REGULAR',
        sequence: trial ? 2 : 1,
        total_cycles: 0,
        frequency: { interval_unit: period === 'MONTHLY' ? 'MONTH' : 'YEAR', interval_count: 1 },
        pricing_scheme: { fixed_price: { value: amount, currency_code: plan.currency.toUpperCase() } },
      });
      found = await this._api<{ id: string; name: string }>(
        'POST',
        '/v1/billing/plans',
        {
          product_id: productId,
          name,
          status: 'ACTIVE',
          billing_cycles: cycles,
          payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 3 },
        },
        { 'PayPal-Request-Id': `plan-${plan.tier}-${period}-${trial ? 'trial' : 'paid'}-${amount}` },
      );
    }
    this._planIds.set(name, found.id);
    this._planNames.set(found.id, name);
    this._planProductIds.set(found.id, productId);
    this._planPricing.set(found.id, {
      amountCents: planUnitAmountCents(plan, period),
      currency: plan.currency,
    });
    return found.id;
  }

  /**
   * Reverse-map a plan id to tier/period, fetching the plan on a cache miss.
   * A failed fetch throws (the webhook answers 500 and PayPal redelivers);
   * only a plan that is genuinely not a Postmill plan yields null.
   */
  private async _planTier(planId: string): Promise<PaypalPlanInfo | null> {
    let name = this._planNames.get(planId);
    if (!name) {
      const plan = await this._api<{
        id: string;
        name: string;
        product_id?: string;
        billing_cycles?: Array<{
          tenure_type?: string;
          pricing_scheme?: { fixed_price?: { value?: string; currency_code?: string } };
        }>;
      }>('GET', `/v1/billing/plans/${planId}`);
      name = plan.name;
      this._planNames.set(planId, name);
      if (plan.product_id) {
        this._planProductIds.set(planId, plan.product_id);
      }
      const regular = plan.billing_cycles?.find((cycle) => cycle.tenure_type === 'REGULAR');
      const price = regular?.pricing_scheme?.fixed_price;
      const amount = Number(price?.value);
      if (price?.currency_code && Number.isFinite(amount)) {
        this._planPricing.set(planId, {
          amountCents: Math.round(amount * 100),
          currency: price.currency_code.toLowerCase(),
        });
      }
    }
    const m = /^Postmill (\w+) (MONTHLY|YEARLY)/.exec(name);
    if (!m || !TIERS.includes(m[1] as PaymentsTier) || !PERIODS.includes(m[2] as PaymentsPeriod)) {
      return null;
    }
    // Plan names created by this adapter carry the price (an older plan keeps
    // its grandfathered price in the name), which lets the paid-period
    // fallback compare the last charge with the live (possibly revised) plan.
    const priced = /^Postmill \w+ (?:MONTHLY|YEARLY) (\d+(?:\.\d+)?) ([A-Z]{3})/.exec(name);
    const listedAmountCents = priced ? Math.round(Number(priced[1]) * 100) : undefined;
    const productId = this._planProductIds.get(planId);
    return {
      tier: m[1] as PaymentsTier,
      period: m[2] as PaymentsPeriod,
      ...(productId ? { productId } : {}),
      ...(listedAmountCents !== undefined && Number.isFinite(listedAmountCents)
        ? { listedAmountCents }
        : {}),
      ...(priced ? { listedCurrency: priced[2].toLowerCase() } : {}),
      ...this._planPricing.get(planId),
    };
  }

  // ---------------------------------------------------------------- checkout

  async ensureCustomer(input: { existingRef: string | null }): Promise<string | null> {
    // PayPal has no customer object; the subscription id becomes the ref on activation.
    return input.existingRef;
  }

  async createCheckout(request: PaymentsCheckoutRequest): Promise<PaymentsCheckoutResult> {
    const planId = await this._getOrCreatePlan(request.plan, request.period, request.allowTrial);
    const sub = await this._api<PaypalSubscription>(
      'POST',
      '/v1/billing/subscriptions',
      {
        plan_id: planId,
        custom_id: `${request.orgId}|${request.identifier}`,
        ...(request.email ? { subscriber: { email_address: request.email } } : {}),
        application_context: {
          brand_name: process.env.PAYPAL_BRAND_NAME || 'Postmill',
          user_action: 'SUBSCRIBE_NOW',
          return_url: request.returnUrls.success,
          cancel_url: request.returnUrls.cancel,
        },
      },
      { 'PayPal-Request-Id': `sub-${request.identifier}` },
    );
    const approve = sub.links?.find((l) => l.rel === 'approve')?.href;
    if (!approve) {
      throw new Error('PayPal did not return an approval link');
    }
    return { kind: 'redirect', url: approve };
  }

  async changePlan(request: PaymentsPlanChangeRequest): Promise<PaymentsPlanChangeResult> {
    const planId = await this._getOrCreatePlan(request.plan, request.period, false);
    const revised = await this._api<{ links?: PaypalLink[] }>(
      'POST',
      `/v1/billing/subscriptions/${request.customerRef}/revise`,
      {
        plan_id: planId,
        application_context: {
          brand_name: process.env.PAYPAL_BRAND_NAME || 'Postmill',
          return_url: request.metadata.returnUrl || '',
          cancel_url: request.metadata.returnUrl || '',
        },
      },
    );
    const approve = revised.links?.find((l) => l.rel === 'approve')?.href;
    if (approve) {
      return { kind: 'redirect', url: approve };
    }
    // PayPal applies a revision at the next cycle for upgrades and downgrades
    // alike (revisions are not prorated). Keep both pending until the renewal
    // payment lands; an undo restores the current tier, so it has nothing left
    // to apply at renewal.
    return request.direction === 'undo'
      ? { kind: 'applied' }
      : { kind: 'pending', tier: request.plan.tier };
  }

  async setCancelAtPeriodEnd(customerRef: string, cancel: boolean | 'toggle') {
    const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${customerRef}`);
    const alreadyCancelled = live.status === 'CANCELLED' || live.status === 'EXPIRED';
    if (cancel === false || (cancel === 'toggle' && alreadyCancelled)) {
      throw new PaymentsUnsupportedOperationError(
        this.name,
        'resume',
        'PayPal cannot resume a cancelled subscription — subscribe again instead',
      );
    }
    const cancelAt = await this._resolvePaidThroughAt(live);
    if (live.status === 'ACTIVE' && !cancelAt) {
      // Cancelling now would stop billing with no end date for the expiry cron
      // to act on — paid access forever. Refuse rather than cancel blind.
      throw new Error(`PayPal subscription ${customerRef} has no next_billing_time; cannot schedule its end`);
    }
    if (!alreadyCancelled) {
      await this._api('POST', `/v1/billing/subscriptions/${customerRef}/cancel`, {
        reason: 'Cancelled from Postmill',
      });
    }
    // A subscription already cancelled at PayPal with paid time left (cancel
    // made at paypal.com, or a repeated in-app cancel after the first one
    // cancelled it at the vendor) still keeps access until the paid-through
    // date. Only a cancel with no paid time left tears down immediately.
    if (live.status === 'CANCELLED') {
      if (!cancelAt || cancelAt.getTime() <= Date.now()) {
        return { cancelAt: new Date(), cancelAtPeriodEnd: false, canceledNow: true };
      }
      return { cancelAt, cancelAtPeriodEnd: false, canceledNow: false };
    }
    // A subscription that never became ACTIVE (approval pending, suspended with
    // nothing paid through) has nothing to keep alive.
    if (live.status !== 'ACTIVE' || !cancelAt) {
      return { cancelAt: new Date(), cancelAtPeriodEnd: false, canceledNow: true };
    }
    return { cancelAt, cancelAtPeriodEnd: false, canceledNow: false };
  }

  /** Live vendor state — the orchestrator's dunning guard reads this before opening a grace window. */
  async fetchSubscriptionState(input: { customerRef: string }): Promise<NormalizedSubscriptionState | null> {
    const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${input.customerRef}`);
    return this._toState(live);
  }

  async cancelNow(customerRef: string): Promise<PaymentsCancelResult> {
    try {
      await this._api('POST', `/v1/billing/subscriptions/${customerRef}/cancel`, {
        reason: 'Cancelled from Postmill',
      });
    } catch (err) {
      // PayPal already forgot the subscription (a missed CANCELLED/EXPIRED
      // webhook left only our local row). Confirmed absent; auth/5xx still throw.
      if (err instanceof PaypalApiError && err.status === 404) {
        return { canceled: false };
      }
      throw err;
    }
    return { canceled: true };
  }

  async cancelSubscription(
    _customerRef: string,
    providerSubscriptionRef: string,
  ): Promise<PaymentsCancelResult> {
    // PayPal identifies a subscription by its id alone; the customer ref is the
    // subscription ref on this provider, so cancelling the named one is exact.
    return this.cancelNow(providerSubscriptionRef);
  }

  async finishTrial(_customerRef: string): Promise<void> {
    // A PayPal trial cycle cannot be shortened after approval.
    throw new PaymentsUnsupportedOperationError(this.name, 'finishTrial');
  }

  async checkoutStatus(input: {
    customerRef: string | null;
    identifier: string;
    providerRef?: string;
  }): Promise<'pending' | 'canceled' | 'unknown'> {
    const ref = input.providerRef || input.customerRef;
    if (!ref) {
      return 'unknown';
    }
    try {
      const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${ref}`);
      if (live.status === 'CANCELLED' || live.status === 'EXPIRED') {
        return 'canceled';
      }
      return 'pending';
    } catch {
      return 'unknown';
    }
  }

  /** The post-checkout poll hands us PayPal's `subscription_id`; ACTIVE ⇒ activate now. */
  async pullSubscription(providerRef: string): Promise<NormalizedPaymentEvent[]> {
    const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${providerRef}`);
    if (live.status !== 'ACTIVE') {
      return [];
    }
    const state = await this._toState(live);
    return state ? [{ type: 'subscription.activated', ...this._activationRefs(live), state }] : [];
  }

  // ---------------------------------------------------------------- charges

  async listCharges(customerRef: string): Promise<PaymentsCharge[]> {
    const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${customerRef}`);
    const start = live.start_time || new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString();
    const end = new Date().toISOString();
    const res = await this._api<{
      transactions?: Array<{
        id: string;
        status: string;
        time: string;
        amount_with_breakdown?: { gross_amount?: { value: string; currency_code: string } };
      }>;
    }>(
      'GET',
      `/v1/billing/subscriptions/${customerRef}/transactions?start_time=${encodeURIComponent(start)}&end_time=${encodeURIComponent(end)}`,
    );
    return Promise.all(
      (res.transactions || [])
        .filter((t) => t.status === 'COMPLETED' || t.status === 'PARTIALLY_REFUNDED' || t.status === 'REFUNDED')
        .map(async (t) => {
          const amountCents = Math.round(Number(t.amount_with_breakdown?.gross_amount?.value || 0) * 100);
          const refunded = t.status === 'REFUNDED' || t.status === 'PARTIALLY_REFUNDED';
          return {
            id: t.id,
            amountCents,
            currency: (t.amount_with_breakdown?.gross_amount?.currency_code || 'USD').toLowerCase(),
            createdAt: new Date(t.time),
            refunded,
            // The subscription transaction list only carries the status. A full
            // refund is the whole charge; for a partial one, read the refund
            // records from the payment that owns the transaction.
            amountRefundedCents: !refunded
              ? 0
              : t.status === 'REFUNDED'
                ? amountCents
                : await this._partialRefundedAmountCents(t.id, amountCents),
            description: null,
            receiptUrl: null,
            invoicePdfUrl: null,
          };
        }),
    );
  }

  /**
   * PayPal's subscription transaction list reports PARTIALLY_REFUNDED but not
   * how much. The v1 payment resource does: its related_resources contain one
   * refund entry per refund, each carrying the amount returned to the payer.
   * Only a 404 means the resource shape does not exist; any other failure is a
   * retryable vendor error and must not be turned into a guessed amount. If the
   * resource is genuinely absent, fall back to the charge amount so the flag
   * and amount stay consistent rather than reporting a refunded charge as $0.
   */
  private async _partialRefundedAmountCents(transactionId: string, amountCents: number): Promise<number> {
    let parentPayment: string | undefined;
    for (const path of [`/v1/payments/sale/${transactionId}`, `/v1/payments/capture/${transactionId}`]) {
      try {
        const resource = await this._api<PaypalPaymentResource>('GET', path);
        if (resource.parent_payment) {
          parentPayment = resource.parent_payment;
          break;
        }
      } catch (err) {
        // Not a sale (or not a v1 capture); try the other resource shape.
        if (!(err instanceof PaypalApiError) || err.status !== 404) throw err;
      }
    }
    if (!parentPayment) {
      return amountCents;
    }
    let payment: PaypalPayment;
    try {
      payment = await this._api<PaypalPayment>('GET', `/v1/payments/payment/${parentPayment}`);
    } catch (err) {
      if (!(err instanceof PaypalApiError) || err.status !== 404) throw err;
      return amountCents;
    }
    let refundedCents = 0;
    for (const transaction of payment.transactions || []) {
      for (const related of transaction.related_resources || []) {
        // Pending/failed refunds are not money returned yet.
        if (related.refund?.state && related.refund.state !== 'completed') continue;
        // The payment can carry refunds for sibling sales/captures too.
        const owner = related.refund?.sale_id || related.refund?.capture_id;
        if (owner && owner !== transactionId) continue;
        refundedCents += Math.round(Number(related.refund?.amount?.total || 0) * 100);
      }
    }
    return refundedCents > 0 ? Math.min(refundedCents, amountCents) : amountCents;
  }

  async refund(customerRef: string, chargeIds: string[]) {
    const refunded: string[] = [];
    const failed: string[] = [];
    let ownedIds: Set<string>;
    try {
      ownedIds = new Set((await this.listCharges(customerRef)).map((charge) => charge.id));
    } catch {
      return { refunded, failed: [...chargeIds] };
    }
    for (const id of chargeIds) {
      if (!ownedIds.has(id)) {
        failed.push(id);
        continue;
      }
      try {
        // Subscription payments surface as v1 sales; newer accounts return v2 captures.
        try {
          await this._api('POST', `/v1/payments/sale/${id}/refund`, {});
        } catch {
          await this._api('POST', `/v2/payments/captures/${id}/refund`, {});
        }
        refunded.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { refunded, failed };
  }

  // ---------------------------------------------------------------- webhooks

  async receiveWebhook(input: PaymentsWebhookInput): Promise<WebhookReceipt> {
    const h = (name: string) => input.headers[name] || input.headers[name.toLowerCase()] || '';
    let event: {
      id: string;
      event_type: string;
      resource?: any;
    };
    try {
      event = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      throw new PaymentsWebhookVerificationError('Malformed PayPal webhook body');
    }

    let verification: { verification_status?: string };
    try {
      verification = await this._api('POST', '/v1/notifications/verify-webhook-signature', {
        auth_algo: h('paypal-auth-algo'),
        cert_url: h('paypal-cert-url'),
        transmission_id: h('paypal-transmission-id'),
        transmission_sig: h('paypal-transmission-sig'),
        transmission_time: h('paypal-transmission-time'),
        webhook_id: process.env.PAYPAL_WEBHOOK_ID || '',
        // Must be the payload exactly as delivered — PayPal re-hashes it.
        webhook_event: event,
      });
    } catch (err) {
      // The verification API itself failed — not a forgery verdict. Let the
      // webhook answer 500 so PayPal redelivers once PayPal is back.
      throw new Error(`PayPal webhook verification call failed: ${(err as Error)?.message ?? err}`);
    }
    if (verification?.verification_status !== 'SUCCESS') {
      throw new PaymentsWebhookVerificationError('PayPal webhook signature verification failed');
    }

    const events = await this._translate(event.event_type, event.resource || {});
    return { eventId: event.id, eventType: event.event_type, events };
  }

  /**
   * Activation and recovery-update refs carry the org hint from `custom_id`.
   * The orchestrator only binds from an activation; on an update the hint lets
   * a duplicate checkout's snapshot reach the stale guard and be cancelled.
   * Cancel/past-due/payment events resolve by ref alone.
   */
  private _activationRefs(sub: PaypalSubscription): { customerRef: string; orgIdHint?: string } {
    const orgIdHint = sub.custom_id?.split('|')[0] || undefined;
    return { customerRef: sub.id, ...(orgIdHint ? { orgIdHint } : {}) };
  }

  private _refs(sub: PaypalSubscription): { customerRef: string } {
    return { customerRef: sub.id };
  }

  /** A cancel carries the ref it tears down, so a late event for an old subscription is ignored. */
  private _cancelRefs(sub: PaypalSubscription): {
    customerRef: string;
    providerSubscriptionRef: string;
    identifier?: string;
  } {
    const identifier = sub.custom_id?.split('|')[1];
    return {
      customerRef: sub.id,
      providerSubscriptionRef: sub.id,
      ...(identifier ? { identifier } : {}),
    };
  }

  private _amountCents(amount?: PaypalAmount): number | undefined {
    const raw = amount?.total ?? amount?.value;
    if (raw === undefined) {
      return undefined;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? Math.round(value * 100) : undefined;
  }

  private _currencyCode(amount?: PaypalAmount): string | undefined {
    const code = amount?.currency || amount?.currency_code;
    return code ? code.toLowerCase() : undefined;
  }

  /** A missing sale (404) is authoritative; other vendor failures stay retryable. */
  private async _saleFor(saleId: string): Promise<PaypalSale | null> {
    try {
      return await this._api<PaypalSale>('GET', `/v1/payments/sale/${encodeURIComponent(saleId)}`);
    } catch (err) {
      if (err instanceof PaypalApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * End of the current paid cycle as PayPal reports it. This is the period the
   * customer actually paid for, so it stays correct after an approved plan
   * revision (the live `plan_id` flips to the revised plan immediately while
   * the current cycle is still the old, already-paid one).
   */
  private _cyclePeriodEnd(sub: PaypalSubscription): Date | null {
    let latest: Date | null = null;
    for (const cycle of sub.billing_info?.cycle_executions ?? []) {
      const end = parsePaypalDate(cycle.current_cycle?.period?.end_time);
      if (end && (!latest || end.getTime() > latest.getTime())) {
        latest = end;
      }
    }
    return latest;
  }

  private _observedPlanPrice(plan: PaypalPlanInfo): PaypalPlanPriceEntry[] {
    const amountCents = plan.amountCents ?? plan.listedAmountCents;
    const currency = plan.currency ?? plan.listedCurrency;
    return amountCents && currency ? [{ period: plan.period, amountCents, currency }] : [];
  }

  private _mergePlanPrices(
    base: PaypalPlanPriceEntry[],
    extra: PaypalPlanPriceEntry[],
  ): PaypalPlanPriceEntry[] {
    const merged = [...base];
    for (const entry of extra) {
      if (
        !merged.some(
          (p) =>
            p.period === entry.period &&
            p.amountCents === entry.amountCents &&
            p.currency === entry.currency,
        )
      ) {
        merged.push(entry);
      }
    }
    return merged;
  }

  /** All Postmill catalog product ids, discovered once; a 404 leaves only the live plan's product. */
  private async _allPostmillProductIds(): Promise<string[]> {
    if (this._postmillProductIds) {
      return this._postmillProductIds;
    }
    let products: Array<{ id?: string; name?: string }>;
    try {
      products = await this._listAll<{ id?: string; name?: string }>('/v1/catalogs/products', 'products');
    } catch (err) {
      if (err instanceof PaypalApiError && err.status === 404) {
        return [];
      }
      throw err;
    }
    const ids: string[] = [];
    for (const product of products) {
      if (!product.id || !product.name) continue;
      const m = /^Postmill (\w+)$/.exec(product.name);
      if (!m || !TIERS.includes(m[1] as PaymentsTier)) continue;
      ids.push(product.id);
      this._productIds.set(product.name, product.id);
    }
    this._postmillProductIds = ids;
    return ids;
  }

  /** Priced Postmill plans for one catalog product, cached; a 404 keeps the observed live price. */
  private async _productPlans(
    productId: string,
    observed: PaypalPlanPriceEntry[],
  ): Promise<PaypalPlanPriceEntry[]> {
    const cached = this._productPlanPrices.get(productId);
    if (cached) {
      return this._mergePlanPrices(cached, observed);
    }
    let plans: Array<{ name?: string }>;
    try {
      plans = await this._listAll<{ name?: string }>(
        `/v1/billing/plans?product_id=${encodeURIComponent(productId)}`,
        'plans',
      );
    } catch (err) {
      if (err instanceof PaypalApiError && err.status === 404) {
        this._productPlanPrices.set(productId, observed);
        return observed;
      }
      throw err;
    }
    const prices: PaypalPlanPriceEntry[] = [];
    for (const entry of plans) {
      if (!entry.name) continue;
      const m = /^Postmill (\w+) (MONTHLY|YEARLY) (\d+(?:\.\d+)?) ([A-Z]{3})/.exec(entry.name);
      if (!m || !TIERS.includes(m[1] as PaymentsTier)) continue;
      const amountCents = Math.round(Number(m[3]) * 100);
      if (!Number.isFinite(amountCents) || amountCents <= 0) continue;
      const period = m[2] as PaymentsPeriod;
      const currency = m[4].toLowerCase();
      if (
        !prices.some(
          (p) =>
            p.period === period &&
            p.amountCents === amountCents &&
            p.currency === currency,
        )
      ) {
        prices.push({ period, amountCents, currency });
      }
    }
    const merged = this._mergePlanPrices(prices, observed);
    this._productPlanPrices.set(productId, merged);
    return merged;
  }

  /**
   * Priced Postmill plans across every catalog product, including tiers an
   * older subscription may have been on before an approved revision changed
   * the live plan. Used only when a cancelled subscription has no reported
   * cycle to disambiguate a plan/period revision from a tier-only revision.
   * A 404 leaves only the live plan's observed price, so an unverifiable
   * period change keeps the live period rather than guessing.
   */
  private async _catalogPlanPrices(plan: PaypalPlanInfo): Promise<PaypalPlanPriceEntry[]> {
    const observed = this._observedPlanPrice(plan);
    const productIds = new Set<string>();
    if (plan.productId) {
      productIds.add(plan.productId);
    }
    for (const id of await this._allPostmillProductIds()) {
      productIds.add(id);
    }
    for (const id of this._productIds.values()) {
      productIds.add(id);
    }
    const lists = await Promise.all(
      [...productIds].map((productId) =>
        this._productPlans(productId, productId === plan.productId ? observed : []),
      ),
    );
    let prices: PaypalPlanPriceEntry[] = [];
    for (const list of lists) {
      prices = this._mergePlanPrices(prices, list);
    }
    return this._mergePlanPrices(prices, observed);
  }

  /**
   * Period covered by the last successful payment when PayPal omits both
   * `next_billing_time` and `cycle_executions`. A charge matching the live
   * plan's price paid for the live period. Otherwise the charge only flips to
   * the opposite period when it matches an opposite-period plan price anywhere
   * in the Postmill plan catalog (the old tier may differ after an approved
   * revision) and does not match any live-period price. A charge matching
   * neither — or both, ambiguous — keeps the live period.
   */
  private async _paidPeriodForFallback(
    sub: PaypalSubscription,
    plan: PaypalPlanInfo,
  ): Promise<PaymentsPeriod> {
    const amount = sub.billing_info?.last_payment?.amount;
    const value = Number(amount?.value);
    if (!Number.isFinite(value) || value <= 0) {
      return plan.period;
    }
    const paidCents = Math.round(value * 100);
    const paidCurrency = amount?.currency_code?.toLowerCase();
    const expectedCents = plan.amountCents ?? plan.listedAmountCents;
    const expectedCurrency = plan.currency ?? plan.listedCurrency;
    if (
      expectedCents &&
      (!paidCurrency || !expectedCurrency || paidCurrency === expectedCurrency) &&
      amountMatches(paidCents, expectedCents)
    ) {
      return plan.period;
    }
    const prices = await this._catalogPlanPrices(plan);
    const matches = (entry: PaypalPlanPriceEntry) =>
      (!paidCurrency || entry.currency === paidCurrency) && amountMatches(paidCents, entry.amountCents);
    const matchesLive = prices.some((entry) => entry.period === plan.period && matches(entry));
    const opposite: PaymentsPeriod = plan.period === 'YEARLY' ? 'MONTHLY' : 'YEARLY';
    const matchesOpposite = prices.some((entry) => entry.period === opposite && matches(entry));
    return matchesOpposite && !matchesLive ? opposite : plan.period;
  }

  /**
   * Paid-through date for a subscription. While ACTIVE, `next_billing_time` is
   * authoritative; PayPal omits it once a subscription is CANCELLED, so prefer
   * the current cycle's reported period end and fall back to the last
   * successful payment plus the period that payment covered.
   */
  private async _paidThroughAt(sub: PaypalSubscription, plan: PaypalPlanInfo): Promise<Date | null> {
    const next = parsePaypalDate(sub.billing_info?.next_billing_time);
    if (next) {
      return next;
    }
    const cycleEnd = this._cyclePeriodEnd(sub);
    if (cycleEnd) {
      return cycleEnd;
    }
    const last = parsePaypalDate(sub.billing_info?.last_payment?.time);
    return last ? addBillingPeriod(last, await this._paidPeriodForFallback(sub, plan)) : null;
  }

  private async _resolvePaidThroughAt(sub: PaypalSubscription): Promise<Date | null> {
    const next = parsePaypalDate(sub.billing_info?.next_billing_time);
    if (next) {
      return next;
    }
    const cycleEnd = this._cyclePeriodEnd(sub);
    if (cycleEnd) {
      return cycleEnd;
    }
    const last = parsePaypalDate(sub.billing_info?.last_payment?.time);
    if (!last) {
      return null;
    }
    const plan = await this._planTier(sub.plan_id);
    return plan ? this._paidThroughAt(sub, plan) : null;
  }

  private async _toState(sub: PaypalSubscription): Promise<NormalizedSubscriptionState | null> {
    const plan = await this._planTier(sub.plan_id);
    if (!plan) {
      return null;
    }
    const identifier = sub.custom_id?.split('|')[1] || sub.id;
    const status = this._toStatus(sub.status);
    const cancelAt =
      sub.status === 'CANCELLED' ? await this._paidThroughAt(sub, plan) : null;
    const isTrialing = !!sub.billing_info?.cycle_executions?.some(
      (c) => c.tenure_type === 'TRIAL' && (c.cycles_remaining ?? 0) > 0,
    );
    const nextBillingAt = sub.billing_info?.next_billing_time
      ? new Date(sub.billing_info.next_billing_time)
      : null;
    return {
      tier: plan.tier,
      period: plan.period,
      status,
      identifier,
      providerSubscriptionRef: sub.id,
      isTrialing,
      cancelAt,
      pendingTier: null,
      trialEndsAt: isTrialing ? nextBillingAt : null,
      currentPeriodEnd: nextBillingAt,
      ...(plan.amountCents !== undefined ? { upcomingAmountCents: plan.amountCents } : {}),
      ...(plan.currency ? { upcomingCurrency: plan.currency } : {}),
    };
  }

  private _toStatus(status: string): NormalizedSubscriptionState['status'] {
    switch (status) {
      case 'ACTIVE':
        return 'active';
      case 'SUSPENDED':
        return 'past_due';
      case 'APPROVAL_PENDING':
      case 'APPROVED':
        return 'incomplete';
      default:
        return 'canceled';
    }
  }

  private async _translate(type: string, resource: any): Promise<NormalizedPaymentEvent[]> {
    switch (type) {
      case 'BILLING.SUBSCRIPTION.ACTIVATED':
      case 'BILLING.SUBSCRIPTION.RE-ACTIVATED':
      case 'BILLING.SUBSCRIPTION.UPDATED': {
        // RE-ACTIVATED clears the grace marker, so it must not trust a payload
        // that may be delivered after a newer suspension: read the live
        // subscription, as CANCELLED does. A lookup failure propagates (500)
        // so PayPal redelivers.
        const sub =
          type === 'BILLING.SUBSCRIPTION.RE-ACTIVATED'
            ? await this._api<PaypalSubscription>(
                'GET',
                `/v1/billing/subscriptions/${(resource as PaypalSubscription).id}`,
              )
            : (resource as PaypalSubscription);
        const state = await this._toState(sub);
        if (!state) {
          return [];
        }
        // A suspended subscription coming back is recovery, not a fresh
        // activation. `subscription.updated` is the event the orchestrator
        // treats as dunning recovery (it clears the bound subscription's
        // grace marker). Carry the org hint on both recovery and activation so
        // a duplicate checkout's update can still resolve to its org and be
        // cancelled when the activation webhook was missed.
        const isRecovery =
          type === 'BILLING.SUBSCRIPTION.UPDATED' ||
          type === 'BILLING.SUBSCRIPTION.RE-ACTIVATED';
        return [
          isRecovery
            ? { type: 'subscription.updated', ...this._activationRefs(sub), state }
            : { type: 'subscription.activated', ...this._activationRefs(sub), state },
        ];
      }
      case 'BILLING.SUBSCRIPTION.SUSPENDED': {
        const sub = resource as PaypalSubscription;
        return [{ type: 'subscription.past_due', ...this._refs(sub), providerSubscriptionRef: sub.id }];
      }
      case 'BILLING.SUBSCRIPTION.CANCELLED': {
        // The webhook payload may omit billing_info; the live subscription is
        // authoritative for the paid-through date (a missing one here would
        // tear a paid user down immediately).
        const sub = await this._api<PaypalSubscription>(
          'GET',
          `/v1/billing/subscriptions/${(resource as PaypalSubscription).id}`,
        );
        // PayPal omits next_billing_time once CANCELLED; the paid-through date
        // is the last successful payment plus one plan period.
        const until = await this._resolvePaidThroughAt(sub);
        if (!until || until.getTime() <= Date.now()) {
          return [
            { type: 'subscription.canceled', ...this._cancelRefs(sub), preservePaidTime: true },
          ];
        }
        // Access runs to the paid-through date; the expiry cron ends it.
        const state = await this._toState(sub);
        if (!state) {
          return [
            { type: 'subscription.canceled', ...this._cancelRefs(sub), preservePaidTime: true },
          ];
        }
        return [
          {
            type: 'subscription.updated',
            ...this._refs(sub),
            state: { ...state, status: 'active', cancelAt: until },
          },
        ];
      }
      case 'BILLING.SUBSCRIPTION.EXPIRED': {
        const sub = resource as PaypalSubscription;
        return [{ type: 'subscription.canceled', ...this._cancelRefs(sub) }];
      }
      case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED': {
        const sub = resource as PaypalSubscription;
        return [{ type: 'payment.failed', ...this._refs(sub), providerSubscriptionRef: sub.id }];
      }
      case 'PAYMENT.SALE.REFUNDED': {
        // The refund resource names the original sale, not the subscription;
        // read the sale so the event reaches the org that owns it. A missing
        // sale is not ours; any other lookup failure stays retryable.
        const saleId: string | undefined = resource.sale_id || resource.id;
        const sale = saleId ? await this._saleFor(saleId) : null;
        const subId: string | undefined = resource.billing_agreement_id || sale?.billing_agreement_id;
        if (!subId) {
          return [];
        }
        const amountCents = this._amountCents(resource.amount ?? sale?.amount);
        const saleCents = this._amountCents(sale?.amount);
        const fullRefund =
          sale?.state === 'refunded'
            ? true
            : sale?.state === 'partially_refunded'
              ? false
              : amountCents !== undefined && saleCents !== undefined
                ? amountCents >= saleCents
                : true;
        return [
          {
            type: 'payment.refunded',
            customerRef: subId,
            providerSubscriptionRef: subId,
            isAddon: false,
            ...(saleId ? { providerChargeRef: saleId } : {}),
            ...(amountCents !== undefined ? { amountCents } : {}),
            currency: this._currencyCode(resource.amount ?? sale?.amount) || 'usd',
            fullRefund,
          },
        ];
      }
      case 'PAYMENT.SALE.REVERSED': {
        // A reversal is a full refund of the sale; newer payloads already carry
        // billing_agreement_id, older/refund-shaped ones need the sale lookup.
        const saleId: string | undefined = resource.sale_id || resource.id;
        const sale =
          saleId && (!resource.billing_agreement_id || resource.amount?.total === undefined)
            ? await this._saleFor(saleId)
            : null;
        const subId: string | undefined = resource.billing_agreement_id || sale?.billing_agreement_id;
        if (!subId) {
          return [];
        }
        const amount = resource.amount ?? sale?.amount;
        const amountCents = this._amountCents(amount);
        return [
          {
            type: 'payment.refunded',
            customerRef: subId,
            providerSubscriptionRef: subId,
            isAddon: false,
            ...(saleId ? { providerChargeRef: saleId } : {}),
            ...(amountCents !== undefined ? { amountCents } : {}),
            currency: this._currencyCode(amount) || 'usd',
            fullRefund: true,
          },
        ];
      }
      case 'CUSTOMER.DISPUTE.CREATED': {
        const transactions: any[] = Array.isArray(resource.disputed_transactions)
          ? resource.disputed_transactions
          : [];
        const amountCents = this._amountCents(resource.dispute_amount);
        const currency = this._currencyCode(resource.dispute_amount) || 'usd';
        const reason: string | undefined = resource.reason || resource.external_reason_code;
        const events: NormalizedPaymentEvent[] = [];
        for (const transaction of transactions) {
          const saleId: string | undefined = transaction?.seller_transaction_id;
          if (!saleId) {
            continue;
          }
          const sale = await this._saleFor(saleId);
          const subId: string | undefined = transaction?.billing_agreement_id || sale?.billing_agreement_id;
          if (!subId) {
            continue;
          }
          events.push({
            type: 'payment.disputed',
            customerRef: subId,
            providerSubscriptionRef: subId,
            isAddon: false,
            ...(saleId ? { providerChargeRef: saleId } : {}),
            ...(resource.dispute_id ? { providerDisputeRef: resource.dispute_id } : {}),
            ...(amountCents !== undefined ? { amountCents } : {}),
            currency,
            ...(reason ? { reason } : {}),
          });
        }
        return events;
      }
      case 'PAYMENT.SALE.COMPLETED': {
        const subId: string | undefined = resource.billing_agreement_id;
        if (!subId) {
          return [];
        }
        // A sale is not a subscription snapshot: PayPal may deliver it late,
        // after a newer failure/suspension. Read the live subscription instead
        // of asserting `active`, otherwise the orchestrator clears a fresh
        // grace window and applies a stale pending tier on an unpaid account.
        // A gone subscription (404) is authoritative too — never `active`. Any
        // other lookup failure propagates so the webhook answers 500 and
        // PayPal redelivers rather than us recording a false recovery.
        let subscriptionStatus: PaymentsSubscriptionStatus;
        try {
          const live = await this._api<PaypalSubscription>('GET', `/v1/billing/subscriptions/${subId}`);
          subscriptionStatus = this._toStatus(live.status);
        } catch (err) {
          if ((err as PaypalApiError)?.status !== 404) {
            throw err;
          }
          subscriptionStatus = 'canceled';
        }
        // No amount ⇒ omit it: the orchestrator then skips conversion tracking
        // rather than recording a $0 purchase.
        const total = Number(resource.amount?.total);
        return [
          {
            type: 'payment.succeeded',
            customerRef: subId,
            ...(resource.amount?.total !== undefined && Number.isFinite(total)
              ? { amountCents: Math.round(total * 100) }
              : {}),
            currency: (resource.amount?.currency || 'USD').toLowerCase(),
            isAddon: false,
            providerSubscriptionRef: subId,
            subscriptionStatus,
          },
        ];
      }
      default:
        return [];
    }
  }
}

const _meta = new PaypalPaymentsAdapter((async () => {
  throw new Error('metadata instance');
}) as unknown as SafeFetchPort);

export const paypalPaymentsModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'payments',
    providerId: _meta.name,
    version: 'v1',
    displayName: 'PayPal',
    status: 'active',
    credentialFields: [],
    capabilities: _meta.capabilities,
    platformConnect: 'env',
    docsUrl: 'https://developer.paypal.com/docs/subscriptions/',
    webhookInstructions:
      'developer.paypal.com → My Apps & Credentials → your app → Webhooks → add `https://<backend>/payments/webhooks/paypal` for BILLING.SUBSCRIPTION.*, PAYMENT.SALE.COMPLETED, PAYMENT.SALE.REFUNDED, PAYMENT.SALE.REVERSED and CUSTOMER.DISPUTE.CREATED; paste the Webhook ID into PAYPAL_WEBHOOK_ID.',
  },
  create: (ctx: ProviderRuntimeContext) => new PaypalPaymentsAdapter(ctx.fetch),
};
