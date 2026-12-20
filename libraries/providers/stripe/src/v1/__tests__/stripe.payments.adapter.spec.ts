import { describe, it, expect, vi, beforeEach } from 'vitest';

// Build a fresh client mock per test: implementations set by one test (e.g.
// products.list) must never leak into another, which matters under shuffle.
const stripeMockState = vi.hoisted(() => {
  const build = () => ({
    webhooks: { constructEvent: vi.fn() },
    subscriptions: {
      retrieve: vi.fn(),
      list: vi.fn().mockResolvedValue({ data: [] }),
      update: vi.fn().mockResolvedValue({}),
      cancel: vi.fn().mockResolvedValue({}),
      create: vi.fn().mockResolvedValue({ id: 'sub_addon_new', status: 'active' }),
    },
    customers: { create: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    products: { list: vi.fn().mockResolvedValue({ data: [] }), create: vi.fn() },
    prices: { list: vi.fn().mockResolvedValue({ data: [] }), create: vi.fn() },
    checkout: { sessions: { create: vi.fn() } },
    promotionCodes: { list: vi.fn().mockResolvedValue({ data: [] }) },
    charges: { list: vi.fn().mockResolvedValue({ data: [] }), retrieve: vi.fn() },
    invoicePayments: { list: vi.fn().mockResolvedValue({ data: [] }) },
    invoices: { retrieve: vi.fn(), createPreview: vi.fn() },
    refunds: { create: vi.fn() },
    paymentMethods: { list: vi.fn(), detach: vi.fn().mockResolvedValue({}) },
    paymentIntents: { retrieve: vi.fn(), create: vi.fn(), cancel: vi.fn().mockResolvedValue({}) },
    billingPortal: { sessions: { create: vi.fn().mockResolvedValue({ url: 'https://portal' }) } },
  });
  return { build, current: build() };
});

vi.mock('stripe', () => ({
  default: class MockStripe {
    webhooks = stripeMockState.current.webhooks;
    subscriptions = stripeMockState.current.subscriptions;
    customers = stripeMockState.current.customers;
    products = stripeMockState.current.products;
    prices = stripeMockState.current.prices;
    checkout = stripeMockState.current.checkout;
    promotionCodes = stripeMockState.current.promotionCodes;
    charges = stripeMockState.current.charges;
    invoicePayments = stripeMockState.current.invoicePayments;
    invoices = stripeMockState.current.invoices;
    refunds = stripeMockState.current.refunds;
    paymentMethods = stripeMockState.current.paymentMethods;
    paymentIntents = stripeMockState.current.paymentIntents;
    billingPortal = stripeMockState.current.billingPortal;
  },
}));

let mockStripe = stripeMockState.current;

import { StripePaymentsAdapter, stripePaymentsModule } from '../payments.adapter';
import { PaymentsWebhookVerificationError } from '@postmill-ai/provider-kernel';

const PLAN = { tier: 'PRO' as const, monthlyCents: 2900, yearlyCents: 29000, currency: 'usd' };
const webhookInput = (event: any) => {
  mockStripe.webhooks.constructEvent.mockReturnValue(event);
  return { rawBody: Buffer.from('{}'), headers: { 'stripe-signature': 'sig' }, query: {} };
};
const subEvent = (type: string, status = 'active', metadata: Record<string, string> = {}) => ({
  id: 'evt_1',
  type,
  data: {
    object: {
      id: 'sub_1',
      customer: 'cus_1',
      status,
      cancel_at: null as number | null,
      metadata: { service: 'postmill', billing: 'TEAM', period: 'MONTHLY', uniqueId: 'u1', ...metadata },
    },
  },
});

const stripeCharge = (extra: Record<string, unknown> = {}) => ({
  id: 'ch_1',
  status: 'succeeded',
  amount: 2900,
  currency: 'usd',
  created: 1_700_000_000,
  refunded: false,
  amount_refunded: 0,
  description: 'x',
  receipt_url: 'r',
  payment_intent: null,
  ...extra,
});

let adapter: StripePaymentsAdapter;

beforeEach(() => {
  mockStripe = stripeMockState.current = stripeMockState.build();
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  process.env.STRIPE_SECRET_KEY = 'sk_test';
  process.env.STRIPE_SIGNING_KEY = 'whsec';
  delete process.env.STRIPE_DISCOUNT_ID;
  adapter = new StripePaymentsAdapter();
});

describe('config', () => {
  it('is enabled by the publishable key alone and exposes only public config', () => {
    expect(adapter.isConfigured()).toBe(true);
    expect(adapter.publicConfig()).toMatchObject({ providerId: 'stripe', checkoutMode: 'embedded', publicKey: 'pk_test' });
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    expect(adapter.isConfigured()).toBe(false);
  });
});

describe('manifest webhook instructions', () => {
  it('lists every Stripe event required by receiveWebhook and the docs', () => {
    const instructions = stripePaymentsModule.manifest.webhookInstructions || '';
    for (const event of [
      'customer.subscription.created',
      'customer.subscription.updated',
      'customer.subscription.deleted',
      'customer.subscription.trial_will_end',
      'invoice.upcoming',
      'invoice.payment_succeeded',
      'invoice.payment_failed',
      'charge.refunded',
      'charge.dispute.created',
    ]) {
      expect(instructions).toContain(event);
    }
  });
});

describe('receiveWebhook', () => {
  it('rejects a bad signature with PaymentsWebhookVerificationError', async () => {
    mockStripe.webhooks.constructEvent.mockImplementation(() => {
      throw new Error('bad sig');
    });
    await expect(
      adapter.receiveWebhook({ rawBody: Buffer.from(''), headers: {}, query: {} }),
    ).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
  });

  it('ignores foreign-service events without ledgering them', async () => {
    const r = await adapter.receiveWebhook(webhookInput(subEvent('customer.subscription.created', 'active', { service: 'other' })));
    expect(r).toEqual({ eventId: 'evt_1', eventType: 'customer.subscription.created', events: [], skipRecord: true });
  });

  it('maps created → activated with the metadata-derived state and a card-check request', async () => {
    const r = await adapter.receiveWebhook(webhookInput(subEvent('customer.subscription.created', 'trialing')));
    expect(r.events).toEqual([
      {
        type: 'subscription.activated',
        customerRef: 'cus_1',
        requiresCardCheck: true,
        state: {
          tier: 'TEAM',
          period: 'MONTHLY',
          status: 'trialing',
          identifier: 'u1',
          providerSubscriptionRef: 'sub_1',
          isTrialing: true,
          cancelAt: null,
          pendingTier: null,
          trialEndsAt: null,
          currentPeriodEnd: null,
        },
      },
    ]);
  });

  it('maps updated/past_due → past_due, deleted → canceled, addon → addons.changed', async () => {
    expect((await adapter.receiveWebhook(webhookInput(subEvent('customer.subscription.updated', 'past_due')))).events[0]).toEqual({
      type: 'subscription.past_due',
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_1',
    });
    expect((await adapter.receiveWebhook(webhookInput(subEvent('customer.subscription.deleted')))).events[0]).toEqual({
      type: 'subscription.canceled',
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_1',
      identifier: 'u1',
    });
    expect((await adapter.receiveWebhook(webhookInput(subEvent('customer.subscription.updated', 'active', { addon: 'storage' })))).events[0]).toEqual({
      type: 'addons.changed',
      customerRef: 'cus_1',
    });
  });

  it('maps invoice.payment_succeeded via the live subscription and invoice.payment_failed', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_1',
      customer: 'cus_1',
      status: 'active',
      metadata: { service: 'postmill', userId: 'user-1', ud: 'track-1' },
    });
    const paid = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_inv',
        type: 'invoice.payment_succeeded',
        data: { object: { amount_paid: 2900, currency: 'usd', customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_1' } } } },
      }),
    );
    expect(paid.events[0]).toEqual({
      type: 'payment.succeeded',
      customerRef: 'cus_1',
      amountCents: 2900,
      currency: 'usd',
      isAddon: false,
      providerSubscriptionRef: 'sub_1',
      subscriptionStatus: 'active',
      userIdHint: 'user-1',
      trackingRef: 'track-1',
    });

    const failed = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_fail',
        type: 'invoice.payment_failed',
        data: { object: { customer: 'cus_1', parent: { subscription_details: { subscription: { id: 'sub_1' } } } } },
      }),
    );
    expect(failed.events[0]).toEqual({ type: 'payment.failed', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1', isAddon: false });
  });

  it('classifies a failed add-on invoice using its subscription metadata', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_addon',
      customer: 'cus_1',
      status: 'past_due',
      metadata: { service: 'postmill', addon: 'channels' },
    });

    const failed = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_addon_fail',
        type: 'invoice.payment_failed',
        data: { object: { customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_addon' } } } },
      }),
    );

    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_addon');
    expect(failed.events[0]).toEqual({
      type: 'payment.failed',
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_addon',
      isAddon: true,
    });
  });

  it('maps trial_will_end using the invoice preview amount and trial charge date', async () => {
    const base = subEvent('customer.subscription.trial_will_end', 'trialing');
    const sub = {
      ...base.data.object,
      trial_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000,
      items: { data: [{ current_period_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000 }] },
    };
    mockStripe.invoices.createPreview.mockResolvedValue({
      amount_due: 2900,
      currency: 'usd',
      period_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000,
    });
    const r = await adapter.receiveWebhook(
      webhookInput({ ...base, data: { object: sub } }),
    );
    expect(mockStripe.invoices.createPreview).toHaveBeenCalledWith({ subscription: 'sub_1' });
    expect(r.events).toEqual([
      {
        type: 'subscription.renewal_upcoming',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
        kind: 'trial_end',
        amountCents: 2900,
        currency: 'usd',
        chargeDate: new Date('2030-01-15T00:00:00.000Z'),
        tier: 'TEAM',
        period: 'MONTHLY',
      },
    ]);
  });

  it('maps annual invoice.upcoming and skips cancelled or foreign subscriptions', async () => {
    const invoice = {
      amount_due: 29000,
      currency: 'usd',
      next_payment_attempt: Date.parse('2030-01-15T00:00:00.000Z') / 1000,
      period_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000,
      parent: { subscription_details: { subscription: 'sub_1' } },
    };
    const sub = {
      ...subEvent('customer.subscription.updated', 'active').data.object,
      metadata: { service: 'postmill', billing: 'TEAM', period: 'YEARLY', uniqueId: 'u1' },
      items: { data: [{ current_period_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000 }] },
    };
    mockStripe.subscriptions.retrieve.mockResolvedValue(sub);
    const r = await adapter.receiveWebhook(
      webhookInput({ id: 'evt_upcoming', type: 'invoice.upcoming', data: { object: invoice } }),
    );
    expect(r.events).toEqual([
      {
        type: 'subscription.renewal_upcoming',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
        kind: 'renewal',
        amountCents: 29000,
        currency: 'usd',
        chargeDate: new Date('2030-01-15T00:00:00.000Z'),
        tier: 'TEAM',
        period: 'YEARLY',
      },
    ]);

    mockStripe.subscriptions.retrieve.mockResolvedValue({ ...sub, cancel_at_period_end: true });
    expect(
      (await adapter.receiveWebhook(
        webhookInput({ id: 'evt_cancel', type: 'invoice.upcoming', data: { object: invoice } }),
      )).events,
    ).toEqual([]);

    mockStripe.subscriptions.retrieve.mockResolvedValue({
      ...sub,
      metadata: { ...sub.metadata, service: 'other' },
    });
    expect(
      await adapter.receiveWebhook(
        webhookInput({ id: 'evt_foreign', type: 'invoice.upcoming', data: { object: invoice } }),
      ),
    ).toEqual({ eventId: 'evt_foreign', eventType: 'invoice.upcoming', events: [], skipRecord: true });
  });

  it('ignores a foreign subscription invoice without emitting payment events or ledgering it', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_foreign',
      customer: 'cus_1',
      status: 'past_due',
      metadata: { service: 'other-app' },
    });

    for (const [id, type] of [
      ['evt_foreign_paid', 'invoice.payment_succeeded'],
      ['evt_foreign_failed', 'invoice.payment_failed'],
    ] as const) {
      const r = await adapter.receiveWebhook(
        webhookInput({
          id,
          type,
          data: {
            object: {
              customer: 'cus_1',
              amount_paid: 2900,
              currency: 'usd',
              parent: { subscription_details: { subscription: 'sub_foreign' } },
            },
          },
        }),
      );
      expect(r).toEqual({ eventId: id, eventType: type, events: [], skipRecord: true });
    }
    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_foreign');
  });

  it('ignores one-off invoices with no subscription instead of acting on them', async () => {
    const r = await adapter.receiveWebhook(
      webhookInput({ id: 'evt_x', type: 'invoice.payment_succeeded', data: { object: { customer: 'cus_1', parent: {} } } }),
    );
    expect(r.events).toEqual([]);
    expect(r.skipRecord).toBe(true);
    expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it('maps charge.refunded for a Postmill-owned charge, full and partial', async () => {
    const owned = stripeCharge({
      id: 'ch_owned',
      customer: 'cus_1',
      metadata: { service: 'postmill' },
      refunded: true,
      amount_refunded: 2900,
    });
    const full = await adapter.receiveWebhook(
      webhookInput({ id: 'evt_refund_full', type: 'charge.refunded', data: { object: owned } })
    );
    expect(full.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'cus_1',
        providerChargeRef: 'ch_owned',
        isAddon: false,
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);

    const partial = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_refund_partial',
        type: 'charge.refunded',
        data: {
          object: stripeCharge({
            id: 'ch_owned',
            customer: 'cus_1',
            metadata: { service: 'postmill' },
            refunded: false,
            amount_refunded: 1000,
          }),
        },
      })
    );
    expect(partial.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'cus_1',
        providerChargeRef: 'ch_owned',
        isAddon: false,
        amountCents: 1000,
        currency: 'usd',
        fullRefund: false,
      },
    ]);
  });

  it('carries the paid subscription and add-on flag on refund and dispute events', async () => {
    mockStripe.invoicePayments.list.mockResolvedValue({
      data: [
        {
          invoice: {
            id: 'in_base',
            parent: { subscription_details: { subscription: 'sub_live' } },
          },
        },
      ],
    });
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_live',
      metadata: { service: 'postmill', billing: 'TEAM' },
    });
    const baseRefund = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_refund_base',
        type: 'charge.refunded',
        data: {
          object: stripeCharge({
            id: 'ch_base',
            customer: 'cus_1',
            payment_intent: 'pi_base',
            metadata: { service: 'postmill' },
            refunded: true,
            amount_refunded: 2900,
          }),
        },
      })
    );
    expect(baseRefund.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'cus_1',
        providerChargeRef: 'ch_base',
        providerSubscriptionRef: 'sub_live',
        isAddon: false,
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);

    mockStripe.invoicePayments.list.mockResolvedValue({
      data: [
        {
          invoice: {
            id: 'in_addon',
            parent: { subscription_details: { subscription: 'sub_addon' } },
          },
        },
      ],
    });
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_addon',
      metadata: { service: 'postmill', addon: 'storage' },
    });
    mockStripe.charges.retrieve.mockResolvedValue(
      stripeCharge({
        id: 'ch_addon',
        customer: 'cus_1',
        payment_intent: 'pi_addon',
        metadata: { service: 'postmill' },
      })
    );
    const addonDispute = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_dispute_addon',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_addon',
            charge: 'ch_addon',
            amount: 2900,
            currency: 'usd',
            reason: 'fraudulent',
          },
        },
      })
    );
    expect(addonDispute.events).toEqual([
      {
        type: 'payment.disputed',
        customerRef: 'cus_1',
        providerChargeRef: 'ch_addon',
        providerSubscriptionRef: 'sub_addon',
        isAddon: true,
        providerDisputeRef: 'dp_addon',
        amountCents: 2900,
        currency: 'usd',
        reason: 'fraudulent',
      },
    ]);
  });

  it('resolves the charge subscription through the payment intent invoice when ownership is proven by the invoice', async () => {
    mockStripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_invoice',
      metadata: {},
    });
    mockStripe.invoicePayments.list.mockResolvedValue({
      data: [
        {
          invoice: {
            id: 'in_linked',
            parent: {
              subscription_details: {
                subscription: 'sub_linked',
                metadata: { service: 'postmill' },
              },
            },
          },
        },
      ],
    });
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_linked',
      metadata: { service: 'postmill', addon: 'channels' },
    });
    const r = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_refund_linked',
        type: 'charge.refunded',
        data: {
          object: stripeCharge({
            id: 'ch_linked',
            customer: 'cus_shared',
            payment_intent: 'pi_invoice',
            refunded: true,
            amount_refunded: 2900,
          }),
        },
      })
    );
    expect(r.events).toEqual([
      {
        type: 'payment.refunded',
        customerRef: 'cus_shared',
        providerChargeRef: 'ch_linked',
        providerSubscriptionRef: 'sub_linked',
        isAddon: true,
        amountCents: 2900,
        currency: 'usd',
        fullRefund: true,
      },
    ]);
  });

  it('resolves charge.refunded ownership through the payment intent when metadata is absent', async () => {
    mockStripe.charges.retrieve.mockResolvedValue(
      stripeCharge({ id: 'ch_pi', customer: 'cus_shared', payment_intent: 'pi_own' })
    );
    mockStripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_own',
      metadata: { service: 'postmill' },
    });
    mockStripe.invoicePayments.list.mockResolvedValue({ data: [] });

    const r = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_refund_pi',
        type: 'charge.refunded',
        data: {
          object: stripeCharge({
            id: 'ch_pi',
            customer: 'cus_shared',
            payment_intent: 'pi_own',
            refunded: true,
            amount_refunded: 2900,
          }),
        },
      })
    );
    expect(mockStripe.paymentIntents.retrieve).toHaveBeenCalledWith('pi_own');
    expect(r.events[0]).toMatchObject({
      type: 'payment.refunded',
      customerRef: 'cus_shared',
      providerChargeRef: 'ch_pi',
      fullRefund: true,
    });
  });

  it('ignores charge.refunded for a foreign charge on a shared customer', async () => {
    mockStripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_foreign',
      metadata: { service: 'other-app' },
    });
    mockStripe.invoicePayments.list.mockResolvedValue({ data: [] });

    const r = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_refund_foreign',
        type: 'charge.refunded',
        data: {
          object: stripeCharge({
            id: 'ch_foreign',
            customer: 'cus_shared',
            payment_intent: 'pi_foreign',
            refunded: true,
            amount_refunded: 2900,
          }),
        },
      })
    );
    expect(r).toEqual({
      eventId: 'evt_refund_foreign',
      eventType: 'charge.refunded',
      events: [],
      skipRecord: true,
    });
  });

  it('maps charge.dispute.created through the disputed charge and its ownership', async () => {
    mockStripe.charges.retrieve.mockResolvedValue(
      stripeCharge({
        id: 'ch_disputed',
        customer: 'cus_1',
        metadata: { service: 'postmill' },
      })
    );

    const r = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_dispute',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_1',
            charge: 'ch_disputed',
            amount: 2900,
            currency: 'usd',
            reason: 'fraudulent',
          },
        },
      })
    );
    expect(mockStripe.charges.retrieve).toHaveBeenCalledWith('ch_disputed');
    expect(r.events).toEqual([
      {
        type: 'payment.disputed',
        customerRef: 'cus_1',
        providerChargeRef: 'ch_disputed',
        isAddon: false,
        providerDisputeRef: 'dp_1',
        amountCents: 2900,
        currency: 'usd',
        reason: 'fraudulent',
      },
    ]);
  });

  it('ignores a dispute for a foreign charge and one whose charge is missing', async () => {
    mockStripe.charges.retrieve.mockResolvedValueOnce(
      stripeCharge({
        id: 'ch_foreign',
        customer: 'cus_shared',
        payment_intent: 'pi_foreign',
      })
    );
    mockStripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_foreign',
      metadata: { service: 'other-app' },
    });
    mockStripe.invoicePayments.list.mockResolvedValue({ data: [] });
    const foreign = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_dispute_foreign',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_foreign',
            charge: 'ch_foreign',
            amount: 2900,
            currency: 'usd',
            reason: 'fraudulent',
          },
        },
      })
    );
    expect(foreign).toEqual({
      eventId: 'evt_dispute_foreign',
      eventType: 'charge.dispute.created',
      events: [],
      skipRecord: true,
    });

    mockStripe.charges.retrieve.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { statusCode: 404 })
    );
    const missing = await adapter.receiveWebhook(
      webhookInput({
        id: 'evt_dispute_missing',
        type: 'charge.dispute.created',
        data: { object: { id: 'dp_missing', charge: 'ch_missing', amount: 100, currency: 'usd' } },
      })
    );
    expect(missing).toEqual({
      eventId: 'evt_dispute_missing',
      eventType: 'charge.dispute.created',
      events: [],
      skipRecord: true,
    });
  });

  it('leaves charge refund/dispute ownership lookup failures retryable', async () => {
    mockStripe.charges.retrieve.mockRejectedValue(Object.assign(new Error('Request timed out'), { statusCode: 500 }));
    await expect(
      adapter.receiveWebhook(
        webhookInput({
          id: 'evt_dispute_timeout',
          type: 'charge.dispute.created',
          data: { object: { id: 'dp_x', charge: 'ch_x', amount: 100, currency: 'usd' } },
        })
      )
    ).rejects.toThrow('Request timed out');
  });

  it('produces no events for invoice.upcoming on a trialing subscription', async () => {
    const invoice = {
      amount_due: 2900,
      currency: 'usd',
      period_end: Date.parse('2030-01-15T00:00:00.000Z') / 1000,
      parent: { subscription_details: { subscription: 'sub_1' } },
    };
    mockStripe.subscriptions.retrieve.mockResolvedValue(
      subEvent('customer.subscription.updated', 'trialing').data.object,
    );
    const r = await adapter.receiveWebhook(
      webhookInput({ id: 'evt_trial_upcoming', type: 'invoice.upcoming', data: { object: invoice } }),
    );
    expect(r.events).toEqual([]);
    expect(mockStripe.invoices.createPreview).not.toHaveBeenCalled();
  });
});

