import { describe, it, expect, vi, beforeEach } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  acknowledge: vi.fn().mockResolvedValue({}),
  verifyIdToken: vi.fn(),
}));

vi.mock('googleapis', () => ({
  google: {
    auth: { GoogleAuth: class {} },
    androidpublisher: () => ({
      purchases: {
        subscriptionsv2: { get: api.get },
        subscriptions: { acknowledge: api.acknowledge },
      },
    }),
  },
}));
vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    verifyIdToken(opts: any) {
      return api.verifyIdToken(opts);
    }
  },
}));

import { GooglePaymentsAdapter } from '../payments.adapter';
import { PaymentsWebhookVerificationError } from '@postmill-ai/provider-kernel';

const ORG = 'org-uuid-1';
const purchase = (overrides: Record<string, any> = {}) => ({
  subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
  acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
  latestOrderId: 'GPA.1',
  externalAccountIdentifiers: { obfuscatedExternalAccountId: ORG },
  lineItems: [{ productId: 'postmill.team.yearly', expiryTime: '2030-01-01T00:00:00Z', autoRenewingPlan: { autoRenewEnabled: true } }],
  ...overrides,
});
const rtdn = (payload: any, messageId = 'm1') => ({
  rawBody: Buffer.from(JSON.stringify({ message: { data: Buffer.from(JSON.stringify(payload)).toString('base64'), messageId } })),
  headers: { authorization: 'Bearer oidc' },
  query: {},
});
const subNotification = (notificationType: number, purchaseToken = 'tok_1') => ({
  packageName: 'ai.postmill.app',
  subscriptionNotification: { notificationType, purchaseToken, subscriptionId: 'postmill.team.yearly' },
});

let adapter: GooglePaymentsAdapter;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GOOGLE_PLAY_PACKAGE_NAME = 'ai.postmill.app';
  process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = Buffer.from('{"client_email":"sa@x"}').toString('base64');
  process.env.GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL = 'push@x.iam.gserviceaccount.com';
  process.env.GOOGLE_PLAY_RTDN_AUDIENCE = 'https://api/payments/webhooks/google';
  delete process.env.PAYMENTS_GOOGLE_PRODUCT_PREFIX;
  adapter = new GooglePaymentsAdapter();
  api.get.mockResolvedValue({ data: purchase() });
  api.verifyIdToken.mockResolvedValue({ getPayload: () => ({ email: 'push@x.iam.gserviceaccount.com', email_verified: true }) });
});

describe('config', () => {
  it('is enabled by the package name and exposes no public key', () => {
    expect(adapter.isConfigured()).toBe(true);
    expect(adapter.publicConfig()).toEqual({ providerId: 'google', checkoutMode: 'native', capabilities: adapter.capabilities });
    delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
    expect(adapter.isConfigured()).toBe(false);
  });
});

