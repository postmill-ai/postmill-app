import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PaypalPaymentsAdapter } from '../payments.adapter';
import { PaymentsUnsupportedOperationError, PaymentsWebhookVerificationError } from '@postmill-ai/provider-kernel';

type Handler = (init: RequestInit | undefined) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;

/** Route table for the fetch port: `METHOD path` → handler. Records every call. */
function fakeFetch() {
  const routes = new Map<string, Handler>();
  const calls: Array<{ method: string; url: string; body: any; headers: Record<string, string> }> = [];
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const path = url.replace(/^https:\/\/api-m(\.sandbox)?\.paypal\.com/, '');
    calls.push({ method, url, body: init?.body ? safeParse(init.body as string) : undefined, headers: (init?.headers as any) || {} });
    const handler = routes.get(`${method} ${path}`) ?? routes.get(`${method} ${path.split('?')[0]}`);
    if (!handler) {
      return { ok: false, status: 404, json: async () => ({}), text: async () => `no route ${method} ${path}` } as any;
    }
    const r = await handler(init);
    const status = r.status ?? 200;
    return {
      ok: status < 400,
      status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body ?? ''),
    } as any;
  });
  routes.set('POST /v1/oauth2/token', () => ({ body: { access_token: 'tok', expires_in: 3600 } }));
  return { fetch, routes, calls };
}
const safeParse = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

const PLAN = { tier: 'PRO' as const, monthlyCents: 2900, yearlyCents: 29000, currency: 'usd' };
const sub = (overrides: Record<string, any> = {}) => ({
  id: 'I-ABC',
  status: 'ACTIVE',
  plan_id: 'P-1',
  custom_id: 'org-1|uid-1',
  billing_info: { next_billing_time: '2030-01-01T00:00:00Z' },
  links: [{ rel: 'approve', href: 'https://paypal.com/approve' }],
  ...overrides,
});

/**
 * PayPal Subscriptions v1 GET /v1/billing/subscriptions/{id} response for a
 * CANCELLED subscription: billing_info keeps last_payment but omits
 * next_billing_time once the subscription is cancelled. (The live sandbox
 * capture step could not run in this workspace — no PayPal sandbox
 * credentials are configured — so this fixture matches the documented v1
 * response schema with deterministic ids/timestamps.)
 */
const CANCELLED_SUBSCRIPTION_FIXTURE = {
  id: 'I-ABC',
  status: 'CANCELLED',
  status_update_time: '2030-01-15T12:00:00Z',
  plan_id: 'P-1',
  start_time: '2030-01-01T10:00:00Z',
  quantity: '1',
  custom_id: 'org-1|uid-1',
  subscriber: {
    name: { given_name: 'Test', surname: 'Buyer' },
    email_address: 'buyer@example.com',
    payer_id: 'PAYER123',
  },
  billing_info: {
    outstanding_balance: { currency_code: 'USD', value: '0.00' },
    cycle_executions: [
      {
        tenure_type: 'REGULAR',
        sequence: 1,
        cycles_completed: 1,
        cycles_remaining: 0,
        current_cycle: {
          stage: 'CANCELLED',
          period: { start_time: '2030-01-01T10:00:00Z', end_time: '2030-02-01T10:00:00Z' },
        },
      },
    ],
    last_payment: {
      amount: { currency_code: 'USD', value: '29.00' },
      time: '2030-01-01T10:00:00Z',
    },
    failed_payments_count: 0,
  },
  links: [
    { href: 'https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-ABC', rel: 'self', method: 'GET' },
  ],
};

const CANCELLED_WEBHOOK_FIXTURE = {
  id: 'WH-CANCEL-1',
  event_version: '1.0',
  create_time: '2030-01-15T12:00:00Z',
  resource_type: 'subscription',
  event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
  summary: 'Subscription cancelled',
  resource: {
    id: 'I-ABC',
    status: 'CANCELLED',
    status_update_time: '2030-01-15T12:00:00Z',
    plan_id: 'P-1',
    custom_id: 'org-1|uid-1',
  },
};

let f: ReturnType<typeof fakeFetch>;
let adapter: PaypalPaymentsAdapter;

beforeEach(() => {
  process.env.PAYPAL_CLIENT_ID = 'cid';
  process.env.PAYPAL_CLIENT_SECRET = 'sec';
  process.env.PAYPAL_WEBHOOK_ID = 'WH-1';
  process.env.PAYPAL_ENV = 'sandbox';
  f = fakeFetch();
  adapter = new PaypalPaymentsAdapter(f.fetch as any);
  f.routes.set('GET /v1/billing/plans/P-1', () => ({ body: { id: 'P-1', name: 'Postmill PRO MONTHLY' } }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('config + auth', () => {
  it('is enabled by the client id alone, exposes it as the public key, uses the sandbox host', async () => {
    expect(adapter.isConfigured()).toBe(true);
    expect(adapter.publicConfig()).toMatchObject({ providerId: 'paypal', checkoutMode: 'hosted', publicKey: 'cid' });
    delete process.env.PAYPAL_CLIENT_ID;
    expect(adapter.isConfigured()).toBe(false);
  });

  it('caches the access token across calls', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub() }));
    await adapter.checkoutStatus({ customerRef: 'I-ABC', identifier: 'x' });
    await adapter.checkoutStatus({ customerRef: 'I-ABC', identifier: 'x' });
    expect(f.calls.filter((c) => c.url.endsWith('/v1/oauth2/token'))).toHaveLength(1);
    expect(f.calls[0].url).toContain('api-m.sandbox.paypal.com');
    expect(f.calls[0].headers.Authorization).toMatch(/^Basic /);
  });
});