describe('catalog + checkout', () => {
  it('creates the product and price on demand and returns an embedded client secret', async () => {
    mockStripe.products.create.mockResolvedValue({ id: 'prod_1' });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_1' });
    mockStripe.checkout.sessions.create.mockResolvedValue({ client_secret: 'cs_1' });
    mockStripe.promotionCodes.list.mockResolvedValue({
      data: [{ code: 'WELCOME', metadata: { autoapply: 'true' }, promotion: { coupon: { metadata: {} } } }],
    });

    const r = await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'MONTHLY',
      allowTrial: true,
      identifier: 'uid-1',
      trackingRef: 'track-1',
      metadata: { utm: 'x', dub: 'click-1' },
      returnUrls: { success: 'https://app/posts?check=uid-1', cancel: 'https://app/billing?cancel=true' },
      mode: 'embedded',
    });

    expect(r).toEqual({ kind: 'client_secret', clientSecret: 'cs_1', autoApplyCoupon: 'WELCOME' });
    expect(mockStripe.products.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'PRO' }));
    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ unit_amount: 2900, recurring: { interval: 'month' }, nickname: 'PRO MONTHLY' }),
    );
    expect(mockStripe.customers.update).toHaveBeenCalledWith('cus_1', {
      email: 'a@b.c',
      metadata: { dubCustomerExternalId: 'user-1', dubClickId: 'click-1' },
    });
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ui_mode: 'custom',
        mode: 'subscription',
        return_url: 'https://app/posts?check=uid-1',
        allow_promotion_codes: true,
        subscription_data: {
          trial_period_days: 30,
          metadata: expect.objectContaining({
            service: 'postmill',
            billing: 'PRO',
            period: 'MONTHLY',
            utm: 'x',
            dub: 'click-1',
            userId: 'user-1',
            uniqueId: 'uid-1',
            ud: 'track-1',
          }),
        },
      }),
    );
  });

  it('pages past the first 100 promotion codes to apply an auto-apply code on page 2 (KAN-909)', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_1',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.checkout.sessions.create.mockResolvedValue({ client_secret: 'cs_1' });
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: `promo_${i}`,
      code: `OTHER_${i}`,
      metadata: {},
      promotion: { coupon: { metadata: {} } },
    }));
    mockStripe.promotionCodes.list.mockImplementation(async (params: any) =>
      params.starting_after
        ? {
            data: [
              {
                id: 'promo_auto',
                code: 'WELCOME',
                metadata: { autoapply: 'true' },
                promotion: { coupon: { metadata: {} } },
              },
            ],
            has_more: false,
          }
        : { data: firstPage, has_more: true },
    );

    const r = await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'MONTHLY',
      allowTrial: true,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'embedded',
    });

    expect(r).toEqual({ kind: 'client_secret', clientSecret: 'cs_1', autoApplyCoupon: 'WELCOME' });
    expect(mockStripe.promotionCodes.list).toHaveBeenCalledWith(
      expect.objectContaining({ active: true, limit: 100 }),
    );
    expect(mockStripe.promotionCodes.list).toHaveBeenCalledWith(
      expect.objectContaining({ starting_after: 'promo_99' }),
    );
  });

  it('stops paging promotion codes once a page holds a valid auto-apply code (KAN-909)', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_1',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.checkout.sessions.create.mockResolvedValue({ client_secret: 'cs_1' });
    mockStripe.promotionCodes.list.mockImplementation(async (params: any) => {
      if (params.starting_after) {
        throw new Error('should not page past a page with a valid auto-apply code');
      }
      return {
        data: [
          {
            id: 'promo_auto',
            code: 'WELCOME',
            metadata: { autoapply: 'true' },
            promotion: { coupon: { metadata: {} } },
          },
        ],
        has_more: true,
      };
    });

    const r = await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'MONTHLY',
      allowTrial: true,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'embedded',
    });

    expect(r).toEqual({ kind: 'client_secret', clientSecret: 'cs_1', autoApplyCoupon: 'WELCOME' });
    expect(mockStripe.promotionCodes.list).toHaveBeenCalledTimes(1);
  });

  it('reuses an existing price and returns a hosted redirect', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'pro', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_y',
          currency: 'usd',
          unit_amount: 29000,
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    const r = await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'YEARLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });
    expect(r).toEqual({ kind: 'redirect', url: 'https://checkout' });
    expect(mockStripe.prices.create).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ success_url: 's', cancel_url: 'c', allow_promotion_codes: false, line_items: [{ price: 'price_y', quantity: 1 }] }),
    );
  });

  it('does not reuse a same-amount price in another currency for a plan', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_eur',
          currency: 'eur',
          unit_amount: 29000,
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_usd' });
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    const r = await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'YEARLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });

    expect(r).toEqual({ kind: 'redirect', url: 'https://checkout' });
    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'usd', unit_amount: 29000, recurring: { interval: 'year' } }),
    );
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ line_items: [{ price: 'price_usd', quantity: 1 }] }),
    );
  });

  it('pages past the first 10 products to reuse a plan product instead of duplicating it (KAN-895)', async () => {
    const firstPage = Array.from({ length: 10 }, (_, i) => ({
      id: `prod_${i}`,
      name: `OTHER_${i}`,
    }));
    mockStripe.products.list.mockImplementation(async (params: any) =>
      params.starting_after
        ? { data: [{ id: 'prod_pro', name: 'PRO', metadata: { service: 'postmill' } }], has_more: false }
        : { data: firstPage, has_more: true },
    );
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_y',
          currency: 'usd',
          unit_amount: 29000,
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'YEARLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });

    expect(mockStripe.products.list).toHaveBeenCalledWith(
      expect.objectContaining({ active: true, limit: 100 }),
    );
    expect(mockStripe.products.list).toHaveBeenCalledWith(
      expect.objectContaining({ starting_after: 'prod_9' }),
    );
    expect(mockStripe.products.create).not.toHaveBeenCalled();
    expect(mockStripe.prices.create).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ line_items: [{ price: 'price_y', quantity: 1 }] }),
    );
  });

  it('pages past the first 10 prices to reuse the matching price instead of creating one (KAN-895)', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    const firstPage = Array.from({ length: 10 }, (_, i) => ({
      id: `price_${i}`,
      unit_amount: 100 + i,
      recurring: { interval: 'year' },
    }));
    mockStripe.prices.list.mockImplementation(async (params: any) =>
      params.starting_after
        ? {
            data: [
              {
                id: 'price_y',
                currency: 'usd',
                unit_amount: 29000,
                recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
              },
            ],
            has_more: false,
          }
        : { data: firstPage, has_more: true },
    );
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'YEARLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });

    expect(mockStripe.prices.list).toHaveBeenCalledWith(
      expect.objectContaining({ active: true, product: 'prod_1', limit: 100 }),
    );
    expect(mockStripe.prices.list).toHaveBeenCalledWith(
      expect.objectContaining({ starting_after: 'price_9' }),
    );
    expect(mockStripe.prices.create).not.toHaveBeenCalled();
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ line_items: [{ price: 'price_y', quantity: 1 }] }),
    );
  });

  it('creates a tagged product instead of reusing a foreign same-name product (KAN-1378)', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_foreign', name: 'PRO', metadata: { service: 'other-app' } }],
    });
    mockStripe.products.create.mockResolvedValue({ id: 'prod_postmill' });
    mockStripe.prices.list.mockResolvedValue({ data: [] });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_new' });
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'YEARLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });

    expect(mockStripe.products.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'PRO', metadata: { service: 'postmill' } }),
    );
    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ product: 'prod_postmill', unit_amount: 29000 }),
    );
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ line_items: [{ price: 'price_new', quantity: 1 }] }),
    );
  });

  it('does not reuse quarterly or metered same-amount prices for a plan (KAN-1378)', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_quarterly',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 3, usage_type: 'licensed' },
        },
        {
          id: 'price_metered',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' },
        },
      ],
    });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_m' });
    mockStripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });

    await adapter.createCheckout({
      customerRef: 'cus_1',
      orgId: 'org-1',
      userId: 'user-1',
      email: 'a@b.c',
      plan: PLAN,
      period: 'MONTHLY',
      allowTrial: false,
      identifier: 'uid-1',
      metadata: {},
      returnUrls: { success: 's', cancel: 'c' },
      mode: 'hosted',
    });

    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'usd', unit_amount: 2900, recurring: { interval: 'month' } }),
    );
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ line_items: [{ price: 'price_m', quantity: 1 }] }),
    );
  });

  it('ensureCustomer returns the existing ref or creates one', async () => {
    expect(await adapter.ensureCustomer({ orgId: 'o', orgName: 'Org', email: 'x', existingRef: 'cus_9' })).toBe('cus_9');
    mockStripe.customers.create.mockResolvedValue({ id: 'cus_new' });
    expect(await adapter.ensureCustomer({ orgId: 'o', orgName: 'Org', email: 'noat', existingRef: null })).toBe('cus_new');
    expect(mockStripe.customers.create).toHaveBeenCalledWith({ email: 'noat@postmill.ai', name: 'Org' });
  });
});