describe('verifyPurchase', () => {
  it('reads the purchase from Play ONCE, acknowledges it, and activates keyed on the token', async () => {
    const events = await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1', productId: 'postmill.team.yearly' } });
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith({ packageName: 'ai.postmill.app', token: 'tok_1' });
    expect(api.acknowledge).toHaveBeenCalledWith({ packageName: 'ai.postmill.app', subscriptionId: 'postmill.team.yearly', token: 'tok_1' });
    expect(events).toEqual([
      {
        type: 'subscription.activated',
        customerRef: 'tok_1',
        orgIdHint: ORG,
        state: {
          tier: 'TEAM',
          period: 'YEARLY',
          status: 'active',
          identifier: 'GPA.1',
          providerSubscriptionRef: 'tok_1',
          isTrialing: false,
          cancelAt: null,
          pendingTier: null,
          expiresAt: new Date('2030-01-01T00:00:00Z'),
          trialEndsAt: null,
          currentPeriodEnd: new Date('2030-01-01T00:00:00Z'),
        },
      },
    ]);
  });

  it('maps a scheduled Play price change to the upcoming normalized charge', async () => {
    api.get.mockResolvedValue({
      data: purchase({
        lineItems: [
          {
            productId: 'postmill.team.yearly',
            expiryTime: '2030-01-15T00:00:00Z',
            autoRenewingPlan: {
              autoRenewEnabled: true,
              priceChangeDetails: {
                priceChangeState: 'CONFIRMED',
                newPrice: { currencyCode: 'USD', units: '49', nanos: 500000000 },
              },
            },
          },
        ],
      }),
    });
    expect((await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } }))[0]).toMatchObject({
      state: {
        currentPeriodEnd: new Date('2030-01-15T00:00:00Z'),
        upcomingAmountCents: 4950,
        upcomingCurrency: 'usd',
      },
    });
  });

  it('does not re-acknowledge, and rejects a missing or foreign account id (the app must tag the purchase)', async () => {
    api.get.mockResolvedValue({ data: purchase({ acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' }) });
    await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } });
    expect(api.acknowledge).not.toHaveBeenCalled();
    api.get.mockResolvedValue({ data: purchase({ externalAccountIdentifiers: {} }) });
    await expect(adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    api.get.mockResolvedValue({ data: purchase({ externalAccountIdentifiers: { obfuscatedExternalAccountId: 'other' } }) });
    await expect(adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    await expect(adapter.verifyPurchase({ orgId: ORG, payload: {} })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
  });

  it("only Play's verdict on the token is a verification failure; a 5xx is rethrown as retryable", async () => {
    api.get.mockRejectedValue(Object.assign(new Error('invalid token'), { code: 400 }));
    await expect(adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'bad' } })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    api.get.mockRejectedValue(Object.assign(new Error('backend error'), { code: 503 }));
    await expect(adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } })).rejects.toSatisfy(
      (e: Error) => !(e instanceof PaymentsWebhookVerificationError) && /backend error/.test(e.message),
    );
  });

  it('maps states: canceled-but-entitled keeps access until expiry, grace/hold are past_due, expired tears down', async () => {
    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' }) });
    expect((await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } }))[0]).toMatchObject({ state: { status: 'active', cancelAt: new Date('2030-01-01T00:00:00Z') } });
    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }) });
    expect((await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } }))[0]).toMatchObject({ state: { status: 'past_due' } });
    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' }) });
    expect(await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } })).toEqual([
      { type: 'subscription.canceled', customerRef: 'tok_1', providerSubscriptionRef: 'tok_1' },
    ]);
  });

  it('does not cancel an entitlement on an unspecified or unknown Play subscription state', async () => {
    for (const subscriptionState of ['SUBSCRIPTION_STATE_UNSPECIFIED', 'SUBSCRIPTION_STATE_SOMETHING_NEW']) {
      api.get.mockResolvedValue({ data: purchase({ subscriptionState }) });
      const events = await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } });
      expect(events[0]).toMatchObject({ type: 'subscription.activated', state: { status: 'incomplete' } });
    }
  });

  it('accepts product.basePlan ids and ignores foreign products', async () => {
    api.get.mockResolvedValue({ data: purchase({ lineItems: [{ productId: 'postmill.pro', offerDetails: { basePlanId: 'monthly' }, expiryTime: '2030-01-01T00:00:00Z' }] }) });
    expect((await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } }))[0]).toMatchObject({ state: { tier: 'PRO', period: 'MONTHLY' } });
    api.get.mockResolvedValue({ data: purchase({ lineItems: [{ productId: 'other.thing' }] }) });
    expect(await adapter.verifyPurchase({ orgId: ORG, payload: { purchaseToken: 'tok_1' } })).toEqual([]);
  });
});