describe('catalog + checkout', () => {
  it('creates product and plan on demand (with a trial cycle) and returns the approval redirect', async () => {
    f.routes.set('GET /v1/catalogs/products', () => ({ body: { products: [] } }));
    f.routes.set('POST /v1/catalogs/products', () => ({ body: { id: 'PROD-1', name: 'Postmill PRO' } }));
    f.routes.set('GET /v1/billing/plans', () => ({ body: { plans: [] } }));
    f.routes.set('POST /v1/billing/plans', () => ({ body: { id: 'P-NEW', name: 'Postmill PRO MONTHLY TRIAL' } }));
    f.routes.set('POST /v1/billing/subscriptions', () => ({ body: sub({ id: 'I-NEW' }) }));

    const r = await adapter.createCheckout({
      customerRef: null,
      orgId: 'org-1',
      userId: 'u',
      email: 'a@b.c',
      plan: PLAN,
      period: 'MONTHLY',
      allowTrial: true,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 'https://app/ok', cancel: 'https://app/cancel' },
      mode: 'hosted',
    });
    expect(r).toEqual({ kind: 'redirect', url: 'https://paypal.com/approve' });

    const planCall = f.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/plans'));
    expect(planCall!.body.billing_cycles).toHaveLength(2);
    expect(planCall!.body.billing_cycles[0]).toMatchObject({ tenure_type: 'TRIAL', frequency: { interval_unit: 'DAY', interval_count: 30 } });
    expect(planCall!.body.billing_cycles[1]).toMatchObject({ tenure_type: 'REGULAR', sequence: 2, pricing_scheme: { fixed_price: { value: '29.00', currency_code: 'USD' } } });
    const subCall = f.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions'));
    expect(subCall!.body).toMatchObject({ plan_id: 'P-NEW', custom_id: 'org-1|uid-1', subscriber: { email_address: 'a@b.c' }, application_context: { user_action: 'SUBSCRIBE_NOW', return_url: 'https://app/ok', cancel_url: 'https://app/cancel' } });
    expect(subCall!.headers['PayPal-Request-Id']).toBe('sub-uid-1');
  });

  it('reuses an existing plan by name and yearly amounts', async () => {
    f.routes.set('GET /v1/catalogs/products', () => ({ body: { products: [{ id: 'PROD-1', name: 'Postmill PRO' }] } }));
    f.routes.set('GET /v1/billing/plans', () => ({ body: { plans: [{ id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' }] } }));
    f.routes.set('POST /v1/billing/subscriptions', () => ({ body: sub() }));
    await adapter.createCheckout({ customerRef: null, orgId: 'org-1', userId: 'u', email: '', plan: PLAN, period: 'YEARLY', allowTrial: false, identifier: 'uid-2', metadata: {}, returnUrls: { success: 's', cancel: 'c' }, mode: 'hosted' });
    expect(f.calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/plans'))).toBe(false);
    expect(f.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions'))!.body.plan_id).toBe('P-Y');
  });

  it('a price change creates a new plan instead of reusing the old one by name', async () => {
    f.routes.set('GET /v1/catalogs/products', () => ({ body: { products: [{ id: 'PROD-1', name: 'Postmill PRO' }] } }));
    f.routes.set('GET /v1/billing/plans', () => ({ body: { plans: [{ id: 'P-OLD', name: 'Postmill PRO MONTHLY 19.00 USD' }] } }));
    f.routes.set('POST /v1/billing/plans', () => ({ body: { id: 'P-NEW', name: 'Postmill PRO MONTHLY 29.00 USD' } }));
    f.routes.set('POST /v1/billing/subscriptions', () => ({ body: sub() }));
    await adapter.createCheckout({ customerRef: null, orgId: 'org-1', userId: 'u', email: '', plan: PLAN, period: 'MONTHLY', allowTrial: false, identifier: 'uid-3', metadata: {}, returnUrls: { success: 's', cancel: 'c' }, mode: 'hosted' });
    expect(f.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions'))!.body.plan_id).toBe('P-NEW');
  });

  it('refreshes the access token once on a 401 and retries', async () => {
    let first = true;
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => {
      if (first) {
        first = false;
        return { status: 401, body: {} };
      }
      return { body: sub() };
    });
    expect(await adapter.checkoutStatus({ customerRef: 'I-ABC', identifier: 'x' })).toBe('pending');
    expect(f.calls.filter((c) => c.url.endsWith('/v1/oauth2/token'))).toHaveLength(2);
  });

  it('ensureCustomer returns the existing ref — PayPal has no customer object', async () => {
    expect(await adapter.ensureCustomer({ existingRef: 'I-ABC' })).toBe('I-ABC');
    expect(await adapter.ensureCustomer({ existingRef: null })).toBeNull();
  });
});

describe('plan change + cancel', () => {
  it('revise with an approval link redirects; any non-undo revision without one stays pending', async () => {
    f.routes.set('GET /v1/catalogs/products', () => ({ body: { products: [{ id: 'PROD-1', name: 'Postmill STARTER' }] } }));
    f.routes.set('GET /v1/billing/plans', () => ({ body: { plans: [{ id: 'P-S', name: 'Postmill STARTER MONTHLY 29.00 USD' }] } }));
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/revise', () => ({ body: { links: [{ rel: 'approve', href: 'https://paypal.com/revise' }] } }));
    const req = { customerRef: 'I-ABC', currentTier: 'PRO' as const, plan: { ...PLAN, tier: 'STARTER' as const }, period: 'MONTHLY' as const, direction: 'downgrade' as const, identifier: 'i', userId: 'u', metadata: {} };
    expect(await adapter.changePlan(req)).toEqual({ kind: 'redirect', url: 'https://paypal.com/revise' });
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/revise', () => ({ body: { links: [] } }));
    expect(await adapter.changePlan(req)).toEqual({ kind: 'pending', tier: 'STARTER' });
    expect(await adapter.changePlan({ ...req, direction: 'upgrade' })).toEqual({ kind: 'pending', tier: 'STARTER' });
    f.routes.set('GET /v1/catalogs/products', () => ({ body: { products: [{ id: 'PROD-P', name: 'Postmill PRO' }] } }));
    f.routes.set('GET /v1/billing/plans', () => ({ body: { plans: [{ id: 'P-P', name: 'Postmill PRO MONTHLY 29.00 USD' }] } }));
    expect(await adapter.changePlan({ ...req, plan: PLAN, direction: 'undo' })).toEqual({ kind: 'applied' });
  });

  it('never cancels blind: a live subscription without a next billing time is refused, a never-active one tears down now', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ billing_info: {} }) }));
    await expect(adapter.setCancelAtPeriodEnd('I-ABC', true)).rejects.toThrow(/next_billing_time/);
    expect(f.calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'APPROVAL_PENDING', billing_info: {} }) }));
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/cancel', () => ({ status: 204 }));
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toMatchObject({ canceledNow: true, cancelAtPeriodEnd: false });
  });

  it('fetchSubscriptionState exposes the live state for the dunning guard, including the trial cycle', async () => {
    f.routes.set('GET /v1/billing/plans/P-1', () => ({
      body: {
        id: 'P-1',
        name: 'Postmill PRO MONTHLY',
        billing_cycles: [
          {
            tenure_type: 'REGULAR',
            pricing_scheme: { fixed_price: { value: '29.00', currency_code: 'USD' } },
          },
        ],
      },
    }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'SUSPENDED' }) }));
    expect((await adapter.fetchSubscriptionState({ customerRef: 'I-ABC' }))?.status).toBe('past_due');
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({ billing_info: { next_billing_time: '2030-01-01T00:00:00Z', cycle_executions: [{ tenure_type: 'TRIAL', cycles_remaining: 1 }] } }),
    }));
    expect(await adapter.fetchSubscriptionState({ customerRef: 'I-ABC' })).toMatchObject({
      isTrialing: true,
      trialEndsAt: new Date('2030-01-01T00:00:00Z'),
      currentPeriodEnd: new Date('2030-01-01T00:00:00Z'),
      upcomingAmountCents: 2900,
      upcomingCurrency: 'usd',
    });
  });

  it('cancelSubscription cancels the named subscription ref (KAN-2712)', async () => {
    f.routes.set('POST /v1/billing/subscriptions/I-B/cancel', () => ({ status: 204 }));
    expect(await adapter.cancelSubscription('I-A', 'I-B')).toEqual({ canceled: true });
    expect(f.calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/billing/subscriptions/I-B/cancel'))).toBe(true);
    expect(f.calls.some((c) => c.url.includes('I-A'))).toBe(false);
  });

  it('cancelNow reports canceled, and treats a 404 as an already-cancelled subscription', async () => {
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/cancel', () => ({ status: 204 }));
    expect(await adapter.cancelNow('I-ABC')).toEqual({ canceled: true });

    f.routes.set('POST /v1/billing/subscriptions/I-GONE/cancel', () => ({ status: 404, body: { name: 'RESOURCE_NOT_FOUND' } }));
    expect(await adapter.cancelNow('I-GONE')).toEqual({ canceled: false });

    f.routes.set('POST /v1/billing/subscriptions/I-BAD/cancel', () => ({ status: 500, body: {} }));
    await expect(adapter.cancelNow('I-BAD')).rejects.toThrow(/500/);
  });

  it('cancel is immediate at PayPal but reports the paid-through date; resume is unsupported', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub() }));
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/cancel', () => ({ status: 204 }));
    const r = await adapter.setCancelAtPeriodEnd('I-ABC', 'toggle');
    expect(r).toEqual({ cancelAt: new Date('2030-01-01T00:00:00Z'), cancelAtPeriodEnd: false, canceledNow: false });
    expect(f.calls.some((c) => c.url.endsWith('/cancel'))).toBe(true);
    await expect(adapter.setCancelAtPeriodEnd('I-ABC', false)).rejects.toBeInstanceOf(PaymentsUnsupportedOperationError);
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'CANCELLED' }) }));
    await expect(adapter.setCancelAtPeriodEnd('I-ABC', 'toggle')).rejects.toBeInstanceOf(PaymentsUnsupportedOperationError);
    await expect(adapter.finishTrial('I-ABC')).rejects.toBeInstanceOf(PaymentsUnsupportedOperationError);
  });

  it('derives the paid-through date from last_payment + plan period when next_billing_time is absent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/cancel', () => ({ status: 204 }));
    // ACTIVE subscription missing next_billing_time: fall back to last_payment + MONTHLY.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });

    // Already CANCELLED at PayPal with paid time left: do not report canceledNow.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: CANCELLED_SUBSCRIPTION_FIXTURE }));
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });

    // Already CANCELLED with the paid period elapsed: tear down now.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2029-11-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toMatchObject({
      canceledNow: true,
      cancelAtPeriodEnd: false,
    });
  });

  it('checkoutStatus + pullSubscription read the live subscription', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'APPROVAL_PENDING' }) }));
    expect(await adapter.checkoutStatus({ customerRef: null, identifier: 'x', providerRef: 'I-ABC' })).toBe('pending');
    expect(await adapter.pullSubscription('I-ABC')).toEqual([]);
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'CANCELLED' }) }));
    expect(await adapter.checkoutStatus({ customerRef: null, identifier: 'x', providerRef: 'I-ABC' })).toBe('canceled');
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub() }));
    expect(await adapter.pullSubscription('I-ABC')).toEqual([
      {
        type: 'subscription.activated',
        customerRef: 'I-ABC',
        orgIdHint: 'org-1',
        state: {
          tier: 'PRO',
          period: 'MONTHLY',
          status: 'active',
          identifier: 'uid-1',
          providerSubscriptionRef: 'I-ABC',
          isTrialing: false,
          cancelAt: null,
          pendingTier: null,
          trialEndsAt: null,
          currentPeriodEnd: new Date('2030-01-01T00:00:00Z'),
        },
      },
    ]);
    expect(await adapter.checkoutStatus({ customerRef: null, identifier: 'x' })).toBe('unknown');
  });
});