describe('plan changes', () => {
  it('upgrade swaps the price with always_invoice and preserves a scheduled cancellation', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_m',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_1', status: 'active', cancel_at_period_end: true, items: { data: [{ id: 'si_1' }] }, metadata: { service: 'postmill' } }] });

    const req = { customerRef: 'cus_1', currentTier: 'STARTER' as const, plan: PLAN, period: 'MONTHLY' as const, direction: 'upgrade' as const, identifier: 'id-1', userId: 'u', metadata: {} };
    expect(await adapter.changePlan(req)).toEqual({ kind: 'applied' });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.objectContaining({ proration_behavior: 'always_invoice', items: [{ id: 'si_1', price: 'price_m', quantity: 1 }] }));
    expect(mockStripe.subscriptions.update.mock.calls[0][1]).not.toHaveProperty('cancel_at_period_end');

    mockStripe.subscriptions.update.mockRejectedValueOnce(new Error('nope'));
    expect(await adapter.changePlan(req)).toEqual({ kind: 'portal', url: 'https://portal' });
  });

  it('upgrade ignores a foreign subscription that sorts first on a shared customer', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_m',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'active', items: { data: [{ id: 'si_foreign' }] }, metadata: { service: 'other-app' } },
        { id: 'sub_1', status: 'active', items: { data: [{ id: 'si_1' }] }, metadata: { service: 'postmill' } },
      ],
    });

    const req = { customerRef: 'cus_shared', currentTier: 'STARTER' as const, plan: PLAN, period: 'MONTHLY' as const, direction: 'upgrade' as const, identifier: 'id-1', userId: 'u', metadata: {} };
    expect(await adapter.changePlan(req)).toEqual({ kind: 'applied' });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.objectContaining({ items: [{ id: 'si_1', price: 'price_m', quantity: 1 }] }));
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_foreign', expect.anything());
  });

  it('upgrades the base subscription when an add-on is listed first', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_m',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_addon', status: 'active', items: { data: [{ id: 'si_addon' }] }, metadata: { service: 'postmill', addon: 'channels' } },
        { id: 'sub_base', status: 'active', items: { data: [{ id: 'si_base' }] }, metadata: { service: 'postmill' } },
      ],
    });

    const req = { customerRef: 'cus_1', currentTier: 'STARTER' as const, plan: PLAN, period: 'MONTHLY' as const, direction: 'upgrade' as const, identifier: 'id-1', userId: 'u', metadata: {} };
    expect(await adapter.changePlan(req)).toEqual({ kind: 'applied' });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_base', expect.objectContaining({
      items: [{ id: 'si_base', price: 'price_m', quantity: 1 }],
    }));
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_addon', expect.anything());
  });

  it('falls back to the portal without modifying an add-on when no base subscription exists', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_m',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [{ id: 'sub_addon', status: 'active', items: { data: [{ id: 'si_addon' }] }, metadata: { service: 'postmill', addon: 'channels' } }],
    });
    const req = { customerRef: 'cus_1', currentTier: 'STARTER' as const, plan: PLAN, period: 'MONTHLY' as const, direction: 'upgrade' as const, identifier: 'id-1', userId: 'u', metadata: {} };

    expect(await adapter.changePlan(req)).toEqual({ kind: 'portal', url: 'https://portal' });
    mockStripe.subscriptions.list.mockResolvedValue({ data: [] });
    expect(await adapter.changePlan(req)).toEqual({ kind: 'portal', url: 'https://portal' });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it('previews proration against the base subscription when an add-on is listed first', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_m',
          currency: 'usd',
          unit_amount: 2900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_addon', status: 'active', items: { data: [{ id: 'si_addon' }] }, metadata: { service: 'postmill', addon: 'channels' } },
        { id: 'sub_base', status: 'active', items: { data: [{ id: 'si_base' }] }, metadata: { service: 'postmill' } },
      ],
    });
    mockStripe.invoices.createPreview.mockResolvedValue({ amount_remaining: 1200 });

    expect(await adapter.previewProration({ customerRef: 'cus_1', plan: PLAN, period: 'MONTHLY' })).toEqual({ amountCents: 1200 });
    expect(mockStripe.invoices.createPreview).toHaveBeenCalledWith(expect.objectContaining({
      subscription: 'sub_base',
      subscription_details: expect.objectContaining({
        items: [{ id: 'si_base', price: 'price_m', quantity: 1 }],
      }),
    }));
  });

  it('upgrade deletes a scheduled downgrade from the subscription metadata', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'AGENCY', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_a',
          currency: 'usd',
          unit_amount: 9900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [{ id: 'sub_1', status: 'active', items: { data: [{ id: 'si_1' }] }, metadata: { service: 'postmill', billing: 'TEAM', pendingTier: 'PRO' } }],
    });
    await adapter.changePlan({ customerRef: 'cus_1', currentTier: 'TEAM', plan: { ...PLAN, tier: 'AGENCY', monthlyCents: 9900 }, period: 'MONTHLY', direction: 'upgrade', identifier: 'id-1', userId: 'u', metadata: {} });
    // Stripe preserves unspecified metadata keys; '' is the documented delete.
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.objectContaining({
      metadata: expect.objectContaining({ billing: 'AGENCY', pendingTier: '' }),
    }));
  });

  it('downgrade on a cancelled subscription keeps cancel_at_period_end and tags pendingTier with no proration', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'PRO', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_y',
          currency: 'usd',
          unit_amount: 29000,
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [{ id: 'sub_1', status: 'active', cancel_at_period_end: true, items: { data: [{ id: 'si_1', price: { recurring: { interval: 'year' } } }] }, metadata: { service: 'postmill', uniqueId: 'orig' } }],
    });
    const r = await adapter.changePlan({ customerRef: 'cus_1', currentTier: 'TEAM', plan: PLAN, period: 'MONTHLY', direction: 'downgrade', identifier: 'id-1', userId: 'u', metadata: {} });
    expect(r).toEqual({ kind: 'pending', tier: 'PRO' });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      proration_behavior: 'none',
      items: [{ id: 'si_1', price: 'price_y', quantity: 1 }],
      metadata: { uniqueId: 'orig', service: 'postmill', billing: 'TEAM', period: 'YEARLY', pendingTier: 'PRO' },
    });
  });

  it('undo restores the current tier with no proration and deletes pendingTier', async () => {
    mockStripe.products.list.mockResolvedValue({
      data: [{ id: 'prod_1', name: 'TEAM', metadata: { service: 'postmill' } }],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_team_y',
          currency: 'usd',
          unit_amount: 29000,
          recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [{ id: 'sub_1', status: 'active', cancel_at_period_end: true, items: { data: [{ id: 'si_1', price: { recurring: { interval: 'year' } } }] }, metadata: { uniqueId: 'orig', service: 'postmill', billing: 'TEAM', period: 'YEARLY', pendingTier: 'PRO' } }],
    });
    const r = await adapter.changePlan({ customerRef: 'cus_1', currentTier: 'TEAM', plan: { ...PLAN, tier: 'TEAM' }, period: 'MONTHLY', direction: 'undo', identifier: 'id-1', userId: 'u', metadata: {} });
    expect(r).toEqual({ kind: 'applied' });
    // The earlier downgrade was applied without proration; undo must not invoice
    // a difference. '' is Stripe's documented metadata-key delete. The exact
    // update also proves undo never touches a scheduled cancellation.
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      proration_behavior: 'none',
      items: [{ id: 'si_1', price: 'price_team_y', quantity: 1 }],
      metadata: { uniqueId: 'orig', service: 'postmill', billing: 'TEAM', period: 'YEARLY', pendingTier: '' },
    });
  });

  it('commitPendingTier rewrites metadata.billing and unsets pendingTier on the given subscription', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({ id: 'sub_1', metadata: { billing: 'TEAM', pendingTier: 'PRO' } });
    await adapter.commitPendingTier('cus_1', 'PRO', 'sub_1');
    // An empty value removes the key in Stripe; a merged `pendingTier: 'PRO'`
    // would let a later snapshot resurrect the committed downgrade.
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { metadata: { billing: 'PRO', pendingTier: '' } });
  });
});