describe('receiveWebhook (Pub/Sub push)', () => {
  it('verifies the OIDC token against audience + service account and fails closed without config', async () => {
    await adapter.receiveWebhook(rtdn(subNotification(4)));
    expect(api.verifyIdToken).toHaveBeenCalledWith({ idToken: 'oidc', audience: 'https://api/payments/webhooks/google' });
    api.verifyIdToken.mockResolvedValue({ getPayload: () => ({ email: 'someone@else', email_verified: true }) });
    await expect(adapter.receiveWebhook(rtdn(subNotification(4)))).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    api.verifyIdToken.mockRejectedValue(new Error('expired'));
    await expect(adapter.receiveWebhook(rtdn(subNotification(4)))).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    await expect(adapter.receiveWebhook({ ...rtdn(subNotification(4)), headers: {} })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
    delete process.env.GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL;
    await expect(adapter.receiveWebhook(rtdn(subNotification(4)))).rejects.toThrow(/refusing unauthenticated/);
  });

  it('PURCHASED activates, RENEWED pays + updates, CANCELED updates with cancelAt, ON_HOLD is past_due, EXPIRED cancels', async () => {
    expect(await adapter.receiveWebhook(rtdn(subNotification(4), 'm4'))).toMatchObject({ eventId: 'm4', eventType: 'rtdn.subscription.4', events: [{ type: 'subscription.activated', customerRef: 'tok_1', orgIdHint: ORG }] });

    const renewed = await adapter.receiveWebhook(rtdn(subNotification(2), 'm2'));
    expect(renewed.events).toEqual([
      { type: 'payment.succeeded', customerRef: 'tok_1', currency: 'usd', isAddon: false, providerSubscriptionRef: 'tok_1', subscriptionStatus: 'active' },
      expect.objectContaining({ type: 'subscription.updated' }),
    ]);

    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED', lineItems: [{ productId: 'postmill.team.yearly', expiryTime: '2030-01-01T00:00:00Z', autoRenewingPlan: { autoRenewEnabled: false } }] }) });
    expect((await adapter.receiveWebhook(rtdn(subNotification(3), 'm3'))).events[0]).toMatchObject({ type: 'subscription.updated', state: { status: 'active', cancelAt: new Date('2030-01-01T00:00:00Z') } });

    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }) });
    // Past-due and cancel events resolve by ref only — never a hint that could re-bind the org.
    expect((await adapter.receiveWebhook(rtdn(subNotification(5), 'm5'))).events).toEqual([{ type: 'subscription.past_due', customerRef: 'tok_1', providerSubscriptionRef: 'tok_1' }]);

    api.get.mockRejectedValue(new Error('gone'));
    expect((await adapter.receiveWebhook(rtdn(subNotification(13), 'm13'))).events).toEqual([
      { type: 'subscription.canceled', customerRef: 'tok_1', providerSubscriptionRef: 'tok_1' },
    ]);
  });

  it('an unknown state on an RTDN update is reported as incomplete, never as subscription.canceled', async () => {
    for (const subscriptionState of ['SUBSCRIPTION_STATE_UNSPECIFIED', 'SUBSCRIPTION_STATE_SOMETHING_NEW']) {
      api.get.mockResolvedValue({ data: purchase({ subscriptionState }) });
      // RTDN CANCELED (3) re-reads the token and translates it as an update.
      const receipt = await adapter.receiveWebhook(rtdn(subNotification(3), 'm-unknown'));
      expect(receipt.events).toHaveLength(1);
      expect(receipt.events[0]).toMatchObject({ type: 'subscription.updated', state: { status: 'incomplete' } });
      expect(receipt.events.map((e) => e.type)).not.toContain('subscription.canceled');
    }
  });

  it('acknowledges + ledgers a non-activation RTDN whose token Play rejects, but still surfaces a Play outage as retryable', async () => {
    api.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 410 }));
    expect(await adapter.receiveWebhook(rtdn(subNotification(3), 'mr'))).toEqual({ eventId: 'mr', eventType: 'rtdn.subscription.3.token-rejected', events: [] });
    api.get.mockRejectedValue(Object.assign(new Error('backend error'), { code: 503 }));
    await expect(adapter.receiveWebhook(rtdn(subNotification(4), 'mo'))).rejects.toThrow(/backend error/);
  });

  it('a PURCHASED RTDN on a token Play does not know yet is retried once, then acked WITHOUT a ledger row', async () => {
    adapter._activationRetryDelayMs = 0;
    // Propagation lag: first read 404s, the retry succeeds — and that receipt is ledgerable.
    api.get
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 404 }))
      .mockResolvedValue({ data: purchase() });
    const r = await adapter.receiveWebhook(rtdn(subNotification(4), 'fresh'));
    expect(r.events[0]).toMatchObject({ type: 'subscription.activated', customerRef: 'tok_1' });
    expect(r.skipRecord).toBeUndefined();
    expect(api.get).toHaveBeenCalledTimes(2);
    // RESTARTED/RECOVERED never concern fresh tokens: a rejection is ledgered at once, no retry.
    api.get.mockClear();
    api.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 410 }));
    expect(await adapter.receiveWebhook(rtdn(subNotification(1), 'rec'))).toEqual({ eventId: 'rec', eventType: 'rtdn.subscription.1.token-rejected', events: [] });
    expect(api.get).toHaveBeenCalledTimes(1);
    // Still rejected after the retry: acknowledged, not ledgered, so a redelivery looks again.
    api.get.mockRejectedValue(Object.assign(new Error('not found'), { code: 404 }));
    expect(await adapter.receiveWebhook(rtdn(subNotification(4), 'dead'))).toEqual({ eventId: 'dead', eventType: 'rtdn.subscription.4.token-rejected', events: [], skipRecord: true });
  });

  it('falls back to a deterministic event id when the push carries no message id', async () => {
    const body = { message: { data: Buffer.from(JSON.stringify(subNotification(4))).toString('base64') } };
    const input = { rawBody: Buffer.from(JSON.stringify(body)), headers: { authorization: 'Bearer oidc' }, query: {} };
    const a = await adapter.receiveWebhook(input);
    const b = await adapter.receiveWebhook(input);
    expect(a.eventId).toMatch(/^google:[0-9a-f]{64}$/);
    expect(a.eventId).toBe(b.eventId);
  });

  it('carries the rotated token as customerRef, the org hint and the superseded token (linkedPurchaseToken)', async () => {
    api.get.mockResolvedValue({ data: purchase({ linkedPurchaseToken: 'tok_old' }) });
    const r = await adapter.receiveWebhook(rtdn(subNotification(4, 'tok_new')));
    expect(r.events[0]).toMatchObject({ customerRef: 'tok_new', orgIdHint: ORG, previousCustomerRef: 'tok_old', state: { providerSubscriptionRef: 'tok_new' } });
  });

  it('EXPIRED for a rotated-out token carries no hint, so it cannot re-bind the org to the dead token', async () => {
    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' }) });
    const r = await adapter.receiveWebhook(rtdn(subNotification(13, 'tok_old'), 'm13b'));
    expect(r.events).toEqual([
      { type: 'subscription.canceled', customerRef: 'tok_old', providerSubscriptionRef: 'tok_old' },
    ]);
    expect(api.get).not.toHaveBeenCalled();
  });

  it('RECOVERED / RESTARTED emit subscription.updated (active) so the dunning grace marker clears', async () => {
    for (const type of [1, 7]) {
      const r = await adapter.receiveWebhook(rtdn(subNotification(type), `mr${type}`));
      expect(r.events).toEqual([{ type: 'subscription.updated', customerRef: 'tok_1', state: expect.objectContaining({ status: 'active' }) }]);
    }
  });

  it('records test notifications, skips foreign packages, cancels voided purchases, ignores unknown types', async () => {
    expect(await adapter.receiveWebhook(rtdn({ packageName: 'ai.postmill.app', testNotification: { version: '1.0' } }, 't'))).toEqual({ eventId: 't', eventType: 'rtdn.test', events: [] });
    expect(await adapter.receiveWebhook(rtdn({ packageName: 'other.app', subscriptionNotification: { notificationType: 4, purchaseToken: 'x' } }, 'f'))).toEqual({ eventId: 'f', eventType: 'rtdn.foreign-package', events: [], skipRecord: true });
    expect((await adapter.receiveWebhook(rtdn({ packageName: 'ai.postmill.app', voidedPurchaseNotification: { purchaseToken: 'tok_v' } }, 'v'))).events).toEqual([
      { type: 'subscription.canceled', customerRef: 'tok_v', providerSubscriptionRef: 'tok_v' },
    ]);
    expect((await adapter.receiveWebhook(rtdn(subNotification(99), 'u'))).events).toEqual([]);
    await expect(adapter.receiveWebhook({ rawBody: Buffer.from('{}'), headers: { authorization: 'Bearer oidc' }, query: {} })).rejects.toBeInstanceOf(PaymentsWebhookVerificationError);
  });
});