describe('webhooks', () => {
  const headers = { 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/cert', 'paypal-transmission-id': 't', 'paypal-transmission-sig': 's', 'paypal-transmission-time': 'now' };
  const deliver = (event: any) => adapter.receiveWebhook({ rawBody: Buffer.from(JSON.stringify(event)), headers, query: {} });

  it('verifies through PayPal and rejects a FAILURE (or malformed body) with the verification error', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'FAILURE' } }));
    await expect(deliver({ id: 'WH-EVT', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: sub() })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    await expect(adapter.receiveWebhook({ rawBody: Buffer.from('not json'), headers, query: {} })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    const verifyCall = f.calls.find((c) => c.url.endsWith('/verify-webhook-signature'));
    expect(verifyCall!.body).toMatchObject({ webhook_id: 'WH-1', auth_algo: 'SHA256withRSA', transmission_id: 't', webhook_event: { id: 'WH-EVT' } });
  });

  it('maps subscription events with the org hint from custom_id', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    const activated = await deliver({ id: 'E1', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: sub() });
    expect(activated).toEqual({
      eventId: 'E1',
      eventType: 'BILLING.SUBSCRIPTION.ACTIVATED',
      events: [{ type: 'subscription.activated', customerRef: 'I-ABC', orgIdHint: 'org-1', state: expect.objectContaining({ tier: 'PRO', period: 'MONTHLY', identifier: 'uid-1' }) }],
    });
    // Cancel/past-due/payment events resolve by ref; recovery updates carry the hint too.
    expect((await deliver({ id: 'E2', event_type: 'BILLING.SUBSCRIPTION.SUSPENDED', resource: sub() })).events).toEqual([{ type: 'subscription.past_due', customerRef: 'I-ABC', providerSubscriptionRef: 'I-ABC' }]);
    expect((await deliver({ id: 'E3', event_type: 'BILLING.SUBSCRIPTION.EXPIRED', resource: sub() })).events).toEqual([
      { type: 'subscription.canceled', customerRef: 'I-ABC', providerSubscriptionRef: 'I-ABC', identifier: 'uid-1' },
    ]);
    expect((await deliver({ id: 'E4', event_type: 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', resource: sub() })).events[0].type).toBe('payment.failed');
    expect((await deliver({ id: 'E5', event_type: 'BILLING.SUBSCRIPTION.CREATED', resource: sub() })).events).toEqual([]);
  });

  it('RE-ACTIVATED is a recovery update (not a fresh activation) that carries the org hint', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub() }));
    const reactivated = await deliver({ id: 'E1b', event_type: 'BILLING.SUBSCRIPTION.RE-ACTIVATED', resource: sub() });
    expect(reactivated).toEqual({
      eventId: 'E1b',
      eventType: 'BILLING.SUBSCRIPTION.RE-ACTIVATED',
      events: [
        {
          type: 'subscription.updated',
          customerRef: 'I-ABC',
          orgIdHint: 'org-1',
          state: expect.objectContaining({
            tier: 'PRO',
            period: 'MONTHLY',
            status: 'active',
            identifier: 'uid-1',
            providerSubscriptionRef: 'I-ABC',
          }),
        },
      ],
    });
  });

  it('UPDATED carries the org hint so a missed activation can still resolve a duplicate checkout (KAN-2712)', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    const updated = await deliver({
      id: 'E1u',
      event_type: 'BILLING.SUBSCRIPTION.UPDATED',
      resource: sub({ id: 'I-B', custom_id: 'org-1|uid-2' }),
    });
    expect(updated.events).toEqual([
      {
        type: 'subscription.updated',
        customerRef: 'I-B',
        orgIdHint: 'org-1',
        state: expect.objectContaining({
          tier: 'PRO',
          period: 'MONTHLY',
          status: 'active',
          identifier: 'uid-2',
          providerSubscriptionRef: 'I-B',
        }),
      },
    ]);
  });

  it('RE-ACTIVATED reads the LIVE subscription: a late delivery after a new suspension is not a recovery', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'SUSPENDED' }) }));
    const late = await deliver({ id: 'E1c', event_type: 'BILLING.SUBSCRIPTION.RE-ACTIVATED', resource: sub({ status: 'ACTIVE' }) });
    expect(late.events).toEqual([
      expect.objectContaining({ type: 'subscription.updated', customerRef: 'I-ABC', state: expect.objectContaining({ status: 'past_due' }) }),
    ]);
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ status: 503, body: {} }));
    await expect(deliver({ id: 'E1d', event_type: 'BILLING.SUBSCRIPTION.RE-ACTIVATED', resource: sub() })).rejects.toThrow(/503/);
  });

  it('CANCELLED reads the LIVE subscription (never the payload) for the paid-through date', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // Payload omits billing_info entirely; the live GET says the user is paid through 2030.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'CANCELLED' }) }));
    const future = await deliver({ id: 'E6', event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: 'I-ABC', status: 'CANCELLED' } });
    expect(future.events[0]).toMatchObject({ type: 'subscription.updated', customerRef: 'I-ABC', state: { status: 'active', cancelAt: new Date('2030-01-01T00:00:00Z') } });
    expect(future.events[0]).not.toHaveProperty('orgIdHint');
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'CANCELLED', billing_info: { next_billing_time: '2020-01-01T00:00:00Z' } }) }));
    const past = await deliver({ id: 'E7', event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: sub({ status: 'CANCELLED' }) });
    expect(past.events).toEqual([
      {
        type: 'subscription.canceled',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        identifier: 'uid-1',
        preservePaidTime: true,
      },
    ]);
  });

  it('uses the CANCELLED subscription fixture: derives paid-through from last_payment when next_billing_time is absent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: CANCELLED_SUBSCRIPTION_FIXTURE }));
    const receipt = await deliver(CANCELLED_WEBHOOK_FIXTURE);
    expect(receipt.eventId).toBe('WH-CANCEL-1');
    expect(receipt.events).toEqual([
      {
        type: 'subscription.updated',
        customerRef: 'I-ABC',
        state: expect.objectContaining({
          tier: 'PRO',
          period: 'MONTHLY',
          status: 'active',
          identifier: 'uid-1',
          providerSubscriptionRef: 'I-ABC',
          cancelAt: new Date('2030-02-01T10:00:00Z'),
        }),
      },
    ]);
  });

  it('an in-app cancel followed by the CANCELLED webhook keeps the same paid-through date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        billing_info: {
          next_billing_time: '2030-02-01T10:00:00Z',
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    f.routes.set('POST /v1/billing/subscriptions/I-ABC/cancel', () => ({ status: 204 }));
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });

    // After the cancel PayPal reports CANCELLED with next_billing_time removed.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: CANCELLED_SUBSCRIPTION_FIXTURE }));
    const receipt = await deliver(CANCELLED_WEBHOOK_FIXTURE);
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });
  });

  it('CANCELLED with no paid time left (last_payment period elapsed) tears down at once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-06-15T12:00:00Z'));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-123', () => ({
      body: { ...CANCELLED_SUBSCRIPTION_FIXTURE, id: 'I-123' },
    }));
    const receipt = await deliver({
      ...CANCELLED_WEBHOOK_FIXTURE,
      id: 'WH-CANCEL-PAST',
      resource: { ...CANCELLED_WEBHOOK_FIXTURE.resource, id: 'I-123' },
    });
    expect(receipt.events).toEqual([
      {
        type: 'subscription.canceled',
        customerRef: 'I-123',
        providerSubscriptionRef: 'I-123',
        identifier: 'uid-1',
        preservePaidTime: true,
      },
    ]);

    // No next_billing_time and no last_payment: nothing paid through either.
    f.routes.set('GET /v1/billing/subscriptions/I-EMPTY', () => ({
      body: sub({ id: 'I-EMPTY', status: 'CANCELLED', billing_info: {} }),
    }));
    const empty = await deliver({
      id: 'WH-CANCEL-EMPTY',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-EMPTY', status: 'CANCELLED' },
    });
    expect(empty.events).toEqual([
      {
        type: 'subscription.canceled',
        customerRef: 'I-EMPTY',
        providerSubscriptionRef: 'I-EMPTY',
        identifier: 'uid-1',
        preservePaidTime: true,
      },
    ]);
  });

  it('uses the yearly plan period when deriving a cancelled paid-through date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-06-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-Y', () => ({ body: { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' } }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-Y',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '290.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const receipt = await deliver({
      id: 'WH-CANCEL-Y',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-Y' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      customerRef: 'I-ABC',
      state: { status: 'active', period: 'YEARLY', cancelAt: new Date('2031-01-01T10:00:00Z') },
    });
  });

  it('an approved MONTHLY->YEARLY revision cancelled before renewal uses the paid cycle end, not the revised plan period', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-Y', () => ({ body: { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' } }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    const revisedPlanCancelled = sub({
      status: 'CANCELLED',
      plan_id: 'P-Y',
      billing_info: {
        last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
        cycle_executions: [
          {
            tenure_type: 'REGULAR',
            cycles_completed: 1,
            cycles_remaining: 0,
            current_cycle: {
              stage: 'CANCELLED',
              period: { start_time: '2030-01-01T10:00:00Z', end_time: '2030-02-01T10:00:00Z' },
            },
          },
        ],
        failed_payments_count: 0,
      },
    });
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: revisedPlanCancelled }));
    const receipt = await deliver({
      id: 'WH-CANCEL-REV-UP',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-Y' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });
    // The already-cancelled in-app path resolves the same paid cycle end.
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });
  });

  it('an approved YEARLY->MONTHLY revision cancelled before renewal keeps access through the yearly paid cycle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-06-15T12:00:00Z'));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    const revisedPlanCancelled = sub({
      status: 'CANCELLED',
      plan_id: 'P-1',
      billing_info: {
        last_payment: { amount: { currency_code: 'USD', value: '290.00' }, time: '2030-01-01T10:00:00Z' },
        cycle_executions: [
          {
            tenure_type: 'REGULAR',
            cycles_completed: 1,
            cycles_remaining: 0,
            current_cycle: {
              stage: 'CANCELLED',
              period: { start_time: '2030-01-01T10:00:00Z', end_time: '2031-01-01T10:00:00Z' },
            },
          },
        ],
        failed_payments_count: 0,
      },
    });
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: revisedPlanCancelled }));
    const receipt = await deliver({
      id: 'WH-CANCEL-REV-DOWN',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-1' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2031-01-01T10:00:00Z') },
    });
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2031-01-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });
  });

  it('a revised plan without cycle_executions still derives paid-through from the last payment price', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-Y', () => ({ body: { id: 'P-Y', product_id: 'PROD-PRO', name: 'Postmill PRO YEARLY 290.00 USD' } }));
    f.routes.set('GET /v1/billing/plans/P-M', () => ({ body: { id: 'P-M', product_id: 'PROD-PRO', name: 'Postmill PRO MONTHLY 29.00 USD' } }));
    f.routes.set('GET /v1/billing/plans', () => ({
      body: {
        plans: [
          { id: 'P-M', name: 'Postmill PRO MONTHLY 29.00 USD' },
          { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' },
        ],
      },
    }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // MONTHLY->YEARLY revised live plan, last charge was the $29 monthly payment.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-Y',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const up = await deliver({
      id: 'WH-CANCEL-FALLBACK-UP',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-Y' },
    });
    expect(up.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });

    // YEARLY->MONTHLY revised live plan, last charge was the $290 yearly payment.
    vi.setSystemTime(new Date('2030-06-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-M',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '290.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const down = await deliver({
      id: 'WH-CANCEL-FALLBACK-DOWN',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-M' },
    });
    expect(down.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2031-01-01T10:00:00Z') },
    });
  });

  it('a same-period tier revision cancelled before renewal keeps the live period when cycle_executions are absent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-TM', () => ({ body: { id: 'P-TM', product_id: 'PROD-TEAM', name: 'Postmill TEAM MONTHLY 99.00 USD' } }));
    f.routes.set('GET /v1/billing/plans/P-TY', () => ({ body: { id: 'P-TY', product_id: 'PROD-TEAM', name: 'Postmill TEAM YEARLY 990.00 USD' } }));
    f.routes.set('GET /v1/catalogs/products', () => ({
      body: {
        products: [
          { id: 'PROD-PRO', name: 'Postmill PRO' },
          { id: 'PROD-TEAM', name: 'Postmill TEAM' },
        ],
      },
    }));
    f.routes.set('GET /v1/billing/plans', () => ({
      body: {
        plans: [
          { id: 'P-M', name: 'Postmill PRO MONTHLY 29.00 USD' },
          { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' },
          { id: 'P-TM', name: 'Postmill TEAM MONTHLY 99.00 USD' },
          { id: 'P-TY', name: 'Postmill TEAM YEARLY 990.00 USD' },
        ],
      },
    }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));

    // PRO MONTHLY $29 -> TEAM MONTHLY $99 approved revision, last charge is
    // the old-tier monthly payment. Paid-through stays Feb 1, not +12 months.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-TM',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const monthly = await deliver({
      id: 'WH-CANCEL-TIER-MONTHLY',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-TM' },
    });
    expect(monthly.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });

    // PRO YEARLY $290 -> TEAM YEARLY $990 approved revision cancelled on
    // 2030-03-15: the old yearly charge still covers through 2031-01-01.
    vi.setSystemTime(new Date('2030-03-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-TY',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '290.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const yearly = await deliver({
      id: 'WH-CANCEL-TIER-YEARLY',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-TY' },
    });
    expect(yearly.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2031-01-01T10:00:00Z') },
    });
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2031-01-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });
  });

  it('a cross-tier MONTHLY->YEARLY revision cancelled before renewal keeps the old monthly paid period', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-TY', () => ({ body: { id: 'P-TY', product_id: 'PROD-TEAM', name: 'Postmill TEAM YEARLY 990.00 USD' } }));
    f.routes.set('GET /v1/catalogs/products', () => ({
      body: {
        products: [
          { id: 'PROD-PRO', name: 'Postmill PRO' },
          { id: 'PROD-TEAM', name: 'Postmill TEAM' },
        ],
      },
    }));
    f.routes.set('GET /v1/billing/plans', () => ({
      body: {
        plans: [
          { id: 'P-M', name: 'Postmill PRO MONTHLY 29.00 USD' },
          { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' },
          { id: 'P-TM', name: 'Postmill TEAM MONTHLY 99.00 USD' },
          { id: 'P-TY', name: 'Postmill TEAM YEARLY 990.00 USD' },
        ],
      },
    }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // PRO MONTHLY $29 -> TEAM YEARLY $990 approved revision, cancelled before
    // renewal: the Jan 1 monthly charge covers through Feb 1, not Jan 1 2031.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-TY',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const receipt = await deliver({
      id: 'WH-CANCEL-CROSS-MONTHLY-YEARLY',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-TY' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2030-02-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });
  });

  it('a cross-tier YEARLY->MONTHLY revision cancelled before renewal keeps the old yearly paid period', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-03-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-TM', () => ({ body: { id: 'P-TM', product_id: 'PROD-TEAM', name: 'Postmill TEAM MONTHLY 99.00 USD' } }));
    f.routes.set('GET /v1/catalogs/products', () => ({
      body: {
        products: [
          { id: 'PROD-PRO', name: 'Postmill PRO' },
          { id: 'PROD-TEAM', name: 'Postmill TEAM' },
        ],
      },
    }));
    f.routes.set('GET /v1/billing/plans', () => ({
      body: {
        plans: [
          { id: 'P-M', name: 'Postmill PRO MONTHLY 29.00 USD' },
          { id: 'P-Y', name: 'Postmill PRO YEARLY 290.00 USD' },
          { id: 'P-TM', name: 'Postmill TEAM MONTHLY 99.00 USD' },
          { id: 'P-TY', name: 'Postmill TEAM YEARLY 990.00 USD' },
        ],
      },
    }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // PRO YEARLY $290 -> TEAM MONTHLY $99 approved revision, cancelled on
    // 2030-03-15: the Jan 1 yearly charge still covers through 2031-01-01.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-TM',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '290.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const receipt = await deliver({
      id: 'WH-CANCEL-CROSS-YEARLY-MONTHLY',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-TM' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2031-01-01T10:00:00Z') },
    });
    expect(await adapter.setCancelAtPeriodEnd('I-ABC', true)).toEqual({
      cancelAt: new Date('2031-01-01T10:00:00Z'),
      cancelAtPeriodEnd: false,
      canceledNow: false,
    });
  });

  it('a same-period tier revision without a plan-list lookup still keeps the live period', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    f.routes.set('GET /v1/billing/plans/P-TM', () => ({ body: { id: 'P-TM', name: 'Postmill TEAM MONTHLY 99.00 USD' } }));
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({
      body: sub({
        status: 'CANCELLED',
        plan_id: 'P-TM',
        billing_info: {
          last_payment: { amount: { currency_code: 'USD', value: '29.00' }, time: '2030-01-01T10:00:00Z' },
          failed_payments_count: 0,
        },
      }),
    }));
    const receipt = await deliver({
      id: 'WH-CANCEL-TIER-NOLOOKUP',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-ABC', status: 'CANCELLED', plan_id: 'P-TM' },
    });
    expect(receipt.events[0]).toMatchObject({
      type: 'subscription.updated',
      state: { status: 'active', cancelAt: new Date('2030-02-01T10:00:00Z') },
    });
  });

  it('PAYMENT.SALE.COMPLETED becomes payment.succeeded keyed on the billing agreement', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub() }));
    const r = await deliver({ id: 'E8', event_type: 'PAYMENT.SALE.COMPLETED', resource: { billing_agreement_id: 'I-ABC', custom: 'org-1|uid-1', amount: { total: '29.00', currency: 'USD' } } });
    expect(r.events).toEqual([{ type: 'payment.succeeded', customerRef: 'I-ABC', amountCents: 2900, currency: 'usd', isAddon: false, providerSubscriptionRef: 'I-ABC', subscriptionStatus: 'active' }]);
    expect((await deliver({ id: 'E9', event_type: 'PAYMENT.SALE.COMPLETED', resource: {} })).events).toEqual([]);
    // No amount in the payload ⇒ amountCents omitted (tracking skipped), never a $0 purchase.
    const noAmount = await deliver({ id: 'E9b', event_type: 'PAYMENT.SALE.COMPLETED', resource: { billing_agreement_id: 'I-ABC' } });
    expect(noAmount.events[0]).not.toHaveProperty('amountCents');
  });

  it('a delayed sale reports the LIVE subscription status, never a hardcoded active', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // The sale is older than a suspension PayPal already reports: the payment
    // must not claim recovery.
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ status: 'SUSPENDED' }) }));
    const suspended = await deliver({ id: 'E8b', event_type: 'PAYMENT.SALE.COMPLETED', resource: { billing_agreement_id: 'I-ABC', amount: { total: '29.00', currency: 'USD' } } });
    expect(suspended.events).toEqual([
      { type: 'payment.succeeded', customerRef: 'I-ABC', amountCents: 2900, currency: 'usd', isAddon: false, providerSubscriptionRef: 'I-ABC', subscriptionStatus: 'past_due' },
    ]);
    // A subscription PayPal no longer knows is authoritative too — never active.
    f.routes.set('GET /v1/billing/subscriptions/I-GONE', () => ({ status: 404, body: {} }));
    const gone = await deliver({ id: 'E8c', event_type: 'PAYMENT.SALE.COMPLETED', resource: { billing_agreement_id: 'I-GONE', amount: { total: '29.00', currency: 'USD' } } });
    expect(gone.events[0]).toMatchObject({ type: 'payment.succeeded', customerRef: 'I-GONE', subscriptionStatus: 'canceled' });
    // A transient lookup failure is not a recovery: propagate so PayPal redelivers.
    f.routes.set('GET /v1/billing/subscriptions/I-FLAKY', () => ({ status: 503, body: {} }));
    await expect(
      deliver({ id: 'E8d', event_type: 'PAYMENT.SALE.COMPLETED', resource: { billing_agreement_id: 'I-FLAKY', amount: { total: '29.00', currency: 'USD' } } }),
    ).rejects.toThrow(/503/);
  });

  it('maps PAYMENT.SALE.REFUNDED to payment.refunded keyed on the sale subscription (full and partial)', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/payments/sale/SALE-1', () => ({
      body: {
        id: 'SALE-1',
        state: 'refunded',
        billing_agreement_id: 'I-ABC',
        amount: { total: '29.00', currency: 'USD' },
      },
    }));
    const full = await deliver({
      id: 'E13',
      event_type: 'PAYMENT.SALE.REFUNDED',
      resource: {
        id: 'REF-1',
        sale_id: 'SALE-1',
        state: 'completed',
        amount: { total: '29.00', currency: 'USD' },
      },
    });
    expect(f.calls.some((c) => c.method === 'GET' && c.url.endsWith('/v1/payments/sale/SALE-1'))).toBe(true);
    expect(full.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-1',
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);

    f.routes.set('GET /v1/payments/sale/SALE-1', () => ({
      body: {
        id: 'SALE-1',
        state: 'partially_refunded',
        billing_agreement_id: 'I-ABC',
        amount: { total: '29.00', currency: 'USD' },
      },
    }));
    const partial = await deliver({
      id: 'E13p',
      event_type: 'PAYMENT.SALE.REFUNDED',
      resource: {
        id: 'REF-2',
        sale_id: 'SALE-1',
        state: 'completed',
        amount: { total: '10.00', currency: 'USD' },
      },
    });
    expect(partial.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-1',
        amountCents: 1000,
        currency: 'usd',
        fullRefund: false,
      },
    ]);
  });

  it('maps PAYMENT.SALE.REVERSED to a full payment.refunded keyed on the billing agreement', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    const direct = await deliver({
      id: 'E14',
      event_type: 'PAYMENT.SALE.REVERSED',
      resource: {
        id: 'SALE-2',
        billing_agreement_id: 'I-ABC',
        state: 'refunded',
        amount: { total: '29.00', currency: 'USD' },
      },
    });
    expect(direct.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-2',
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);

    // Refund-shaped reversal payloads resolve the subscription from the sale.
    f.routes.set('GET /v1/payments/sale/SALE-3', () => ({
      body: { id: 'SALE-3', billing_agreement_id: 'I-ABC', amount: { total: '29.00', currency: 'USD' } },
    }));
    const lookedUp = await deliver({
      id: 'E14b',
      event_type: 'PAYMENT.SALE.REVERSED',
      resource: { id: 'REF-3', sale_id: 'SALE-3', amount: { total: '29.00', currency: 'USD' } },
    });
    expect(lookedUp.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-3',
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);
  });

  it('maps CUSTOMER.DISPUTE.CREATED to payment.disputed keyed on the disputed sale subscription', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/payments/sale/SALE-4', () => ({
      body: { id: 'SALE-4', billing_agreement_id: 'I-ABC', amount: { total: '29.00', currency: 'USD' } },
    }));
    const disputed = await deliver({
      id: 'E15',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      resource: {
        dispute_id: 'PP-D-1',
        reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
        dispute_amount: { value: '29.00', currency_code: 'USD' },
        disputed_transactions: [{ seller_transaction_id: 'SALE-4' }],
      },
    });
    expect(disputed.events).toEqual([
      {
        type: 'payment.disputed',
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-4',
        providerDisputeRef: 'PP-D-1',
        amountCents: 2900,
        currency: 'usd',
        reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
      },
    ]);
  });

  it('ignores refunds, reversals and disputes for sales with no subscription, and propagates lookup failures', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    // A one-off sale has no billing agreement.
    f.routes.set('GET /v1/payments/sale/SALE-ONE', () => ({ body: { id: 'SALE-ONE', amount: { total: '29.00', currency: 'USD' } } }));
    expect(
      (
        await deliver({
          id: 'E16a',
          event_type: 'PAYMENT.SALE.REFUNDED',
          resource: { id: 'REF-4', sale_id: 'SALE-ONE', amount: { total: '29.00', currency: 'USD' } },
        })
      ).events,
    ).toEqual([]);
    expect(
      (
        await deliver({
          id: 'E16b',
          event_type: 'CUSTOMER.DISPUTE.CREATED',
          resource: {
            dispute_id: 'PP-D-2',
            dispute_amount: { value: '29.00', currency_code: 'USD' },
            disputed_transactions: [{ seller_transaction_id: 'SALE-ONE' }],
          },
        })
      ).events,
    ).toEqual([]);
    // A missing sale is authoritative (not ours); a transient failure retries.
    expect(
      (
        await deliver({
          id: 'E16c',
          event_type: 'PAYMENT.SALE.REFUNDED',
          resource: { id: 'REF-5', sale_id: 'SALE-GONE', amount: { total: '29.00', currency: 'USD' } },
        })
      ).events,
    ).toEqual([]);
    f.routes.set('GET /v1/payments/sale/SALE-FLAKY', () => ({ status: 503, body: {} }));
    await expect(
      deliver({
        id: 'E16d',
        event_type: 'PAYMENT.SALE.REFUNDED',
        resource: { id: 'REF-6', sale_id: 'SALE-FLAKY', amount: { total: '29.00', currency: 'USD' } },
      }),
    ).rejects.toThrow(/503/);
  });

  it('drops events whose plan is not a Postmill plan, but a failed plan lookup propagates so PayPal redelivers', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ body: { verification_status: 'SUCCESS' } }));
    f.routes.set('GET /v1/billing/plans/P-X', () => ({ body: { id: 'P-X', name: 'Something else' } }));
    expect((await deliver({ id: 'E10', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: sub({ plan_id: 'P-X' }) })).events).toEqual([]);
    f.routes.set('GET /v1/billing/plans/P-DOWN', () => ({ status: 503, body: {} }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ plan_id: 'P-DOWN', status: 'CANCELLED' }) }));
    await expect(deliver({ id: 'E11', event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: sub({ plan_id: 'P-DOWN', status: 'CANCELLED' }) })).rejects.toThrow(/503/);
  });

  it('a verification-API outage is a plain (retryable) error, not a forgery verdict', async () => {
    f.routes.set('POST /v1/notifications/verify-webhook-signature', () => ({ status: 503, body: {} }));
    await expect(deliver({ id: 'E12', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: sub() })).rejects.toSatisfy(
      (e: Error) => !(e instanceof PaymentsWebhookVerificationError) && /verification call failed/.test(e.message),
    );
  });
});