describe('cancel', () => {
  const base = (extra: any = {}) => ({ id: 'sub_1', status: 'active', cancel_at_period_end: false, latest_invoice: null, items: { data: [{ id: 'si' }] }, metadata: { service: 'postmill' }, ...extra });

  it('never selects a foreign subscription on a shared customer', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'active', cancel_at_period_end: false, latest_invoice: null, items: { data: [{ id: 'si_foreign' }] }, metadata: { service: 'other-app' } },
        base(),
      ],
    });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });
    await adapter.setCancelAtPeriodEnd('cus_shared', true);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true, metadata: { service: 'postmill' } });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_foreign', expect.anything());
  });

  it('cancelNow cancels the Postmill subscription, not a foreign one', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'active', metadata: { service: 'other-app' } },
        base(),
      ],
    });
    await adapter.cancelNow('cus_shared');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_foreign');
  });

  it('cancelSubscription cancels only the named Postmill subscription on that customer (KAN-2712)', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_B',
      customer: 'cus_1',
      status: 'active',
      metadata: { service: 'postmill' },
    });
    expect(await adapter.cancelSubscription('cus_1', 'sub_B')).toEqual({ canceled: true });
    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_B');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_B');
    expect(mockStripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it('cancelSubscription refuses a foreign, cross-customer, terminal or missing subscription', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
      id: 'sub_foreign',
      customer: 'cus_1',
      status: 'active',
      metadata: { service: 'other-app' },
    });
    expect(await adapter.cancelSubscription('cus_1', 'sub_foreign')).toEqual({ canceled: false });

    mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
      id: 'sub_other_customer',
      customer: 'cus_2',
      status: 'active',
      metadata: { service: 'postmill' },
    });
    expect(await adapter.cancelSubscription('cus_1', 'sub_other_customer')).toEqual({ canceled: false });

    mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
      id: 'sub_canceled',
      customer: 'cus_1',
      status: 'canceled',
      metadata: { service: 'postmill' },
    });
    expect(await adapter.cancelSubscription('cus_1', 'sub_canceled')).toEqual({ canceled: false });

    mockStripe.subscriptions.retrieve.mockRejectedValueOnce(
      Object.assign(new Error('No such subscription'), { statusCode: 404, code: 'resource_missing' })
    );
    expect(await adapter.cancelSubscription('cus_1', 'sub_gone')).toEqual({ canceled: false });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('cancelSubscription propagates a vendor auth failure', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_B',
      customer: 'cus_1',
      status: 'active',
      metadata: { service: 'postmill' },
    });
    mockStripe.subscriptions.cancel.mockRejectedValueOnce(
      Object.assign(new Error('Invalid API Key'), { statusCode: 401, code: 'api_key_invalid' })
    );
    await expect(adapter.cancelSubscription('cus_1', 'sub_B')).rejects.toThrow('Invalid API Key');
  });

  it('toggle schedules a period-end cancel for base and add-ons', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({ data: [base(), { id: 'sub_a', status: 'active', metadata: { service: 'postmill', addon: 'storage' } }] });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', 'toggle');
    expect(r).toEqual({ cancelAt: new Date(1_800_000_000 * 1000), cancelAtPeriodEnd: true, canceledNow: false });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true, metadata: { service: 'postmill' } });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_a', { cancel_at_period_end: true });
  });

  it('toggle resumes when already scheduled', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({ data: [base({ cancel_at_period_end: true })] });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: null });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', 'toggle');
    expect(r).toEqual({ cancelAt: null, cancelAtPeriodEnd: false, canceledNow: false });
  });

  it('cancels immediately when the latest invoice was written off', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({ data: [base({ latest_invoice: 'in_1' })] });
    mockStripe.invoices.retrieve.mockResolvedValue({ status: 'uncollectible' });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(r.canceledNow).toBe(true);
    expect(mockStripe.invoices.retrieve).toHaveBeenCalledWith('in_1');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('keeps a period-end cancel while an active renewal payment is still processing', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({ data: [base({ latest_invoice: 'in_1' })] });
    mockStripe.invoices.retrieve.mockResolvedValue({ status: 'open' });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(r).toEqual({
      cancelAt: new Date(1_800_000_000 * 1000),
      cancelAtPeriodEnd: true,
      canceledNow: false,
    });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('does not fetch the latest invoice of a past_due base', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [base({ status: 'past_due', latest_invoice: 'in_1' })],
    });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(r.canceledNow).toBe(true);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
    expect(mockStripe.invoices.retrieve).not.toHaveBeenCalled();
  });

  it('finds and cancels a past_due base subscription (KAN-650)', async () => {
    // The status alone (no open/uncollectible invoice) must reach the cancel call.
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [base({ status: 'past_due', latest_invoice: null })],
    });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(r.canceledNow).toBe(true);
    expect(r).toMatchObject({ cancelAtPeriodEnd: false, canceledNow: true });
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('still prefers an active base subscription over a past_due one', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        base({ id: 'sub_old', status: 'past_due' }),
        base({ id: 'sub_new', status: 'active' }),
      ],
    });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });
    await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_new', {
      cancel_at_period_end: true,
      metadata: { service: 'postmill' },
    });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('does not widen other base-subscription lookups to past_due (KAN-650)', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        base({
          status: 'past_due',
          items: { data: [{ id: 'si', price: { recurring: { interval: 'month' } } }] },
        }),
      ],
    });

    await expect(
      adapter.changePlan({
        customerRef: 'cus_1',
        currentTier: 'TEAM',
        plan: PLAN,
        period: 'MONTHLY',
        direction: 'downgrade',
        identifier: 'id-1',
        userId: 'u',
        metadata: {},
      })
    ).rejects.toThrow('No active base subscription to downgrade');

    await expect(adapter.fetchSubscriptionState({ customerRef: 'cus_1' })).resolves.toBeNull();
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it('cancels a past_due add-on along with the failed base subscription (KAN-711)', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        base({ status: 'past_due' }),
        { id: 'sub_a', status: 'past_due', metadata: { service: 'postmill', addon: 'storage' } },
      ],
    });
    const r = await adapter.setCancelAtPeriodEnd('cus_1', true);
    expect(r.canceledNow).toBe(true);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_a');
  });

  it('schedules a past_due add-on for period-end cancel (KAN-711)', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        base(),
        { id: 'sub_a', status: 'past_due', metadata: { service: 'postmill', addon: 'storage' } },
      ],
    });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });

    await adapter.setCancelAtPeriodEnd('cus_1', true);

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_a', {
      cancel_at_period_end: true,
    });
  });

  it('cancels an incomplete add-on instead of scheduling it at period end (KAN-711)', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        base(),
        { id: 'sub_a', status: 'past_due', metadata: { service: 'postmill', addon: 'storage' } },
        { id: 'sub_i', status: 'incomplete', metadata: { service: 'postmill', addon: 'storage' } },
      ],
    });
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });

    await adapter.setCancelAtPeriodEnd('cus_1', true);

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_a', {
      cancel_at_period_end: true,
    });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_i', expect.anything());
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_i');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_1');
  });

  it('cancelNow cancels the base and every related add-on, regardless of list order', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_addon', status: 'active', metadata: { service: 'postmill', addon: 'channels' } },
        base({ id: 'sub_base' }),
        { id: 'sub_canceled', status: 'canceled', metadata: { service: 'postmill', addon: 'storage' } },
      ],
    });

    await adapter.cancelNow('cus_1');

    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_base');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_addon');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_canceled');
  });

  it('cancelNow tears down remaining add-ons without a base and skips terminal subscriptions', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_addon', status: 'active', metadata: { service: 'postmill', addon: 'channels' } },
        { id: 'sub_expired', status: 'incomplete_expired', metadata: { service: 'postmill', addon: 'storage' } },
      ],
    });

    await adapter.cancelNow('cus_1');

    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_addon');
  });

  it('cancelNow tears down the base subscription and every add-on (KAN-711)', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_a', status: 'active', metadata: { service: 'postmill', addon: 'storage' } },
        { id: 'sub_1', status: 'active', metadata: { service: 'postmill' } },
      ],
    });

    await adapter.cancelNow('cus_1');

    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_a');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('cancelNow reports not-canceled and skips rows that can no longer bill', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 's1', status: 'canceled' },
        { id: 's2', status: 'incomplete_expired' },
      ],
    });
    expect(await adapter.cancelNow('cus_1')).toEqual({ canceled: false });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('cancelNow treats a missing Stripe customer as already canceled', async () => {
    mockStripe.subscriptions.list.mockRejectedValue(
      Object.assign(new Error('No such customer'), { statusCode: 404, code: 'resource_missing' }),
    );
    expect(await adapter.cancelNow('cus_gone')).toEqual({ canceled: false });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('cancelNow throws on a Stripe auth failure', async () => {
    mockStripe.subscriptions.list.mockRejectedValue(
      Object.assign(new Error('Invalid API Key provided'), { statusCode: 401, code: 'api_key_invalid' }),
    );
    await expect(adapter.cancelNow('cus_1')).rejects.toThrow('Invalid API Key');
  });

  it('cancelNow reports canceled after tearing down the base subscription and every add-on', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [base(), { id: 'sub_addon', status: 'active', metadata: { service: 'postmill', addon: 'storage' } }],
    });
    expect(await adapter.cancelNow('cus_1')).toEqual({ canceled: true });
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_addon');
  });

  it('cancelNow still cancels the other rows when one lost a race, and throws on a real error', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_1', status: 'active', metadata: { service: 'postmill' } },
        { id: 'sub_2', status: 'active', metadata: { service: 'postmill' } },
      ],
    });
    mockStripe.subscriptions.cancel
      .mockRejectedValueOnce(
        Object.assign(new Error('No such subscription'), { statusCode: 404, code: 'resource_missing' }),
      )
      .mockResolvedValueOnce({});
    expect(await adapter.cancelNow('cus_1')).toEqual({ canceled: true });
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(mockStripe.subscriptions.cancel).toHaveBeenNthCalledWith(2, 'sub_2');

    mockStripe.subscriptions.cancel.mockReset();
    mockStripe.subscriptions.cancel
      .mockRejectedValueOnce(
        Object.assign(new Error('No such subscription'), { statusCode: 404, code: 'resource_missing' }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('Invalid API Key provided'), { statusCode: 401, code: 'api_key_invalid' }),
      );
    await expect(adapter.cancelNow('cus_1')).rejects.toThrow('Invalid API Key');
  });
});