describe('hooks', () => {
  it('fetchSubscriptionState reads live state; manageUrl points at the Play subscriptions page', async () => {
    api.get.mockResolvedValue({ data: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' }) });
    expect((await adapter.fetchSubscriptionState({ customerRef: 'tok_1' }))?.status).toBe('past_due');
    api.get.mockRejectedValue(Object.assign(new Error('not found'), { code: 404 }));
    expect(await adapter.fetchSubscriptionState({ customerRef: 'tok_1' })).toBeNull();
    expect(await adapter.manageUrl()).toBe('https://play.google.com/store/account/subscriptions?package=ai.postmill.app');
  });

  it('fetchSubscriptionState surfaces a Play outage instead of reporting no state', async () => {
    api.get.mockRejectedValue(Object.assign(new Error('backend error'), { code: 503 }));
    await expect(adapter.fetchSubscriptionState({ customerRef: 'tok_1' })).rejects.toThrow('backend error');
  });

  it('reports trialing and trialEndsAt when the line item is in the freeTrial offer phase', async () => {
    const expiry = '2030-01-15T00:00:00Z';
    api.get.mockResolvedValue({
      data: purchase({
        lineItems: [
          {
            productId: 'postmill.pro',
            offerDetails: { basePlanId: 'monthly' },
            offerPhase: { freeTrial: {} },
            expiryTime: expiry,
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });
    const state = await adapter.fetchSubscriptionState({ customerRef: 'tok_1' });
    expect(state?.isTrialing).toBe(true);
    expect(state?.trialEndsAt).toEqual(new Date(expiry));
  });

  it('does not report trialing or trialEndsAt when the line item has moved to the basePrice phase', async () => {
    api.get.mockResolvedValue({
      data: purchase({
        lineItems: [
          {
            productId: 'postmill.pro',
            offerDetails: { basePlanId: 'monthly' },
            offerPhase: { basePrice: {} },
            expiryTime: '2030-01-01T00:00:00Z',
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });
    const state = await adapter.fetchSubscriptionState({ customerRef: 'tok_1' });
    expect(state?.isTrialing).toBe(false);
    expect(state?.trialEndsAt).toBeNull();
  });

  it('does not report trialing when the deployment has no trial offer phase', async () => {
    api.get.mockResolvedValue({
      data: purchase({
        lineItems: [
          {
            productId: 'postmill.pro',
            offerDetails: { basePlanId: 'monthly' },
            expiryTime: '2030-01-01T00:00:00Z',
            autoRenewingPlan: { autoRenewEnabled: true },
          },
        ],
      }),
    });
    const state = await adapter.fetchSubscriptionState({ customerRef: 'tok_1' });
    expect(state?.isTrialing).toBe(false);
    expect(state?.trialEndsAt).toBeNull();
  });
});