describe('charges + refunds', () => {
  it('lists completed transactions and refunds via sale then capture', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ start_time: '2026-01-01T00:00:00Z' }) }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC/transactions', () => ({
      body: { transactions: [{ id: 'T1', status: 'COMPLETED', time: '2026-02-01T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } }, { id: 'T2', status: 'DECLINED', time: '2026-02-02T00:00:00Z' }] },
    }));
    expect(await adapter.listCharges('I-ABC')).toEqual([{ id: 'T1', amountCents: 2900, currency: 'usd', createdAt: new Date('2026-02-01T00:00:00Z'), refunded: false, amountRefundedCents: 0, description: null, receiptUrl: null, invoicePdfUrl: null }]);
    f.routes.set('POST /v1/payments/sale/T1/refund', () => ({ status: 404, body: {} }));
    f.routes.set('POST /v2/payments/captures/T1/refund', () => ({ body: { status: 'COMPLETED' } }));
    f.routes.set('POST /v1/payments/sale/T2/refund', () => ({ status: 404, body: {} }));
    f.routes.set('POST /v2/payments/captures/T2/refund', () => ({ status: 404, body: {} }));
    f.routes.set('POST /v1/payments/sale/T-FOREIGN/refund', () => ({ body: {} }));
    expect(await adapter.refund('I-ABC', ['T1', 'T2', 'T-FOREIGN'])).toEqual({ refunded: ['T1'], failed: ['T2', 'T-FOREIGN'] });
    expect(f.calls.some((c) => c.url.includes('/T-FOREIGN/refund'))).toBe(false);
  });

  it('reports the provider refunded amount for full and partial refunds', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ start_time: '2026-01-01T00:00:00Z' }) }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC/transactions', () => ({
      body: {
        transactions: [
          { id: 'T1', status: 'COMPLETED', time: '2026-02-01T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } },
          { id: 'T2', status: 'REFUNDED', time: '2026-02-02T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } },
          { id: 'T3', status: 'PARTIALLY_REFUNDED', time: '2026-02-03T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } },
          { id: 'T4', status: 'PARTIALLY_REFUNDED', time: '2026-02-04T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } },
          { id: 'T5', status: 'DECLINED', time: '2026-02-05T00:00:00Z' },
        ],
      },
    }));
    // T3 is a sale; its payment owns two partial refunds — plus a refund for a
    // sibling sale and a pending refund that must both be ignored.
    f.routes.set('GET /v1/payments/sale/T3', () => ({ body: { parent_payment: 'PAY-3' } }));
    f.routes.set('GET /v1/payments/payment/PAY-3', () => ({
      body: {
        transactions: [
          {
            related_resources: [
              { refund: { state: 'completed', amount: { total: '10.00', currency: 'USD' }, sale_id: 'T3' } },
              { refund: { state: 'completed', amount: { total: '5.00', currency: 'USD' }, sale_id: 'T3' } },
              { refund: { state: 'completed', amount: { total: '3.00', currency: 'USD' }, sale_id: 'T-OTHER' } },
              { refund: { state: 'pending', amount: { total: '2.00', currency: 'USD' }, sale_id: 'T3' } },
            ],
          },
        ],
      },
    }));
    // T4 is a capture; the sale lookup misses and the capture path resolves it.
    f.routes.set('GET /v1/payments/sale/T4', () => ({ status: 404, body: {} }));
    f.routes.set('GET /v1/payments/capture/T4', () => ({ body: { parent_payment: 'PAY-4' } }));
    f.routes.set('GET /v1/payments/payment/PAY-4', () => ({
      body: { transactions: [{ related_resources: [{ refund: { state: 'completed', amount: { total: '7.25', currency: 'USD' } } }] }] },
    }));

    expect((await adapter.listCharges('I-ABC')).map(({ id, refunded, amountRefundedCents }) => ({ id, refunded, amountRefundedCents }))).toEqual([
      { id: 'T1', refunded: false, amountRefundedCents: 0 },
      { id: 'T2', refunded: true, amountRefundedCents: 2900 },
      { id: 'T3', refunded: true, amountRefundedCents: 1500 },
      { id: 'T4', refunded: true, amountRefundedCents: 725 },
    ]);
    expect(f.calls.some((c) => c.method === 'GET' && c.url.endsWith('/v1/payments/sale/T2'))).toBe(false);
  });

  it('fails the history on a non-404 refund lookup error instead of guessing an amount', async () => {
    f.routes.set('GET /v1/billing/subscriptions/I-ABC', () => ({ body: sub({ start_time: '2026-01-01T00:00:00Z' }) }));
    f.routes.set('GET /v1/billing/subscriptions/I-ABC/transactions', () => ({
      body: {
        transactions: [
          { id: 'T3', status: 'PARTIALLY_REFUNDED', time: '2026-02-03T00:00:00Z', amount_with_breakdown: { gross_amount: { value: '29.00', currency_code: 'USD' } } },
        ],
      },
    }));
    f.routes.set('GET /v1/payments/sale/T3', () => ({ status: 503, body: {} }));

    await expect(adapter.listCharges('I-ABC')).rejects.toThrow('503');
    expect(f.calls.some((c) => c.method === 'GET' && c.url.endsWith('/v1/payments/capture/T3'))).toBe(false);
  });
});