describe('discounts, add-ons, charges', () => {
  it('applyDiscount awaits the check (the monolith did not) and applies the env coupon', async () => {
    process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
    mockStripe.charges.list.mockResolvedValue({ data: [stripeCharge({ amount: 500, payment_intent: 'pi_own' })] });
    expect(await adapter.applyDiscount('cus_1')).toBe(false);
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();

    mockStripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_own', metadata: { service: 'postmill' } });
    mockStripe.charges.list.mockResolvedValue({ data: [stripeCharge({ payment_intent: 'pi_own' })] });
    mockStripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_1', status: 'active', discounts: [], items: { data: [{ price: { recurring: { interval: 'month' } } }] }, metadata: { service: 'postmill' } }] });
    expect(await adapter.applyDiscount('cus_1')).toBe(true);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { discounts: [{ coupon: 'coupon_1' }] });
  });

  it('checks and applies discounts only to the base subscription', async () => {
    process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: { service: 'postmill' } });
    mockStripe.charges.list.mockResolvedValue({ data: [stripeCharge({ payment_intent: 'pi_own' })] });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_addon', status: 'active', metadata: { service: 'postmill', addon: 'channels' }, discounts: [], items: { data: [{ price: { recurring: { interval: 'month' } } }] } },
        { id: 'sub_base', status: 'active', metadata: { service: 'postmill' }, discounts: [], items: { data: [{ price: { recurring: { interval: 'month' } } }] } },
      ],
    });

    expect(await adapter.checkDiscount('cus_1')).toBe(true);
    expect(await adapter.applyDiscount('cus_1')).toBe(true);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_base', { discounts: [{ coupon: 'coupon_1' }] });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_addon', expect.anything());
  });

  it('applyDiscount ignores a foreign subscription on a shared customer', async () => {
    process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: { service: 'postmill' } });
    mockStripe.charges.list.mockResolvedValue({ data: [stripeCharge({ payment_intent: 'pi_own' })] });
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'active', discounts: [], items: { data: [{ price: { recurring: { interval: 'month' } } }] }, metadata: { service: 'other-app' } },
        { id: 'sub_1', status: 'active', discounts: [], items: { data: [{ price: { recurring: { interval: 'month' } } }] }, metadata: { service: 'postmill' } },
      ],
    });
    expect(await adapter.applyDiscount('cus_shared')).toBe(true);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { discounts: [{ coupon: 'coupon_1' }] });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_foreign', expect.anything());
  });

  it('listAddonQuantities sums packs per type and upsertAddon updates or creates', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'a1', status: 'active', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ id: 'si_a1', quantity: 2 }] } },
        { id: 'a2', status: 'trialing', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'b', status: 'active', metadata: { service: 'postmill' }, items: { data: [{ quantity: 1 }] } },
      ],
    });
    expect(await adapter.listAddonQuantities('cus_1')).toEqual({ storage: 3 });

    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    await adapter.upsertAddon('cus_1', addon, 4.7);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a1', {
      cancel_at_period_end: false,
      items: [{ id: 'si_a1', quantity: 4 }],
      metadata: { service: 'postmill', addon: 'storage' },
      proration_behavior: 'always_invoice',
    });
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();

    mockStripe.subscriptions.list.mockResolvedValue({ data: [] });
    mockStripe.products.list.mockResolvedValue({ data: [] });
    mockStripe.products.create.mockResolvedValue({ id: 'prod_addon' });
    mockStripe.prices.list.mockResolvedValue({ data: [] });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_addon' });
    await adapter.upsertAddon('cus_1', addon, 1);
    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      { customer: 'cus_1', items: [{ price: 'price_addon', quantity: 1 }], metadata: { service: 'postmill', addon: 'storage' } },
      { idempotencyKey: 'postmill-addon:cus_1:storage:initial' },
    );
  });

  it('reports past_due add-on types so dunning preserves paid capacity', async () => {
    mockStripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => {
      if (params.status === 'past_due') {
        return {
          data: [
            { id: 'a_past', status: 'past_due', metadata: { service: 'postmill', addon: 'channels' }, items: { data: [{ quantity: 2 }] } },
            { id: 'a_past_dup', status: 'past_due', metadata: { service: 'postmill', addon: 'channels' }, items: { data: [{ quantity: 1 }] } },
            { id: 'base_past', status: 'past_due', metadata: { service: 'postmill' }, items: { data: [{ quantity: 1 }] } },
            { id: 'foreign_past', status: 'past_due', metadata: { service: 'other', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
          ],
        };
      }
      if (params.status === 'active') {
        return {
          data: [
            { id: 'a_active', status: 'active', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 2 }] } },
          ],
        };
      }
      return { data: [] };
    });

    expect(await adapter.listAddonQuantities('cus_1')).toEqual({ storage: 2 });
    expect(await adapter.listPastDueAddonTypes('cus_1')).toEqual(['channels']);
  });

  it('passes the base subscription default payment method when creating an add-on', async () => {
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'sub_base',
          status: 'active',
          default_payment_method: 'pm_base_default',
          metadata: { service: 'postmill' },
          items: { data: [{ id: 'si_base', quantity: 1 }] },
        },
      ],
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });

    await adapter.upsertAddon('cus_1', addon, 2);

    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      {
        customer: 'cus_1',
        items: [{ price: 'price_addon', quantity: 2 }],
        metadata: { service: 'postmill', addon: 'storage' },
        default_payment_method: 'pm_base_default',
      },
      { idempotencyKey: 'postmill-addon:cus_1:storage:initial' },
    );
  });

  it('rejects when the created add-on subscription is not active', async () => {
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'sub_base',
          status: 'active',
          default_payment_method: 'pm_base_default',
          metadata: { service: 'postmill' },
          items: { data: [{ id: 'si_base', quantity: 1 }] },
        },
      ],
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.subscriptions.create.mockResolvedValue({ id: 'sub_addon_incomplete', status: 'incomplete' });

    await expect(adapter.upsertAddon('cus_1', addon, 1)).rejects.toThrow(/incomplete.*expected active/);
    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_1',
        default_payment_method: 'pm_base_default',
      }),
      { idempotencyKey: 'postmill-addon:cus_1:storage:initial' },
    );
  });

  it('keeps the add-on create idempotency key stable across retries and rotates it after cancellation', async () => {
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    let terminalSubscriptions: any[] = [];
    mockStripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => {
      if (params.status === 'all') return { data: terminalSubscriptions };
      return { data: [] };
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      await adapter.upsertAddon('cus_1', addon, 1);
      // A retry after the lock's 120s TTL crosses a minute boundary; the key must not.
      now.mockReturnValue(1_700_000_600_000);
      await adapter.upsertAddon('cus_1', addon, 1);
      expect(
        mockStripe.subscriptions.create.mock.calls.map((call: any[]) => call[1].idempotencyKey),
      ).toEqual([
        'postmill-addon:cus_1:storage:initial',
        'postmill-addon:cus_1:storage:initial',
      ]);

      terminalSubscriptions = [
        {
          id: 'sub_old',
          status: 'canceled',
          created: 1_699_999_000,
          metadata: { service: 'postmill', addon: 'storage' },
          items: { data: [] },
        },
      ];
      await adapter.upsertAddon('cus_1', addon, 1);
      expect(mockStripe.subscriptions.create).toHaveBeenLastCalledWith(expect.anything(), {
        idempotencyKey: 'postmill-addon:cus_1:storage:sub_old',
      });
    } finally {
      now.mockRestore();
    }
  });

  it('cancelAddon schedules every matching subscription for cancellation', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'a1', status: 'active', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'a2', status: 'active', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'b', status: 'active', metadata: { service: 'postmill' }, items: { data: [{ quantity: 1 }] } },
      ],
    });
    await adapter.cancelAddon('cus_1', 'storage');
    expect(mockStripe.subscriptions.update).toHaveBeenCalledTimes(2);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a1', { cancel_at_period_end: true, metadata: { service: 'postmill', addon: 'storage' } });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a2', { cancel_at_period_end: true, metadata: { service: 'postmill', addon: 'storage' } });
  });

  it('updates an existing past_due add-on instead of creating a duplicate subscription', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'a1',
          status: 'past_due',
          metadata: { service: 'postmill', addon: 'storage' },
          items: { data: [{ id: 'si_a1', quantity: 2 }] },
        },
      ],
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };

    await adapter.upsertAddon('cus_1', addon, 3);

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a1', {
      cancel_at_period_end: false,
      items: [{ id: 'si_a1', quantity: 3 }],
      metadata: { service: 'postmill', addon: 'storage' },
      proration_behavior: 'always_invoice',
    });
    expect(mockStripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it('applies an add-on quantity decrease without proration so no credit is issued', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'a1',
          status: 'active',
          metadata: { service: 'postmill', addon: 'storage' },
          items: { data: [{ id: 'si_a1', quantity: 5 }] },
        },
      ],
    });
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };

    await adapter.upsertAddon('cus_1', addon, 2);

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a1', {
      cancel_at_period_end: false,
      items: [{ id: 'si_a1', quantity: 2 }],
      metadata: { service: 'postmill', addon: 'storage' },
      proration_behavior: 'none',
    });
    expect(mockStripe.subscriptions.create).not.toHaveBeenCalled();
    expect(mockStripe.invoices.createPreview).not.toHaveBeenCalled();
  });

  it('cancels an existing incomplete add-on and creates a fresh subscription with a non-replaying key', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'a_incomplete',
          status: 'incomplete',
          metadata: { service: 'postmill', addon: 'storage' },
          items: { data: [{ id: 'si_inc', quantity: 1 }] },
        },
      ],
    });
    mockStripe.subscriptions.update.mockImplementation(async (id: string, params: any) => {
      if (
        id === 'a_incomplete' &&
        ('cancel_at_period_end' in params || 'items' in params)
      ) {
        throw new Error(
          'Stripe rejects cancel_at_period_end/item updates on incomplete subscriptions',
        );
      }
      return {};
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };

    await adapter.upsertAddon('cus_1', addon, 3);

    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('a_incomplete', expect.anything());
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('a_incomplete');
    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      {
        customer: 'cus_1',
        items: [{ price: 'price_addon', quantity: 3 }],
        metadata: { service: 'postmill', addon: 'storage' },
      },
      { idempotencyKey: 'postmill-addon:cus_1:storage:a_incomplete' },
    );
    expect(mockStripe.subscriptions.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      mockStripe.subscriptions.create.mock.invocationCallOrder[0],
    );
  });

  it('shares one replacement idempotency key across a lock-expiry retry after cancelling an incomplete add-on', async () => {
    let incompleteStatus = 'incomplete';
    mockStripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => {
      if (params.status !== 'all') return { data: [] };
      return {
        data: [
          {
            id: 'a_incomplete',
            status: incompleteStatus,
            created: 1_700_000_000,
            metadata: { service: 'postmill', addon: 'storage' },
            items: { data: [{ id: 'si_inc', quantity: 1 }] },
          },
        ],
      };
    });
    mockStripe.subscriptions.cancel.mockImplementation(async () => {
      incompleteStatus = 'canceled';
      return {};
    });
    const createdByKey = new Map<string, string>();
    mockStripe.subscriptions.create.mockImplementation(async (_params: any, opts: any) => {
      const key = opts.idempotencyKey;
      if (!createdByKey.has(key)) {
        createdByKey.set(key, `sub_replacement_${createdByKey.size + 1}`);
      }
      return { id: createdByKey.get(key), status: 'active' };
    });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };

    // Attempt 1 cancels the incomplete row; attempt 2 is a lock-expiry retry
    // that now sees the row as canceled instead of incomplete.
    await adapter.upsertAddon('cus_1', addon, 3);
    expect(incompleteStatus).toBe('canceled');
    await adapter.upsertAddon('cus_1', addon, 3);

    const keys = mockStripe.subscriptions.create.mock.calls.map(
      (call: any[]) => call[1].idempotencyKey,
    );
    expect(keys).toEqual([
      'postmill-addon:cus_1:storage:a_incomplete',
      'postmill-addon:cus_1:storage:a_incomplete',
    ]);
    // Stripe dedupes one idempotency key to a single subscription.
    expect(createdByKey.size).toBe(1);
  });

  it('cancelAddon schedules past_due matching subscriptions and cancels incomplete ones', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'a_past', status: 'past_due', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'a_incomplete', status: 'incomplete', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'a_canceled', status: 'canceled', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ quantity: 1 }] } },
        { id: 'b_other', status: 'past_due', metadata: { service: 'postmill', addon: 'channels' }, items: { data: [{ quantity: 1 }] } },
      ],
    });

    await adapter.cancelAddon('cus_1', 'storage');

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('a_past', {
      cancel_at_period_end: true,
      metadata: { service: 'postmill', addon: 'storage' },
    });
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('a_incomplete');
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('a_canceled', expect.anything());
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('b_other', expect.anything());
  });

  it('does not reuse a same-amount add-on price in another currency', async () => {
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    mockStripe.subscriptions.list.mockResolvedValue({ data: [] });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon_eur',
          currency: 'eur',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
      ],
    });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_addon_usd' });

    await adapter.upsertAddon('cus_1', addon, 1);

    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'usd', unit_amount: 1900, recurring: { interval: 'month' } }),
    );
    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ items: [{ price: 'price_addon_usd', quantity: 1 }] }),
      { idempotencyKey: 'postmill-addon:cus_1:storage:initial' },
    );
  });

  it('does not reuse quarterly or metered same-amount add-on prices (KAN-1378)', async () => {
    const addon = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    mockStripe.subscriptions.list.mockResolvedValue({ data: [] });
    mockStripe.products.list.mockResolvedValue({
      data: [
        {
          id: 'prod_addon',
          name: 'Postmill Extra Storage',
          metadata: { service: 'postmill', addon: 'storage' },
        },
      ],
    });
    mockStripe.prices.list.mockResolvedValue({
      data: [
        {
          id: 'price_addon_quarterly',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 3, usage_type: 'licensed' },
        },
        {
          id: 'price_addon_metered',
          currency: 'usd',
          unit_amount: 1900,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' },
        },
      ],
    });
    mockStripe.prices.create.mockResolvedValue({ id: 'price_addon_new' });

    await adapter.upsertAddon('cus_1', addon, 1);

    expect(mockStripe.prices.create).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'usd', unit_amount: 1900, recurring: { interval: 'month' } }),
    );
    expect(mockStripe.subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ items: [{ price: 'price_addon_new', quantity: 1 }] }),
      { idempotencyKey: 'postmill-addon:cus_1:storage:initial' },
    );
  });

  it('upsertAddon refuses while the base subscription is scheduled to cancel', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_base', status: 'active', cancel_at_period_end: true, cancel_at: 1_900_000_000, metadata: { service: 'postmill' }, items: { data: [{ id: 'si_base', price: { recurring: { interval: 'month' } } }] } },
        { id: 'a1', status: 'active', metadata: { service: 'postmill', addon: 'storage' }, items: { data: [{ id: 'si_a1', quantity: 2 }] } },
      ],
    });
    const storage = { type: 'storage', productName: 'Postmill Extra Storage', unitAmountCents: 1900, currency: 'usd' };
    const channels = { type: 'channels', productName: 'Postmill Extra Channels', unitAmountCents: 1900, currency: 'usd' };

    await expect(adapter.upsertAddon('cus_1', storage, 3)).rejects.toThrow('scheduled to cancel');
    await expect(adapter.upsertAddon('cus_1', channels, 1)).rejects.toThrow('scheduled to cancel');
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
    expect(mockStripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it('cancelAddons cancels active add-ons and skips terminal ones', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_active', status: 'active', metadata: { service: 'postmill', addon: 'channels' } },
        { id: 'sub_past_due', status: 'past_due', metadata: { service: 'postmill', addon: 'posts' } },
        { id: 'sub_canceled', status: 'canceled', metadata: { service: 'postmill', addon: 'storage' } },
        { id: 'sub_expired', status: 'incomplete_expired', metadata: { service: 'postmill', addon: 'team_seats' } },
        { id: 'sub_base', status: 'canceled', metadata: { service: 'postmill' } },
      ],
    });

    await adapter.cancelAddons('cus_1');

    expect(mockStripe.subscriptions.list).toHaveBeenCalledWith({
      customer: 'cus_1',
      status: 'all',
      limit: 100,
    });
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_active');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_past_due');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_canceled');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_expired');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_base');
  });

  it('cancelAddons ignores a foreign subscription on a shared customer', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'active', metadata: { service: 'other-app', addon: 'channels' } },
        { id: 'sub_own', status: 'active', metadata: { service: 'postmill', addon: 'channels' } },
      ],
    });

    await adapter.cancelAddons('cus_shared');

    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_own');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalledWith('sub_foreign');
  });

  it('cancelAddons is idempotent when every remaining add-on is terminal', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_canceled', status: 'canceled', metadata: { service: 'postmill', addon: 'storage' } },
        { id: 'sub_expired', status: 'incomplete_expired', metadata: { service: 'postmill', addon: 'posts' } },
      ],
    });

    await expect(adapter.cancelAddons('cus_1')).resolves.toBeUndefined();
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('listCharges resolves invoice PDFs through the invoice payment for the charge payment intent (KAN-927)', async () => {
    mockStripe.charges.list.mockResolvedValue({
      data: [
        { id: 'ch_1', status: 'succeeded', payment_intent: 'pi_1', amount: 2900, currency: 'usd', created: 1_700_000_000, refunded: false, amount_refunded: 0, description: 'x', receipt_url: 'r' },
        { id: 'ch_2', status: 'failed', payment_intent: 'pi_failed' },
      ],
    });
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: { service: 'postmill' } });
    mockStripe.invoicePayments.list.mockResolvedValue({
      data: [
        {
          id: 'inpay_1',
          object: 'invoice_payment',
          payment: { type: 'payment_intent', payment_intent: 'pi_1' },
          status: 'paid',
          invoice: { id: 'in_1', object: 'invoice', invoice_pdf: 'https://invoice.stripe.com/in_1.pdf' },
        },
      ],
    });

    expect(await adapter.listCharges('cus_1')).toEqual([
      { id: 'ch_1', amountCents: 2900, currency: 'usd', createdAt: new Date(1_700_000_000 * 1000), refunded: false, amountRefundedCents: 0, description: 'x', receiptUrl: 'r', invoicePdfUrl: 'https://invoice.stripe.com/in_1.pdf' },
    ]);
    expect(mockStripe.invoicePayments.list).toHaveBeenCalledTimes(1);
    expect(mockStripe.invoicePayments.list).toHaveBeenCalledWith({
      payment: { type: 'payment_intent', payment_intent: 'pi_1' },
      limit: 100,
      expand: ['data.invoice'],
    });
    mockStripe.charges.retrieve.mockImplementation(async (id: string) => ({
      id,
      customer: id === 'ch_foreign' ? 'cus_other' : 'cus_1',
      payment_intent: 'pi_1',
    }));
    mockStripe.refunds.create.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('x'));
    expect(await adapter.refund('cus_1', ['ch_1', 'ch_2', 'ch_foreign'])).toEqual({ refunded: ['ch_1'], failed: ['ch_2', 'ch_foreign'] });
    expect(mockStripe.refunds.create).toHaveBeenCalledTimes(2);
    expect(mockStripe.refunds.create).not.toHaveBeenCalledWith({ charge: 'ch_foreign' });
  });

  it('pages past the first 10 subscriptions so a live add-on on page 2 is counted and cancelled (KAN-884)', async () => {
    const terminalPage = Array.from({ length: 10 }, (_, i) => ({
      id: `sub_old_${i}`,
      status: 'canceled',
      metadata: { service: 'postmill', addon: 'storage' },
      items: { data: [{ quantity: 1 }] },
    }));
    const liveAddon = {
      id: 'sub_live_addon',
      status: 'active',
      metadata: { service: 'postmill', addon: 'channels' },
      items: { data: [{ quantity: 3 }] },
    };
    mockStripe.subscriptions.list.mockImplementation(async (params: any) => {
      if (params.status === 'trialing') {
        return { data: [], has_more: false };
      }
      return params.starting_after
        ? { data: [liveAddon], has_more: false }
        : { data: terminalPage, has_more: true };
    });

    // The only live add-on is on page 2; the first page is full of terminal rows.
    expect(await adapter.listAddonQuantities('cus_1')).toEqual({ channels: 3 });
    expect(mockStripe.subscriptions.list).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', limit: 100 }),
    );
    expect(mockStripe.subscriptions.list).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'active',
        limit: 100,
        starting_after: 'sub_old_9',
      }),
    );

    await adapter.cancelAddons('cus_1');
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_live_addon');
  });

  it('finds a base plan and add-on on the second page when scheduling cancellation (KAN-884)', async () => {
    const terminalPage = Array.from({ length: 10 }, (_, i) => ({
      id: `sub_canceled_${i}`,
      status: 'canceled',
      metadata: { service: 'postmill' },
    }));
    const base = {
      id: 'sub_base',
      status: 'active',
      cancel_at_period_end: false,
      latest_invoice: null,
      items: { data: [{ id: 'si' }] },
      metadata: { service: 'postmill' },
    };
    const addon = {
      id: 'sub_addon',
      status: 'active',
      metadata: { service: 'postmill', addon: 'storage' },
    };
    mockStripe.subscriptions.list.mockImplementation(async (params: any) =>
      params.starting_after
        ? { data: [base, addon], has_more: false }
        : { data: terminalPage, has_more: true },
    );
    mockStripe.subscriptions.update.mockResolvedValue({ cancel_at: 1_800_000_000 });

    await adapter.setCancelAtPeriodEnd('cus_1', true);

    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_base', {
      cancel_at_period_end: true,
      metadata: { service: 'postmill' },
    });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_addon', {
      cancel_at_period_end: true,
    });
  });

  it('listCharges keeps charges when they have no payment intent or the invoice lookup fails', async () => {
    mockStripe.charges.list.mockResolvedValue({
      data: [
        { id: 'ch_1', status: 'succeeded', invoice: 'in_1', payment_intent: null, amount: 1000, currency: 'usd', created: 1_700_000_000, refunded: false, amount_refunded: 0, description: null, receipt_url: null },
        { id: 'ch_2', status: 'succeeded', payment_intent: 'pi_err', amount: 2000, currency: 'usd', created: 1_700_000_001, refunded: false, amount_refunded: 0, description: null, receipt_url: null },
      ],
    });
    mockStripe.invoices.retrieve.mockResolvedValue({
      id: 'in_1',
      parent: { subscription_details: { metadata: { service: 'postmill' } } },
    });
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: { service: 'postmill' } });
    mockStripe.invoicePayments.list.mockRejectedValueOnce(new Error('stripe down'));

    const charges = await adapter.listCharges('cus_1');

    expect(charges.map((charge) => charge.invoicePdfUrl)).toEqual([null, null]);
    expect(mockStripe.invoicePayments.list).toHaveBeenCalledTimes(1);
  });

  it('pages past the first 100 charges so older invoices are still listed (KAN-917)', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: `ch_${i}`,
      status: 'succeeded',
      amount: 1000,
      currency: 'usd',
      created: 1_700_000_000 - i,
      refunded: false,
      amount_refunded: 0,
      description: null,
      receipt_url: null,
      payment_intent: 'pi_own',
    }));
    mockStripe.charges.list.mockImplementation(async (params: any) =>
      params.starting_after
        ? {
            data: [
              {
                id: 'ch_old',
                status: 'succeeded',
                amount: 2900,
                currency: 'usd',
                created: 1_600_000_000,
                refunded: false,
                amount_refunded: 0,
                description: 'old charge',
                receipt_url: null,
                payment_intent: 'pi_old',
              },
            ],
            has_more: false,
          }
        : { data: firstPage, has_more: true },
    );
    mockStripe.invoicePayments.list.mockResolvedValue({
      data: [{ invoice: { id: 'in_old', object: 'invoice', invoice_pdf: 'pdf-old' } }],
    });
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: { service: 'postmill' } });

    const charges = await adapter.listCharges('cus_1');

    expect(charges).toHaveLength(101);
    expect(charges).toContainEqual(
      expect.objectContaining({ id: 'ch_old', invoicePdfUrl: 'pdf-old' }),
    );
    expect(mockStripe.charges.list).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_1', limit: 100 }),
    );
    expect(mockStripe.charges.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ starting_after: 'ch_99' }),
    );
  });

  it('listCharges includes only Postmill charges on a customer shared with another app', async () => {
    mockStripe.charges.list.mockResolvedValue({
      data: [
        stripeCharge({ id: 'ch_foreign_invoice', invoice: 'in_foreign' }),
        stripeCharge({ id: 'ch_own_invoice', invoice: 'in_own' }),
        stripeCharge({ id: 'ch_own_intent', payment_intent: 'pi_own' }),
        stripeCharge({ id: 'ch_foreign_intent', payment_intent: 'pi_foreign' }),
      ],
    });
    mockStripe.invoices.retrieve.mockImplementation(async (id: string) => ({
      id,
      invoice_pdf: `pdf-${id}`,
      parent: {
        subscription_details: {
          metadata: { service: id === 'in_own' ? 'postmill' : 'other-app' },
        },
      },
    }));
    mockStripe.paymentIntents.retrieve.mockImplementation(async (id: string) => ({
      id,
      metadata: { service: id === 'pi_own' ? 'postmill' : 'other-app' },
    }));

    const charges = await adapter.listCharges('cus_shared');

    expect(charges.map((charge) => charge.id)).toEqual(['ch_own_invoice', 'ch_own_intent']);
  });

  it('listCharges resolves charge ownership through invoice payments when Charge.invoice is absent', async () => {
    mockStripe.charges.list.mockResolvedValue({
      data: [
        stripeCharge({ id: 'ch_own', payment_intent: 'pi_own' }),
        stripeCharge({ id: 'ch_foreign', payment_intent: 'pi_foreign' }),
      ],
    });
    mockStripe.paymentIntents.retrieve.mockResolvedValue({ metadata: {} });
    mockStripe.invoicePayments.list.mockImplementation(async ({ payment }: any) => ({
      data: [
        {
          invoice: {
            id: payment.payment_intent === 'pi_own' ? 'in_own' : 'in_foreign',
            parent: {
              subscription_details: {
                metadata: { service: payment.payment_intent === 'pi_own' ? 'postmill' : 'other-app' },
              },
            },
          },
        },
      ],
    }));

    expect((await adapter.listCharges('cus_shared')).map((charge) => charge.id)).toEqual(['ch_own']);
  });

  it('listCharges shares payment-intent and invoice-payment lookups across a multi-charge history (KAN-2508)', async () => {
    const charges = Array.from({ length: 100 }, (_, i) =>
      stripeCharge({ id: `ch_${i}`, payment_intent: `pi_${i % 10}` }),
    );
    mockStripe.charges.list.mockResolvedValue({ data: charges });
    mockStripe.paymentIntents.retrieve.mockImplementation(async (id: string) => ({
      id,
      metadata: {},
    }));
    mockStripe.invoicePayments.list.mockImplementation(async ({ payment }: any) => {
      const index = Number(payment.payment_intent.split('_')[1]);
      return {
        data: [
          {
            invoice: {
              id: `in_${index}`,
              object: 'invoice',
              invoice_pdf: `pdf-${index}`,
              parent: {
                subscription_details: {
                  metadata: { service: index % 2 === 0 ? 'postmill' : 'other-app' },
                },
              },
            },
          },
        ],
      };
    });

    const result = await adapter.listCharges('cus_shared');

    expect(result).toHaveLength(50);
    expect(result.map((charge) => charge.id)).toEqual(
      charges.filter((_, i) => i % 2 === 0).map((charge) => charge.id),
    );
    expect(result.every((charge, i) => charge.invoicePdfUrl === `pdf-${(i * 2) % 10}`)).toBe(true);
    expect(mockStripe.paymentIntents.retrieve).toHaveBeenCalledTimes(10);
    expect(mockStripe.invoicePayments.list).toHaveBeenCalledTimes(10);
    expect(mockStripe.invoices.retrieve).not.toHaveBeenCalled();
  });

  it('listCharges caches invoice and subscription ownership across charges (KAN-2508)', async () => {
    mockStripe.charges.list.mockResolvedValue({
      data: [
        stripeCharge({ id: 'ch_1', invoice: 'in_1' }),
        stripeCharge({ id: 'ch_2', invoice: 'in_2' }),
        stripeCharge({ id: 'ch_3', invoice: 'in_1' }),
      ],
    });
    mockStripe.invoices.retrieve.mockImplementation(async (id: string) => ({
      id,
      subscription: 'sub_shared',
      parent: { subscription_details: {} },
    }));
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_shared',
      metadata: { service: 'postmill' },
    });

    const result = await adapter.listCharges('cus_1');

    expect(result.map((charge) => charge.id)).toEqual(['ch_1', 'ch_2', 'ch_3']);
    expect(mockStripe.invoices.retrieve).toHaveBeenCalledTimes(2);
    expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
  });

  it('listCharges bounds concurrent vendor lookups for large histories (KAN-2508)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockStripe.charges.list.mockResolvedValue({
      data: Array.from({ length: 12 }, (_, i) =>
        stripeCharge({ id: `ch_${i}`, payment_intent: `pi_${i}` }),
      ),
    });
    mockStripe.paymentIntents.retrieve.mockImplementation(async (id: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { id, metadata: { service: 'postmill' } };
    });
    mockStripe.invoicePayments.list.mockResolvedValue({ data: [] });

    const result = await adapter.listCharges('cus_1');

    expect(result).toHaveLength(12);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(mockStripe.paymentIntents.retrieve).toHaveBeenCalledTimes(12);
  });

  it('refuses to refund a foreign-tagged charge on a shared customer', async () => {
    mockStripe.charges.retrieve.mockResolvedValue(
      stripeCharge({ id: 'ch_foreign', customer: 'cus_shared', invoice: 'in_foreign' }),
    );
    mockStripe.invoices.retrieve.mockResolvedValue({
      id: 'in_foreign',
      parent: { subscription_details: { metadata: { service: 'other-app' } } },
    });

    expect(await adapter.refund('cus_shared', ['ch_foreign'])).toEqual({
      refunded: [],
      failed: ['ch_foreign'],
    });
    expect(mockStripe.refunds.create).not.toHaveBeenCalled();
  });

  it('refunds a charge whose subscription is Postmill-owned', async () => {
    mockStripe.charges.retrieve.mockResolvedValue(
      stripeCharge({ id: 'ch_owned', customer: 'cus_shared', invoice: 'in_owned' }),
    );
    mockStripe.invoices.retrieve.mockResolvedValue({
      id: 'in_owned',
      parent: { subscription_details: { metadata: { service: 'postmill' } } },
    });
    mockStripe.refunds.create.mockResolvedValue({ id: 're_1' });

    expect(await adapter.refund('cus_shared', ['ch_owned'])).toEqual({
      refunded: ['ch_owned'],
      failed: [],
    });
    expect(mockStripe.refunds.create).toHaveBeenCalledWith({ charge: 'ch_owned' });
  });

  it('checkDiscount ignores foreign charges and counts Postmill ones on a shared customer', async () => {
    process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
    mockStripe.paymentIntents.retrieve.mockImplementation(async (id: string) => ({
      id,
      metadata: { service: id === 'pi_own' ? 'postmill' : 'other-app' },
    }));
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: 'sub_1',
          status: 'active',
          discounts: [],
          items: { data: [{ price: { recurring: { interval: 'month' } } }] },
          metadata: { service: 'postmill' },
        },
      ],
    });
    mockStripe.charges.list.mockResolvedValue({
      data: [
        stripeCharge({ id: 'ch_foreign', payment_intent: 'pi_foreign' }),
        stripeCharge({ id: 'ch_own_small', amount: 500, payment_intent: 'pi_own' }),
      ],
    });
    expect(await adapter.checkDiscount('cus_shared')).toBe(false);

    mockStripe.charges.list.mockResolvedValue({
      data: [
        stripeCharge({ id: 'ch_foreign', payment_intent: 'pi_foreign' }),
        stripeCharge({ id: 'ch_own', payment_intent: 'pi_own' }),
      ],
    });
    expect(await adapter.checkDiscount('cus_shared')).toBe(true);
  });

  it.each(['failed', 'pending'] as const)(
    'checkDiscount and applyDiscount refuse the coupon when the only owned charge is %s',
    async (status) => {
      process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: 'pi_own',
        metadata: { service: 'postmill' },
      });
      mockStripe.subscriptions.list.mockResolvedValue({
        data: [
          {
            id: 'sub_1',
            status: 'active',
            discounts: [],
            items: { data: [{ price: { recurring: { interval: 'month' } } }] },
            metadata: { service: 'postmill' },
          },
        ],
      });
      mockStripe.charges.list.mockResolvedValue({
        data: [
          stripeCharge({
            id: `ch_${status}`,
            status,
            amount: 2900,
            payment_intent: 'pi_own',
          }),
        ],
      });

      expect(await adapter.checkDiscount('cus_1')).toBe(false);
      expect(await adapter.applyDiscount('cus_1')).toBe(false);
      expect(mockStripe.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
    },
  );
});

describe('charge ownership lookup failures', () => {
  const timeoutError = () =>
    Object.assign(new Error('Request timed out'), {
      type: 'StripeConnectionError',
      statusCode: 504,
    });
  const notFoundError = () =>
    Object.assign(new Error('No such resource'), {
      statusCode: 404,
      code: 'resource_missing',
    });

  const lookupCases: Array<{
    name: string;
    arrange: (error: Error) => void;
  }> = [
    {
      name: 'invoice retrieval',
      arrange: (error) => {
        mockStripe.charges.list.mockResolvedValue({
          data: [stripeCharge({ id: 'ch_lookup', invoice: 'in_1', payment_intent: null })],
        });
        mockStripe.charges.retrieve.mockResolvedValue(
          stripeCharge({
            id: 'ch_lookup',
            customer: 'cus_1',
            invoice: 'in_1',
            payment_intent: null,
          }),
        );
        mockStripe.invoices.retrieve.mockRejectedValue(error);
      },
    },
    {
      name: 'payment intent retrieval',
      arrange: (error) => {
        mockStripe.charges.list.mockResolvedValue({
          data: [stripeCharge({ id: 'ch_lookup', payment_intent: 'pi_lookup' })],
        });
        mockStripe.charges.retrieve.mockResolvedValue(
          stripeCharge({ id: 'ch_lookup', customer: 'cus_1', payment_intent: 'pi_lookup' }),
        );
        mockStripe.paymentIntents.retrieve.mockRejectedValue(error);
      },
    },
    {
      name: 'invoice payment listing',
      arrange: (error) => {
        mockStripe.charges.list.mockResolvedValue({
          data: [stripeCharge({ id: 'ch_lookup', payment_intent: 'pi_lookup' })],
        });
        mockStripe.charges.retrieve.mockResolvedValue(
          stripeCharge({ id: 'ch_lookup', customer: 'cus_1', payment_intent: 'pi_lookup' }),
        );
        mockStripe.paymentIntents.retrieve.mockResolvedValue({
          id: 'pi_lookup',
          metadata: {},
        });
        mockStripe.invoicePayments.list.mockRejectedValue(error);
      },
    },
    {
      name: 'subscription retrieval',
      arrange: (error) => {
        mockStripe.charges.list.mockResolvedValue({
          data: [stripeCharge({ id: 'ch_lookup', invoice: 'in_1', payment_intent: null })],
        });
        mockStripe.charges.retrieve.mockResolvedValue(
          stripeCharge({
            id: 'ch_lookup',
            customer: 'cus_1',
            invoice: 'in_1',
            payment_intent: null,
          }),
        );
        mockStripe.invoices.retrieve.mockResolvedValue({
          id: 'in_1',
          parent: { subscription_details: { subscription: 'sub_lookup', metadata: {} } },
        });
        mockStripe.subscriptions.retrieve.mockRejectedValue(error);
      },
    },
  ];

  it.each(lookupCases)(
    'listCharges propagates a transient $name failure',
    async ({ arrange }) => {
      arrange(timeoutError());
      await expect(adapter.listCharges('cus_1')).rejects.toThrow('Request timed out');
    },
  );

  it.each(lookupCases)(
    'checkDiscount propagates a transient $name failure',
    async ({ arrange }) => {
      process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
      arrange(timeoutError());
      await expect(adapter.checkDiscount('cus_1')).rejects.toThrow('Request timed out');
    },
  );

  it.each(lookupCases)(
    'listCharges omits a charge when $name proves the resource missing',
    async ({ arrange }) => {
      arrange(notFoundError());
      await expect(adapter.listCharges('cus_1')).resolves.toEqual([]);
    },
  );

  it.each(lookupCases)(
    'checkDiscount does not count a charge when $name proves the resource missing',
    async ({ arrange }) => {
      process.env.STRIPE_DISCOUNT_ID = 'coupon_1';
      arrange(notFoundError());
      await expect(adapter.checkDiscount('cus_1')).resolves.toBe(false);
    },
  );

  it.each(lookupCases)(
    'refund fails closed on a transient $name failure',
    async ({ arrange }) => {
      arrange(timeoutError());
      await expect(adapter.refund('cus_1', ['ch_lookup'])).resolves.toEqual({
        refunded: [],
        failed: ['ch_lookup'],
      });
      expect(mockStripe.refunds.create).not.toHaveBeenCalled();
    },
  );

  it.each(lookupCases)(
    'refund fails closed when $name proves the resource missing',
    async ({ arrange }) => {
      arrange(notFoundError());
      await expect(adapter.refund('cus_1', ['ch_lookup'])).resolves.toEqual({
        refunded: [],
        failed: ['ch_lookup'],
      });
      expect(mockStripe.refunds.create).not.toHaveBeenCalled();
    },
  );
});

describe('orchestrator hooks', () => {
  it('finishTrial ends a trialing subscription and no-ops when there is none', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [{ id: 'sub_trial', status: 'trialing', metadata: { service: 'postmill' } }],
    });
    await adapter.finishTrial('cus_1');
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_trial', {
      trial_end: 'now',
    });

    mockStripe.subscriptions.update.mockClear();
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_active', status: 'active', metadata: { service: 'postmill' } },
        { id: 'sub_canceled', status: 'canceled', metadata: { service: 'postmill' } },
      ],
    });
    await expect(adapter.finishTrial('cus_1')).resolves.toBeUndefined();
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
  });

  it('verifyPaymentMethod authorises $1 and voids it; detaches + cancels on failure', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_old', created: 1 }, { id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_1', status: 'requires_capture' });
    expect(await adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toBe(true);
    expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 100, payment_method: 'pm_new', capture_method: 'manual' }));
    expect(mockStripe.paymentIntents.cancel).toHaveBeenCalledWith('pi_1');

    mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_2', status: 'requires_payment_method' });
    expect(await adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toBe(false);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('finishTrial updates the Postmill trialing subscription, not a foreign one', async () => {
    mockStripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: 'sub_foreign', status: 'trialing', metadata: { service: 'other-app' } },
        { id: 'sub_1', status: 'trialing', metadata: { service: 'postmill' } },
      ],
    });
    await adapter.finishTrial('cus_shared');
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { trial_end: 'now' });
    expect(mockStripe.subscriptions.update).not.toHaveBeenCalledWith('sub_foreign', expect.anything());
  });

  it('verifyPaymentMethod treats an issuer decline as definitive and cancels the trial', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockRejectedValue(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError' }));

    expect(await adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toBe(false);
    expect(mockStripe.paymentMethods.detach).toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('verifyPaymentMethod treats an unsupported payment method as definitive and cancels the trial', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockRejectedValue(
      Object.assign(new Error('This payment method cannot be used with manual capture.'), {
        type: 'StripeInvalidRequestError',
        code: 'payment_method_unexpected_state',
      }),
    );

    expect(await adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toBe(false);
    expect(mockStripe.paymentMethods.detach).toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it.each([
    ['StripeAPIError', undefined],
    ['StripeRateLimitError', undefined],
    ['StripeInvalidRequestError', 'lock_timeout'],
  ])('verifyPaymentMethod rethrows a retryable %s without cancelling the trial', async (type, code) => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockRejectedValue(
      Object.assign(new Error('retryable'), { type, ...(code ? { code } : {}) }),
    );

    await expect(adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).rejects.toThrow('retryable');
    expect(mockStripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('verifyPaymentMethod rethrows when the rejection cleanup cannot cancel the trial', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockRejectedValue(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError' }));
    mockStripe.subscriptions.cancel.mockRejectedValueOnce(Object.assign(new Error('network down'), { type: 'StripeConnectionError' }));

    await expect(adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).rejects.toThrow('network down');
  });

  it('verifyPaymentMethod rethrows transient creation failures without cancelling the trial', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockRejectedValue(Object.assign(new Error('network down'), { type: 'StripeConnectionError' }));

    await expect(adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).rejects.toThrow('network down');
    expect(mockStripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('verifyPaymentMethod rethrows a failed void without detaching the valid card', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [{ id: 'pm_new', created: 2 }] });
    mockStripe.paymentIntents.create.mockResolvedValue({ id: 'pi_1', status: 'requires_capture' });
    mockStripe.paymentIntents.cancel.mockRejectedValue(Object.assign(new Error('network down'), { type: 'StripeConnectionError' }));

    await expect(adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).rejects.toThrow('network down');
    expect(mockStripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('verifyPaymentMethod cancels the trial when the customer has no saved card', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [] });

    expect(await adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toBe(false);
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
  });

  it('verifyPaymentMethod rethrows when cancelling the trial for a missing card fails', async () => {
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [] });
    mockStripe.subscriptions.cancel.mockRejectedValueOnce(Object.assign(new Error('network down'), { type: 'StripeConnectionError' }));

    await expect(adapter.verifyPaymentMethod({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).rejects.toThrow('network down');
    expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('checkoutStatus distinguishes canceled from pending and unknown', async () => {
    expect(await adapter.checkoutStatus({ customerRef: null, identifier: 'u1' })).toBe('unknown');
    mockStripe.subscriptions.list.mockResolvedValue({ data: [] });
    expect(await adapter.checkoutStatus({ customerRef: 'cus_1', identifier: 'u1' })).toBe('unknown');
    mockStripe.subscriptions.list.mockResolvedValue({ data: [{ metadata: { service: 'postmill', uniqueId: 'u1' }, canceled_at: 123 }] });
    expect(await adapter.checkoutStatus({ customerRef: 'cus_1', identifier: 'u1' })).toBe('canceled');
    mockStripe.subscriptions.list.mockResolvedValue({ data: [{ metadata: { service: 'postmill', uniqueId: 'u1' }, canceled_at: null }] });
    expect(await adapter.checkoutStatus({ customerRef: 'cus_1', identifier: 'u1' })).toBe('pending');
  });

  it('fetchSubscriptionState maps the live status', async () => {
    mockStripe.subscriptions.retrieve.mockResolvedValue({ id: 'sub_1', status: 'past_due', cancel_at: null, metadata: { billing: 'PRO', period: 'MONTHLY', uniqueId: 'u' } });
    expect((await adapter.fetchSubscriptionState({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' }))?.status).toBe('past_due');
  });

  it('only marks a trialing subscription as trialing — a trial that ended past_due is not', async () => {
    const live = async (status: string, trialEnd: number | null = null) => {
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_1',
        status,
        trial_end: trialEnd,
        cancel_at: null,
        metadata: { billing: 'PRO', period: 'MONTHLY', uniqueId: 'u' },
      });
      return (await adapter.fetchSubscriptionState({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' }))?.isTrialing;
    };

    expect(await live('trialing', 1_800_000_000)).toBe(true);
    expect(await live('active', 1_700_000_000)).toBe(false);
    // The trial window is over and the first charge failed: dunning, not a trial.
    expect(await live('past_due', 1_700_000_000)).toBe(false);
  });
});
