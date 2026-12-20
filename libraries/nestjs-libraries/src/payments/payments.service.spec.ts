import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, Logger } from '@nestjs/common';
import { PaymentsService, MANUAL_PROVIDER } from './payments.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { CodesService } from '@postmill-ai/nestjs-libraries/services/codes.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { pricing, ADDONS, addonPackSize } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { PaymentsUnsupportedOperationError, PaymentsWebhookVerificationError } from '@postmill-ai/provider-kernel';
import { acquireLockWithOwner, releaseLock, renewLock } from '@postmill-ai/nestjs-libraries/redis/redis-lock';

const lockState = vi.hoisted(() => ({ held: new Map<string, string>() }));
vi.mock('@postmill-ai/nestjs-libraries/redis/redis-lock', () => ({
  acquireLockWithOwner: vi.fn(async (key: string) => {
    if (lockState.held.has(key)) return null;
    lockState.held.set(key, key);
    return key;
  }),
  renewLock: vi.fn(async () => true),
  releaseLock: vi.fn(async (key: string, owner: string) => {
    if (lockState.held.get(key) === owner) lockState.held.delete(key);
  }),
}));

// ---------------------------------------------------------------------------
// PaymentsService — the DB-transition half of the former StripeService and the
// webhook pipeline of the former StripeController, now driven by normalized
// events from any provider adapter. Adapters are faked; nothing touches a vendor.
// ---------------------------------------------------------------------------

const ORG = { id: 'org-1', name: 'Org', paymentId: 'cus_1', paymentProvider: 'stripe', allowTrial: false };

function fakeCapability(overrides: Record<string, any> = {}) {
  return {
    name: 'stripe',
    capabilities: {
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
    },
    requiredEnvKeys: ['STRIPE_PUBLISHABLE_KEY'],
    isConfigured: () => true,
    publicConfig: () => ({}),
    receiveWebhook: vi.fn(),
    ensureCustomer: vi.fn().mockResolvedValue('cus_new'),
    createCheckout: vi.fn(),
    changePlan: vi.fn(),
    previewProration: vi.fn().mockResolvedValue({ amountCents: 0 }),
    commitPendingTier: vi.fn().mockResolvedValue(undefined),
    setCancelAtPeriodEnd: vi.fn(),
    cancelNow: vi.fn().mockResolvedValue(undefined),
    cancelSubscription: vi.fn().mockResolvedValue({ canceled: true }),
    cancelAddons: vi.fn().mockResolvedValue(undefined),
    refund: vi.fn().mockResolvedValue({ refunded: [], failed: [] }),
    finishTrial: vi.fn().mockResolvedValue(undefined),
    manageUrl: vi.fn().mockResolvedValue('https://portal'),
    listAddonQuantities: vi.fn().mockResolvedValue({}),
    listPastDueAddonTypes: vi.fn().mockResolvedValue([]),
    upsertAddon: vi.fn().mockResolvedValue(undefined),
    cancelAddon: vi.fn().mockResolvedValue(undefined),
    verifyPaymentMethod: vi.fn().mockResolvedValue(true),
    fetchSubscriptionState: vi.fn(),
    checkoutStatus: vi.fn().mockResolvedValue('pending'),
    ...overrides,
  };
}

function build(capability = fakeCapability(), orgOverrides: Record<string, any> = {}) {
  const org = { ...ORG, ...orgOverrides };
  const subscriptionService = {
    getSubscription: vi.fn().mockResolvedValue(null),
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
    createOrUpdateSubscription: vi.fn().mockResolvedValue({ ok: true }),
    deleteSubscription: vi.fn().mockResolvedValue(undefined),
    updateCustomerId: vi.fn().mockResolvedValue(undefined),
    checkSubscription: vi.fn().mockResolvedValue(false),
    addSubscription: vi.fn().mockResolvedValue(undefined),
    setPendingTier: vi.fn().mockResolvedValue(undefined),
    clearPendingTier: vi.fn().mockResolvedValue(undefined),
    setPendingApproval: vi.fn().mockResolvedValue(undefined),
    clearPendingApproval: vi.fn().mockResolvedValue(undefined),
    endTrial: vi.fn().mockResolvedValue(undefined),
    modifySubscriptionByOrg: vi.fn().mockResolvedValue(undefined),
    updateAddonQuantities: vi.fn().mockResolvedValue(undefined),
    pruneToPlanLimits: vi.fn().mockResolvedValue(true),
    setCancelAt: vi.fn().mockResolvedValue(undefined),
    findExpiredCancellations: vi.fn().mockResolvedValue([]),
    markExpiryChecked: vi.fn().mockResolvedValue(undefined),
    findStaleStripeCancellations: vi.fn().mockResolvedValue({ count: 0, sample: [] }),
    findReminderCandidates: vi.fn().mockResolvedValue([]),
    findSubscriptionsMissingSchedule: vi.fn().mockResolvedValue([]),
    updateSchedule: vi.fn().mockResolvedValue(undefined),
    markScheduleChecked: vi.fn().mockResolvedValue(undefined),
    markStaleStripeChecked: vi.fn().mockResolvedValue(undefined),
    getCode: vi.fn().mockResolvedValue(null),
  };
  const organizationService = {
    getOrgByCustomerId: vi.fn().mockImplementation(async (ref: string, provider?: string) =>
      ref === org.paymentId && (!provider || provider === org.paymentProvider) ? org : null,
    ),
    getOrgById: vi.fn().mockImplementation(async (id: string) => (id === org.id ? org : null)),
    getTeam: vi.fn().mockResolvedValue({
      users: [
        {
          disabled: false,
          roleRef: { key: 'owner', isSystem: true },
          user: { id: 'owner-1', email: 'owner@x.y', activated: true },
        },
      ],
    }),
  };
  const userService = { getUserById: vi.fn().mockResolvedValue({ id: 'user-1', email: 'u@x.y', ip: '1.1.1.1', agent: 'ua' }) };
  const trackService = { track: vi.fn() };
  const ledger = new Map<string, Date | null>();
  const appliedLedger = new Set<string>();
  const effects = new Map<string, { result: string | null; completedAt: Date | null }>();
  const refundDecisions = new Map<string, any>();
  const refundDecisionKey = (provider: string, chargeId: string) => `${provider}:${chargeId}`;
  const effectKey = (id: string, key: string) => `${id}\u0000${key}`;
  const paymentEventRepository = {
    ledger,
    appliedLedger,
    effects,
    refundDecisions,
    getRefundDecision: vi.fn().mockImplementation(async (provider: string, chargeId: string) => {
      return refundDecisions.get(refundDecisionKey(provider, chargeId)) ?? null;
    }),
    beginRefundDecision: vi.fn().mockImplementation(async (data: any) => {
      const key = refundDecisionKey(data.provider, data.chargeId);
      if (refundDecisions.has(key)) {
        return false;
      }
      const now = new Date();
      refundDecisions.set(key, {
        id: `prd_${key}`,
        createdAt: now,
        updatedAt: now,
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
        subscriptionIdentifier: data.subscriptionIdentifier ?? null,
      });
      return true;
    }),
    recordRefundDecision: vi.fn().mockImplementation(async (data: any) => {
      const key = refundDecisionKey(data.provider, data.chargeId);
      const existing = refundDecisions.get(key);
      const now = new Date();
      const row = {
        id: existing?.id ?? `prd_${key}`,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        pending: data.pending ?? false,
        attemptId: data.attemptId ?? existing?.attemptId ?? null,
        subscriptionId: data.subscriptionId ?? null,
        providerSubscriptionRef: data.providerSubscriptionRef ?? null,
        subscriptionIdentifier: data.subscriptionIdentifier ?? null,
        cancellationError: data.cancellationError ?? null,
        ...data,
      };
      refundDecisions.set(key, row);
      return row;
    }),
    markRefundDecisionCancelled: vi.fn().mockImplementation(async (provider: string, chargeIds: string[]) => {
      for (const chargeId of chargeIds) {
        const key = refundDecisionKey(provider, chargeId);
        const existing = refundDecisions.get(key);
        if (existing) {
          refundDecisions.set(key, {
            ...existing,
            pending: false,
            cancelled: true,
            cancellationError: null,
            updatedAt: new Date(),
          });
        }
      }
    }),
    deletePendingRefundDecisions: vi.fn().mockImplementation(
      async (provider: string, chargeIds: string[], attemptId: string) => {
        for (const chargeId of chargeIds) {
          const key = refundDecisionKey(provider, chargeId);
          const existing = refundDecisions.get(key);
          if (existing && existing.pending && existing.attemptId === attemptId) {
            refundDecisions.delete(key);
          }
        }
      }
    ),
    hasEffect: vi.fn().mockImplementation(async (id: string, key: string) => effects.has(effectKey(id, key))),
    getEffectResult: vi.fn().mockImplementation(async (id: string, key: string) => {
      const effect = effects.get(effectKey(id, key));
      return effect?.completedAt ? effect.result : null;
    }),
    beginEffect: vi.fn().mockImplementation(async (id: string, key: string) => {
      const composite = effectKey(id, key);
      const existing = effects.get(composite);
      if (existing) {
        return {
          started: false,
          status: existing.completedAt ? 'done' : 'pending',
          result: existing.completedAt ? existing.result : null,
        };
      }
      effects.set(composite, { result: null, completedAt: null });
      return { started: true, status: 'pending', result: null };
    }),
    discardEffect: vi.fn().mockImplementation(async (id: string, key: string) => {
      const composite = effectKey(id, key);
      const existing = effects.get(composite);
      if (existing && !existing.completedAt) effects.delete(composite);
    }),
    recordEffect: vi.fn().mockImplementation(async (id: string, key: string, result?: string | null) => {
      const composite = effectKey(id, key);
      const existing = effects.get(composite);
      if (existing) {
        if (!existing.completedAt) {
          existing.result = result ?? null;
          existing.completedAt = new Date();
        }
      } else {
        effects.set(composite, { result: result ?? null, completedAt: new Date() });
      }
    }),
    exists: vi.fn().mockImplementation(async (id: string) => ledger.has(id)),
    record: vi.fn().mockImplementation(async (id: string) => {
      ledger.set(id, null);
    }),
    claim: vi.fn().mockImplementation(async (id: string) => {
      if (ledger.has(id)) return false;
      ledger.set(id, null);
      return true;
    }),
    claimForProcessing: vi.fn().mockImplementation(
      async (id: string, _type: string, _provider: string, leaseUntil: Date) => {
        if (!ledger.has(id)) {
          ledger.set(id, leaseUntil);
          return 'claimed';
        }
        const current = ledger.get(id)!;
        if (current === null) return 'done';
        if (appliedLedger.has(id)) {
          ledger.set(id, leaseUntil);
          return 'applied';
        }
        if (current.getTime() > Date.now()) return 'in_progress';
        ledger.set(id, leaseUntil);
        return 'claimed';
      }
    ),
    markApplied: vi.fn().mockImplementation(async (id: string, leaseUntil: Date) => {
      const current = ledger.get(id);
      if (!current || current.getTime() !== leaseUntil.getTime()) {
        throw new Error(`Payment event ${id} claim was lost before apply completion`);
      }
      appliedLedger.add(id);
    }),
    completeProcessing: vi.fn().mockImplementation(async (id: string, leaseUntil: Date) => {
      const current = ledger.get(id);
      if (current && current.getTime() === leaseUntil.getTime()) {
        ledger.set(id, null);
        for (const key of [...effects.keys()]) {
          if (key.startsWith(`${id}\u0000`)) effects.delete(key);
        }
      }
    }),
    release: vi.fn().mockImplementation(async (id: string, leaseUntil?: Date) => {
      if (!leaseUntil) {
        ledger.delete(id);
        appliedLedger.delete(id);
        return;
      }
      const current = ledger.get(id);
      if (current && current.getTime() === leaseUntil.getTime()) {
        ledger.delete(id);
        appliedLedger.delete(id);
      }
    }),
    getGracePeriod: vi.fn().mockResolvedValue(null),
    setGracePeriod: vi.fn().mockResolvedValue(undefined),
  };
  const grantIntent = {
    get: vi.fn().mockResolvedValue(null),
    begin: vi.fn().mockResolvedValue(undefined),
    markVendorCanceled: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
  };
  const notificationService = {
    notify: vi.fn().mockResolvedValue(undefined),
    notifySubscriptionCancellation: vi.fn().mockResolvedValue(undefined),
    sendEmail: vi.fn().mockResolvedValue(undefined),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const config = {
    tryResolve: vi.fn().mockImplementation((id: string) => (id === capability.name ? capability : null)),
    resolve: vi.fn().mockImplementation((id: string) => {
      if (id !== capability.name) throw new Error(`not configured: ${id}`);
      return capability;
    }),
    defaultWebProvider: vi.fn().mockReturnValue(capability.name),
    defaultNativeProvider: vi.fn().mockReturnValue(null),
    billingEnabled: vi.fn().mockReturnValue(true),
    publicConfig: vi.fn().mockReturnValue({ enabled: true, defaultProvider: capability.name, providers: [] }),
  };
  const service = new PaymentsService(
    subscriptionService as any,
    organizationService as any,
    userService as any,
    trackService as any,
    paymentEventRepository as any,
    grantIntent as any,
    notificationService as any,
    audit as any,
    config as any,
  );
  return { service, org, capability, subscriptionService, organizationService, userService, trackService, paymentEventRepository, grantIntent, notificationService, audit, config, ledger, appliedLedger, effects, refundDecisions };
}

const state = (overrides: Record<string, any> = {}) => ({
  tier: 'TEAM',
  period: 'MONTHLY',
  status: 'active',
  identifier: 'u1',
  providerSubscriptionRef: 'sub_1',
  isTrialing: false,
  cancelAt: null,
  pendingTier: null,
  ...overrides,
});
const activated = (overrides: Record<string, any> = {}, stateOverrides: Record<string, any> = {}) => ({
  type: 'subscription.activated' as const,
  customerRef: 'cus_1',
  state: state(stateOverrides),
  requiresCardCheck: true,
  ...overrides,
});
const webhook = (rawBody = '{}') => ({ rawBody: Buffer.from(rawBody), headers: { 'stripe-signature': 'sig' }, query: {} });
const upcoming = (overrides: Record<string, any> = {}) => ({
  type: 'subscription.renewal_upcoming' as const,
  customerRef: 'cus_1',
  providerSubscriptionRef: 'sub_1',
  kind: 'trial_end' as const,
  amountCents: 2900,
  currency: 'usd',
  chargeDate: new Date('2030-01-15T00:00:00.000Z'),
  tier: 'TEAM' as const,
  period: 'MONTHLY' as const,
  ...overrides,
});
const reminderSubscription = (overrides: Record<string, any> = {}) => ({
  id: 'db_sub_1',
  organizationId: 'org-1',
  provider: 'stripe',
  period: 'MONTHLY',
  subscriptionTier: 'TEAM',
  isLifetime: false,
  cancelAt: null,
  trialEndsAt: null,
  currentPeriodEnd: new Date('2030-01-15T00:00:00.000Z'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  lockState.held.clear();
  process.env.FRONTEND_URL = 'https://app';
  delete process.env.ADMIN_NOTIFICATIONS_EMAIL;
});

describe('handleWebhook pipeline', () => {
  it('rejects a bad signature with 401 and drives no state change', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    capability.receiveWebhook.mockRejectedValue(new PaymentsWebhookVerificationError('bad'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 401 });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.claimForProcessing).not.toHaveBeenCalled();
  });

  it('404s an unconfigured provider', async () => {
    const { service } = build();
    await expect(service.handleWebhook('razorpay', Buffer.from(''), {}, {})).rejects.toThrow(/not configured/);
  });

  it('applies the transition once across two identical deliveries (idempotency)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_1', eventType: 'customer.subscription.updated', events: [{ ...activated({ type: 'subscription.updated' }) }] });
    await service.handleWebhook('stripe', Buffer.from(''), {}, {});
    const second = await service.handleWebhook('stripe', Buffer.from(''), {}, {});
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.claimForProcessing).toHaveBeenCalledWith('evt_1', 'customer.subscription.updated', 'stripe', expect.any(Date));
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_1', expect.any(Date));
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(second).toEqual({ ok: true });
  });

  it('a completeProcessing failure redelivers without replaying tracking or cancellation notification (KAN-2571)', async () => {
    const { service, capability, subscriptionService, trackService, notificationService, paymentEventRepository, ledger, appliedLedger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', cancelAt: null });
    const cancelAt = new Date('2031-01-01T00:00:00Z');
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_complete_fail',
      eventType: 'customer.subscription.updated',
      events: [
        activated({ type: 'subscription.updated', requiresCardCheck: false }, { cancelAt }),
        {
          type: 'payment.succeeded',
          customerRef: 'cus_1',
          amountCents: 2900,
          currency: 'usd',
          isAddon: false,
          providerSubscriptionRef: 'sub_1',
          subscriptionStatus: 'active',
          userIdHint: 'user-1',
          trackingRef: 'track-1',
        },
      ],
    });
    paymentEventRepository.completeProcessing.mockRejectedValueOnce(new Error('ledger write failed'));

    // Apply commits, the durable applied marker is written, then completion
    // fails. The claim must NOT be released for a full re-apply.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.markApplied).toHaveBeenCalledWith('evt_complete_fail', expect.any(Date));
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(appliedLedger.has('evt_complete_fail')).toBe(true);
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);

    // Redelivery sees the applied marker and retries only completion: no
    // repeated tracking, notification or subscription transition.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(2);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(ledger.get('evt_complete_fail')).toBeNull();

    // A third delivery is acknowledged without completing or applying again.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(2);
  });

  it('does not release the claim when the applied marker cannot be recorded', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_mark_fail',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });
    paymentEventRepository.markApplied.mockRejectedValueOnce(new Error('ledger write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    // A post-expiry redelivery skips the already-applied event via its durable
    // effect marker, retries only completion, and never repeats side effects.
    const { ledger, appliedLedger } = paymentEventRepository;
    ledger.set('evt_mark_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(appliedLedger.has('evt_mark_fail')).toBe(true);
    expect(ledger.get('evt_mark_fail')).toBeNull();
  });

  it('a post-expiry redelivery after markApplied rejection does not replay tracking or cancellation notifications (KAN-2571)', async () => {
    const { service, capability, subscriptionService, trackService, notificationService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', cancelAt: null });
    const cancelAt = new Date('2031-01-01T00:00:00Z');
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_mark_fail_effects',
      eventType: 'customer.subscription.updated',
      events: [
        activated({ type: 'subscription.updated', requiresCardCheck: false }, { cancelAt }),
        {
          type: 'payment.succeeded',
          customerRef: 'cus_1',
          amountCents: 2900,
          currency: 'usd',
          isAddon: false,
          providerSubscriptionRef: 'sub_1',
          subscriptionStatus: 'active',
          userIdHint: 'user-1',
          trackingRef: 'track-1',
        },
      ],
    });
    paymentEventRepository.markApplied.mockRejectedValueOnce(new Error('ledger write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);

    // Simulate the 10-minute lease expiring before Stripe's redelivery.
    ledger.set('evt_mark_fail_effects', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
    expect(ledger.get('evt_mark_fail_effects')).toBeNull();
  });

  it('keeps completed external effects idempotent when a crash precedes the per-event applied marker', async () => {
    const { service, capability, subscriptionService, trackService, notificationService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', cancelAt: null });
    const cancelAt = new Date('2031-01-01T00:00:00Z');
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_crash_before_marker',
      eventType: 'customer.subscription.updated',
      events: [
        activated({ type: 'subscription.updated', requiresCardCheck: false }, { cancelAt }),
        {
          type: 'payment.succeeded',
          customerRef: 'cus_1',
          amountCents: 2900,
          currency: 'usd',
          isAddon: false,
          providerSubscriptionRef: 'sub_1',
          subscriptionStatus: 'active',
          userIdHint: 'user-1',
          trackingRef: 'track-1',
        },
      ],
    });
    // Event 0's marker records; event 1's marker write fails after its side
    // effects committed, imitating a crash before the marker is persisted.
    paymentEventRepository.recordEffect.mockImplementation(async (id: string, key: string, result?: string | null) => {
      if (key === '1:apply') {
        throw new Error('ledger write failed');
      }
      const { effects } = paymentEventRepository as any;
      const composite = `${id}\u0000${key}`;
      const existing = effects.get(composite);
      if (existing) {
        if (!existing.completedAt) {
          existing.result = result ?? null;
          existing.completedAt = new Date();
        }
      } else {
        effects.set(composite, { result: result ?? null, completedAt: new Date() });
      }
    });

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);

    // Restore the normal effect writer and expire the lease: event 0 is skipped
    // by its applied marker, event 1 re-runs but its tracking effect is guarded.
    paymentEventRepository.recordEffect.mockImplementation(async (id: string, key: string, result?: string | null) => {
      const { effects } = paymentEventRepository as any;
      const composite = `${id}\u0000${key}`;
      const existing = effects.get(composite);
      if (existing) {
        if (!existing.completedAt) {
          existing.result = result ?? null;
          existing.completedAt = new Date();
        }
      } else {
        effects.set(composite, { result: result ?? null, completedAt: new Date() });
      }
    });
    ledger.set('evt_crash_before_marker', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('does not release or repeat purchase tracking when its marker write fails (KAN-2571)', async () => {
    const { service, capability, trackService, paymentEventRepository, ledger } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_track_marker_fail',
      eventType: 'invoice.payment_succeeded',
      events: [
        {
          type: 'payment.succeeded',
          customerRef: 'cus_1',
          amountCents: 2900,
          currency: 'usd',
          isAddon: false,
          providerSubscriptionRef: 'sub_1',
          subscriptionStatus: 'active',
          userIdHint: 'user-1',
          trackingRef: 'track-1',
        },
      ],
    });
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_track_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(trackService.track).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
    expect(ledger.get('evt_track_marker_fail')).toBeNull();
  });

  it('does not release or repeat the vendor card check when its marker write fails, and cancels the vendor subscription on redelivery (KAN-2571)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build(
      fakeCapability(),
      { allowTrial: true }
    );
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_card_marker_fail',
      eventType: 'customer.subscription.created',
      events: [activated()],
    });
    capability.verifyPaymentMethod.mockResolvedValue(true);
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(capability.verifyPaymentMethod).toHaveBeenCalledTimes(1);
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_card_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(capability.verifyPaymentMethod).toHaveBeenCalledTimes(1);
    expect(capability.cancelNow).toHaveBeenCalledTimes(1);
    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('keeps an indeterminate card check retryable when the vendor cancellation fails (KAN-2571)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build(
      fakeCapability(),
      { allowTrial: true }
    );
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_card_cancel_fail',
      eventType: 'customer.subscription.created',
      events: [activated()],
    });
    capability.verifyPaymentMethod.mockResolvedValue(true);
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_card_cancel_fail', new Date(Date.now() - 60_000));
    capability.cancelNow.mockRejectedValueOnce(new Error('vendor down'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(capability.verifyPaymentMethod).toHaveBeenCalledTimes(1);
    expect(capability.cancelNow).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();

    ledger.set('evt_card_cancel_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(capability.verifyPaymentMethod).toHaveBeenCalledTimes(1);
    expect(capability.cancelNow).toHaveBeenCalledTimes(2);
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('keeps an indeterminate card check retryable when the adapter has no cancellation hook (KAN-2571)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build(
      fakeCapability({ cancelNow: undefined }),
      { allowTrial: true }
    );
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_card_no_cancel',
      eventType: 'customer.subscription.created',
      events: [activated()],
    });
    capability.verifyPaymentMethod.mockResolvedValue(true);
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_card_no_cancel', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(capability.verifyPaymentMethod).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
  });

  it('does not release or repeat the pending-tier vendor commit when its marker write fails (KAN-2571)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      pendingTier: 'PRO',
      subscriptionTier: 'TEAM',
      period: 'MONTHLY',
    });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_commit_marker_fail',
      eventType: 'invoice.payment_succeeded',
      events: [
        {
          type: 'payment.succeeded',
          customerRef: 'cus_1',
          amountCents: 2900,
          currency: 'usd',
          isAddon: false,
          providerSubscriptionRef: 'sub_1',
          subscriptionStatus: 'active',
        },
      ],
    });
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(capability.commitPendingTier).toHaveBeenCalledTimes(1);
    expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_commit_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(capability.commitPendingTier).toHaveBeenCalledTimes(1);
    expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledTimes(1);
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('does not release or repeat add-on cancellation when its marker write fails (KAN-2571)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_cancel_addons_marker_fail',
      eventType: 'customer.subscription.deleted',
      events: [{ type: 'subscription.canceled', customerRef: 'cus_1' }],
    });
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(capability.cancelAddons).toHaveBeenCalledTimes(1);
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_cancel_addons_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(capability.cancelAddons).toHaveBeenCalledTimes(1);
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('does not release or repeat an add-on payment-failed notification when its marker write fails (KAN-2571)', async () => {
    const { service, capability, notificationService, paymentEventRepository, ledger } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_addon_failed_marker_fail',
      eventType: 'invoice.payment_failed',
      events: [
        {
          type: 'payment.failed',
          customerRef: 'cus_1',
          providerSubscriptionRef: 'sub_addon',
          isAddon: true,
        },
      ],
    });
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_addon_failed_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('does not release or repeat a cancellation notification when its marker write fails (KAN-2571)', async () => {
    const { service, capability, subscriptionService, notificationService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', cancelAt: null });
    const cancelAt = new Date('2031-01-01T00:00:00Z');
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_cancel_notify_marker_fail',
      eventType: 'customer.subscription.updated',
      events: [
        activated({ type: 'subscription.updated', requiresCardCheck: false }, { cancelAt }),
      ],
    });
    paymentEventRepository.recordEffect.mockRejectedValueOnce(new Error('marker write failed'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    ledger.set('evt_cancel_notify_marker_fail', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toBeTruthy();
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledTimes(1);
  });

  it('acknowledges an already-completed event without applying it', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build();
    ledger.set('evt_done', null);
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_done',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });

    expect(await service.handleWebhook('stripe', Buffer.from(''), {}, {})).toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
  });

  it('answers a retryable 409 to a duplicate during an in-flight apply and runs no transition', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    let releaseApply!: () => void;
    let applyStarted = false;
    const blocked = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    subscriptionService.createOrUpdateSubscription.mockImplementation(async () => {
      applyStarted = true;
      await blocked;
      return { ok: true };
    });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_race',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });

    const first = service.handleWebhook('stripe', Buffer.from(''), {}, {});
    await vi.waitFor(() => expect(applyStarted).toBe(true));

    // The first delivery owns an unexpired lease and is mid-transition; the
    // concurrent duplicate must answer a retryable non-2xx without running it.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 409 });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.release).not.toHaveBeenCalled();

    releaseApply();
    await expect(first).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_race', expect.any(Date));
  });

  it('lets a redelivery apply the event once after the in-flight owner fails', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    let failApply!: (err: Error) => void;
    let applyStarted = false;
    const blocked = new Promise<{ ok: boolean }>((_resolve, reject) => {
      failApply = reject;
    });
    subscriptionService.createOrUpdateSubscription.mockImplementationOnce(() => {
      applyStarted = true;
      return blocked;
    });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_race_fail',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });

    const first = service.handleWebhook('stripe', Buffer.from(''), {}, {});
    await vi.waitFor(() => expect(applyStarted).toBe(true));

    // A duplicate while the first delivery is still running is retryable but
    // runs nothing.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 409 });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);

    failApply(new Error('db down'));
    await expect(first).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_race_fail', expect.any(Date));

    // The failed claim was released, so the vendor's redelivery applies it once.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(2);
  });

  it('takes over a claim left in progress by an expired lease and applies it once', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    // Simulate a delivery that crashed after claiming: the row still exists with
    // a lease that has since expired.
    ledger.set('evt_crash', new Date(Date.now() - 60_000));
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_crash',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_crash', expect.any(Date));

    // The takeover completed the event, so the next redelivery is acknowledged.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
  });

  it('releases a failed claim so a later delivery can retry the transition', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_retry',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });
    subscriptionService.createOrUpdateSubscription.mockRejectedValueOnce(new Error('db down'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_retry', expect.any(Date));

    // The claim was released, so the vendor's redelivery runs the transition.
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(2);
  });

  it('returns a retryable 500 when the claim itself fails, without releasing', async () => {
    const { service, capability, paymentEventRepository } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_claim_err',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });
    paymentEventRepository.claimForProcessing.mockRejectedValue(new Error('ledger down'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
  });

  it('lets a delivery take over after a failed release once the lease expires', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, ledger } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_release_err',
      eventType: 'customer.subscription.updated',
      events: [{ ...activated({ type: 'subscription.updated' }) }],
    });
    subscriptionService.createOrUpdateSubscription.mockRejectedValueOnce(new Error('db down'));
    paymentEventRepository.release.mockRejectedValueOnce(new Error('release down'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_release_err', expect.any(Date));

    // The release failed, so the row keeps its lease. Simulate the lease
    // expiring (a later redelivery) and verify the event is applied then.
    ledger.set('evt_release_err', new Date(Date.now() - 60_000));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(2);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_release_err', expect.any(Date));
  });

  it('claims an unhandled event type without applying anything', async () => {
    const { service, capability, paymentEventRepository } = build();
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_x', eventType: 'charge.refunded', events: [] });
    expect(await service.handleWebhook('stripe', Buffer.from(''), {}, {})).toEqual({ ok: true });
    expect(paymentEventRepository.claimForProcessing).toHaveBeenCalledWith('evt_x', 'charge.refunded', 'stripe', expect.any(Date));
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_x', expect.any(Date));
  });

  it('acknowledges foreign traffic without a ledger row', async () => {
    const { service, capability, paymentEventRepository } = build();
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_f', eventType: 'x', events: [], skipRecord: true });
    expect(await service.handleWebhook('stripe', Buffer.from(''), {}, {})).toEqual({ ok: true });
    expect(paymentEventRepository.claimForProcessing).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).not.toHaveBeenCalled();
  });

  it('wraps a processing error in a 500 and releases the claim (keeps it retryable)', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_err', eventType: 'customer.subscription.updated', events: [activated({ type: 'subscription.updated' })] });
    subscriptionService.createOrUpdateSubscription.mockRejectedValue(new Error('db down'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.claimForProcessing).toHaveBeenCalledWith('evt_err', 'customer.subscription.updated', 'stripe', expect.any(Date));
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_err', expect.any(Date));
  });

  it('a real pruning failure releases the claim and a later delivery completes the write', async () => {
    const { service, capability, paymentEventRepository } = build();
    const subscriptionRepository = {
      getOrganizationByCustomerId: vi.fn().mockResolvedValue(ORG),
      getSubscriptionByCustomerId: vi.fn().mockResolvedValue(null),
      getSubscription: vi.fn().mockResolvedValue({ provider: 'stripe' }),
      createOrUpdateSubscription: vi.fn().mockResolvedValue(undefined),
    };
    const integrationService = {
      // First delivery hits a transient DB error; the redelivery succeeds.
      getIntegrationsList: vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]),
      disableIntegrations: vi.fn(),
    };
    (service as any)._subscriptionService = new SubscriptionService(
      subscriptionRepository as any,
      integrationService as any,
      {
        disableExcessNonOwnerUsers: vi.fn(),
        reEnableNonOwnerUsers: vi.fn(),
      } as any
    );
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_prune', eventType: 'customer.subscription.updated', events: [activated({ type: 'subscription.updated' })] });

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_prune', expect.any(Date));
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();

    expect(await service.handleWebhook('stripe', Buffer.from(''), {}, {})).toEqual({ ok: true });
    expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_prune', expect.any(Date));
  });

  it('a non-signature adapter failure answers 500 so the vendor redelivers, and claims nothing', async () => {
    const { service, capability, paymentEventRepository } = build();
    capability.receiveWebhook.mockRejectedValue(new Error('vendor API down'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.claimForProcessing).not.toHaveBeenCalled();
  });

  it('keeps a dunning webhook retryable when live verification is down, then applies grace on redelivery', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_dun',
      eventType: 'invoice.payment_failed',
      events: [{ type: 'payment.failed', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' }],
    });
    capability.fetchSubscriptionState.mockRejectedValueOnce(new Error('api down'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_dun', expect.any(Date));
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();

    // Vendor redelivery, now that the live status is readable.
    capability.fetchSubscriptionState.mockResolvedValueOnce(state({ status: 'past_due' }));
    await service.handleWebhook('stripe', Buffer.from(''), {}, {});
    expect(paymentEventRepository.setGracePeriod).toHaveBeenCalledWith('cus_1', 'stripe', expect.any(Date));
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1', category: 'budget' }));
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_dun', expect.any(Date));
  });

  it('sends the payment-failed notice only to enabled owners and overrides the budget toggle', async () => {
    const { service, organizationService, notificationService } = build();
    organizationService.getTeam.mockResolvedValueOnce({
      users: [
        {
          disabled: false,
          roleRef: { key: 'owner', isSystem: true },
          user: { id: 'owner-1', activated: true },
        },
        {
          disabled: true,
          roleRef: { key: 'owner', isSystem: true },
          user: { id: 'disabled-owner', activated: true },
        },
        {
          disabled: false,
          roleRef: { key: 'owner', isSystem: true },
          user: { id: 'unactivated-owner', activated: false },
        },
        {
          disabled: false,
          roleRef: { key: 'owner', isSystem: false },
          user: { id: 'custom-role-owner', activated: true },
        },
        {
          disabled: false,
          roleRef: { key: 'editor', isSystem: true },
          user: { id: 'editor-1', activated: true },
        },
        {
          disabled: false,
          roleRef: { key: 'viewer', isSystem: true },
          user: { id: 'viewer-1', activated: true },
        },
      ],
    });

    await expect(
      service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
        isAddon: true,
      })
    ).resolves.toEqual({ ok: true });

    expect(organizationService.getTeam).toHaveBeenCalledWith('org-1');
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'budget',
        override: true,
        targetUserIds: ['owner-1'],
      })
    );
  });

  it('returns the adapter ackBody verbatim when one is given', async () => {
    const { service, capability } = build();
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_a', eventType: 'ping', events: [], ackBody: { pong: true } });
    expect(await service.handleWebhook('stripe', Buffer.from(''), {}, {})).toEqual({ pong: true });
  });
});

describe('applyEvent — subscription transitions', () => {
  it('creates the subscription row with the plan channel count and audits the status', async () => {
    const { service, subscriptionService, audit } = build();
    await service.applyEvent('stripe', activated());
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(false, 'u1', 'cus_1', pricing.TEAM.channel, 'TEAM', 'MONTHLY', null, undefined, 'org-1', 'stripe', { trialEndsAt: null, currentPeriodEnd: null, providerSubscriptionRef: 'sub_1' });
    expect(audit.record).toHaveBeenCalledWith({ orgId: 'org-1', action: 'billing.subscription.changed', resource: 'subscription', metadata: { status: 'active' } });
  });

  it('treats an incomplete subscription as not-yet-paid (no row, ok:false)', async () => {
    const { service, subscriptionService } = build();
    expect(await service.applyEvent('stripe', activated({}, { status: 'incomplete' }))).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('runs the card check only for trial orgs and refuses on failure', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { allowTrial: true });
    capability.verifyPaymentMethod.mockResolvedValue(false);
    expect(await service.applyEvent('stripe', activated())).toEqual({ ok: false });
    expect(capability.verifyPaymentMethod).toHaveBeenCalledWith({ customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' });
    // A definitive rejection already cancelled the vendor subscription in the
    // adapter, so the orchestrator must not issue a second cancellation.
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();

    const noTrial = build();
    await noTrial.service.applyEvent('stripe', activated());
    expect(noTrial.capability.verifyPaymentMethod).not.toHaveBeenCalled();
    expect(noTrial.subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('propagates a transient card-check failure so the activation can be retried', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { allowTrial: true });
    capability.verifyPaymentMethod.mockRejectedValueOnce(new Error('network down'));
    await expect(service.applyEvent('stripe', activated())).rejects.toThrow('network down');
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();

    capability.verifyPaymentMethod.mockResolvedValue(true);
    await expect(service.applyEvent('stripe', activated())).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('does not record a webhook whose card check failed transiently', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build(fakeCapability(), { allowTrial: true });
    capability.receiveWebhook.mockResolvedValue({ eventId: 'evt_card', eventType: 'customer.subscription.created', events: [activated()] });
    capability.verifyPaymentMethod.mockRejectedValueOnce(new Error('network down'));
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_card', expect.any(Date));
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();

    // Stripe's redelivery runs the check again and activates the trial.
    capability.verifyPaymentMethod.mockResolvedValue(true);
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith('evt_card', expect.any(Date));
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('a native downgrade sets pendingTier from the state', async () => {
    const { service, subscriptionService } = build();
    await service.applyEvent('stripe', activated({}, { pendingTier: 'PRO' }));
    expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', 'PRO');
    subscriptionService.setPendingTier.mockClear();
    await service.applyEvent('stripe', activated({}, { pendingTier: 'TEAM' }));
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
  });

  it('an upgrade clears a scheduled downgrade instead of recreating it from a stale snapshot', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', pendingTier: 'PRO' });
    await service.applyEvent('stripe', {
      type: 'subscription.updated',
      customerRef: 'cus_1',
      state: state({ tier: 'AGENCY', pendingTier: 'PRO' }),
    });
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'cus_1',
      pricing.AGENCY.channel,
      'AGENCY',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'stripe',
      { trialEndsAt: null, currentPeriodEnd: null, providerSubscriptionRef: 'sub_1' }
    );
  });

  it('canceled tears the row down and audits "deleted"', async () => {
    const { service, subscriptionService, audit } = build();
    await service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_1' });
    // Teardown is scoped to the provider: a ref string alone must never match another provider's org.
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { status: 'deleted' } }));
  });

  it('a mid-period cancel keeps a row that already has a future cancelAt for the expiry sweep', async () => {
    const DAY = 24 * 3600 * 1000;
    const cap = fakeCapability({ name: 'paypal' });
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build(cap, {
      paymentId: 'I-A',
      paymentProvider: 'paypal',
    });
    const cancelAt = new Date(Date.now() + 7 * DAY);
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      cancelAt,
      deletedAt: null,
    });

    expect(
      await service.applyEvent('paypal', {
        type: 'subscription.canceled',
        customerRef: 'I-A',
        providerSubscriptionRef: 'I-A',
        identifier: 'A',
        preservePaidTime: true,
      })
    ).toEqual({ ok: true });
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(capability.cancelAddons).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();

    // Through the webhook pipeline the event is still recorded/acknowledged.
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_paypal_cancel_paid',
      eventType: 'BILLING.SUBSCRIPTION.CANCELLED',
      events: [
        {
          type: 'subscription.canceled',
          customerRef: 'I-A',
          providerSubscriptionRef: 'I-A',
          identifier: 'A',
          preservePaidTime: true,
        },
      ],
    });
    expect(await service.handleWebhook('paypal', Buffer.from(''), {}, {})).toEqual({ ok: true });
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith(
      'evt_paypal_cancel_paid',
      expect.any(Date)
    );
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('a legacy row without a stored ref still defers a matching cancel with a future cancelAt', async () => {
    const DAY = 24 * 3600 * 1000;
    const cap = fakeCapability({ name: 'paypal' });
    const { service, capability, subscriptionService } = build(cap, {
      paymentId: 'I-A',
      paymentProvider: 'paypal',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: null,
      identifier: 'A',
      cancelAt: new Date(Date.now() + 7 * DAY),
      deletedAt: null,
    });

    expect(
      await service.applyEvent('paypal', {
        type: 'subscription.canceled',
        customerRef: 'I-A',
        providerSubscriptionRef: 'I-A',
        identifier: 'A',
        preservePaidTime: true,
      })
    ).toEqual({ ok: true });
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(capability.cancelAddons).not.toHaveBeenCalled();
  });

  it('a cancel whose cancelAt is not in the future still tears the row down at once', async () => {
    const DAY = 24 * 3600 * 1000;
    const cap = fakeCapability({ name: 'paypal' });
    const { service, subscriptionService } = build(cap, {
      paymentId: 'I-A',
      paymentProvider: 'paypal',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      cancelAt: new Date(Date.now() - DAY),
      deletedAt: null,
    });

    await service.applyEvent('paypal', {
      type: 'subscription.canceled',
      customerRef: 'I-A',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      preservePaidTime: true,
    });
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('I-A', 'paypal');
  });

  it('a Google voided/revoked cancellation tears down a row with a future cancelAt immediately', async () => {
    const DAY = 24 * 3600 * 1000;
    const cap = fakeCapability({ name: 'google' });
    const { service, capability, subscriptionService, audit } = build(cap, {
      paymentId: 'tok_1',
      paymentProvider: 'google',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      providerSubscriptionRef: 'tok_1',
      identifier: 'tok_1',
      cancelAt: new Date(Date.now() + 7 * DAY),
      deletedAt: null,
    });

    await service.applyEvent('google', {
      type: 'subscription.canceled',
      customerRef: 'tok_1',
      providerSubscriptionRef: 'tok_1',
    });
    expect(capability.cancelAddons).toHaveBeenCalledWith('tok_1');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('tok_1', 'google');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { status: 'deleted' } }));
  });

  it('a Stripe terminal deletion tears down a row with a future cancelAt immediately', async () => {
    const DAY = 24 * 3600 * 1000;
    const { service, capability, subscriptionService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_1',
      identifier: 'A',
      cancelAt: new Date(Date.now() + 7 * DAY),
      deletedAt: null,
    });

    await service.applyEvent('stripe', {
      type: 'subscription.canceled',
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_1',
    });
    expect(capability.cancelAddons).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { status: 'deleted' } }));
  });

  it('a base deletion cancels the org’s add-ons before tearing the row down (the adapter skips terminal ones)', async () => {
    const { service, capability, subscriptionService } = build();
    await service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_1' });
    expect(capability.cancelAddons).toHaveBeenCalledWith('cus_1');
    expect(capability.cancelAddons.mock.invocationCallOrder[0]).toBeLessThan(
      subscriptionService.deleteSubscription.mock.invocationCallOrder[0],
    );
  });

  it('keeps a base deletion retryable when add-on cancellation fails, then completes on redelivery', async () => {
    const { service, capability, subscriptionService } = build();
    capability.cancelAddons.mockRejectedValueOnce(new Error('stripe down'));

    await expect(
      service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_1' }),
    ).rejects.toThrow('stripe down');
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();

    // Redelivery: the adapter now finds every add-on terminal and resolves without a vendor error.
    await service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_1' });
    expect(capability.cancelAddons).toHaveBeenCalledTimes(2);
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledTimes(1);
  });

  it('an add-on’s own end only resyncs quantities and never cancels its siblings', async () => {
    const { service, capability } = build();
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });
    expect(capability.listAddonQuantities).toHaveBeenCalledWith('cus_1');
    expect(capability.cancelAddons).not.toHaveBeenCalled();
  });

  it('audit is non-fatal when the write rejects or no org resolves', async () => {
    const { service, audit, subscriptionService } = build();
    audit.record.mockRejectedValue(new Error('audit down'));
    await expect(service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_1' })).resolves.toEqual({ ok: true });
    audit.record.mockClear();
    await service.applyEvent('stripe', { type: 'subscription.canceled', customerRef: 'cus_unknown' });
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_unknown', 'stripe');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('notifies once when cancelAt changes from null to set, with plan and access-end date', async () => {
    const { service, subscriptionService, notificationService } = build();
    const cancelAt = new Date('2031-04-05T00:00:00Z');
    subscriptionService.getSubscription.mockResolvedValue({ cancelAt: null });

    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { cancelAt }));

    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledWith('org-1', 'TEAM', cancelAt);
    notificationService.notifySubscriptionCancellation.mockClear();
    subscriptionService.getSubscription.mockResolvedValue({ cancelAt });
    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { cancelAt }));
    expect(notificationService.notifySubscriptionCancellation).not.toHaveBeenCalled();
  });

  it('does not notify on resume or when billing is disabled', async () => {
    const { service, notificationService, config } = build();
    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { cancelAt: null }));
    expect(notificationService.notifySubscriptionCancellation).not.toHaveBeenCalled();

    config.billingEnabled.mockReturnValue(false);
    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { cancelAt: new Date('2031-01-01') }));
    expect(notificationService.notifySubscriptionCancellation).not.toHaveBeenCalled();
  });

  it('records webhook events and remains successful when cancellation email fails', async () => {
    const { service, capability, subscriptionService, notificationService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    const cancelAt = new Date('2031-01-01');
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_cancel', eventType: 'customer.subscription.updated',
      events: [activated({ type: 'subscription.updated' }, { cancelAt })],
    });
    notificationService.notifySubscriptionCancellation.mockRejectedValue(new Error('mail down'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({ ok: true });
    expect(paymentEventRepository.claimForProcessing).toHaveBeenCalledWith('evt_cancel', 'customer.subscription.updated', 'stripe', expect.any(Date));
  });

  it('addons.changed recomputes every extra* column from packs × pack size', async () => {
    const { service, capability, subscriptionService } = build();
    capability.listAddonQuantities.mockResolvedValue({ storage: 2, channels: 1, bogus: 9 });
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });
    const expected: Record<string, number> = {};
    for (const [type, def] of Object.entries(ADDONS)) expected[def.column] = 0;
    expected.extraStorageGb = 2 * ADDONS.storage.defaultPackSize;
    expected.extraChannels = 1 * ADDONS.channels.defaultPackSize;
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith('org-1', expected);
    // Pruning runs on every sync pass so a retry after a partial failure converges.
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('addons.changed prunes channels and seats when a quantity decreases', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: 2 * addonPackSize('channels'),
      extraTeamMembers: 1 * addonPackSize('team_seats'),
    });
    capability.listAddonQuantities.mockResolvedValue({ channels: 1 });
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });

    const expected: Record<string, number> = {};
    for (const [type, def] of Object.entries(ADDONS)) expected[def.column] = 0;
    expected.extraChannels = 1 * addonPackSize('channels');
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith('org-1', expected);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
    expect(subscriptionService.updateAddonQuantities.mock.invocationCallOrder[0]).toBeLessThan(
      subscriptionService.pruneToPlanLimits.mock.invocationCallOrder[0],
    );
  });

  it('addons.changed keeps the extra capacity while still pruning when an add-on is past_due', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: addonPackSize('channels'),
    });
    capability.listAddonQuantities.mockResolvedValue({});
    capability.listPastDueAddonTypes.mockResolvedValue(['channels']);
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });

    const payload = subscriptionService.updateAddonQuantities.mock.calls[0]?.[1] ?? {};
    expect(payload).not.toHaveProperty(ADDONS.channels.column);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('addons.changed prunes when a past_due add-on is finally cancelled', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: addonPackSize('channels'),
    });
    capability.listAddonQuantities.mockResolvedValue({});
    capability.listPastDueAddonTypes.mockResolvedValue([]);
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });

    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ [ADDONS.channels.column]: 0 }),
    );
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('addons.changed returns early when the customer has no org', async () => {
    const { service, subscriptionService } = build();
    expect(await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_nobody' })).toEqual({ ok: true });
    expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
    expect(subscriptionService.pruneToPlanLimits).not.toHaveBeenCalled();
  });

  it('still prunes on redelivery after the quantity write committed and pruning failed', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: 2 * addonPackSize('channels'),
    });
    capability.listAddonQuantities.mockResolvedValue({ channels: 1 });
    subscriptionService.pruneToPlanLimits.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' }),
    ).rejects.toThrow('db down');
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledTimes(1);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledTimes(1);

    // Redelivery: updateAddonQuantities already stored the lower quantity, but
    // pruning is unconditional so the second delivery still sees and prunes it.
    await expect(
      service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' }),
    ).resolves.toEqual({ ok: true });
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledTimes(2);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledTimes(2);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenLastCalledWith('org-1');
  });

  it('still prunes on redelivery after lowering an active add-on while another is past_due', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: 2 * addonPackSize('channels'),
      extraTeamMembers: addonPackSize('team_seats'),
    });
    capability.listAddonQuantities.mockResolvedValue({ channels: 1 });
    capability.listPastDueAddonTypes.mockResolvedValue(['team_seats']);
    subscriptionService.pruneToPlanLimits.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' }),
    ).rejects.toThrow('db down');
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ [ADDONS.channels.column]: addonPackSize('channels') }),
    );
    const firstPayload = subscriptionService.updateAddonQuantities.mock.calls[0]?.[1] ?? {};
    expect(firstPayload).not.toHaveProperty(ADDONS.team_seats.column);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledTimes(1);

    await expect(
      service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' }),
    ).resolves.toEqual({ ok: true });
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledTimes(2);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenLastCalledWith('org-1');
  });

  it('prunes after raising team seats while another add-on is past_due', async () => {
    const { service, capability, subscriptionService } = build();
    capability.listAddonQuantities.mockResolvedValue({ team_seats: 2 });
    capability.listPastDueAddonTypes.mockResolvedValue(['channels']);
    await service.applyEvent('stripe', { type: 'addons.changed', customerRef: 'cus_1' });

    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        [ADDONS.team_seats.column]: 2 * addonPackSize('team_seats'),
      }),
    );
    const payload = subscriptionService.updateAddonQuantities.mock.calls[0]?.[1] ?? {};
    expect(payload).not.toHaveProperty(ADDONS.channels.column);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });
});

describe('applyEvent — stale subscription refs (KAN-1376)', () => {
  it('keeps the live subscription when a delayed deleted for the old one arrives', async () => {
    const { service, subscriptionService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    expect(
      await service.applyEvent('stripe', {
        type: 'subscription.canceled',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_A',
        identifier: 'A',
      })
    ).toEqual({ ok: false });
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('cancels a second live subscription for the same org at the vendor and logs it (KAN-2712)', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_A',
      identifier: 'A',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'sub_B', identifier: 'B', status: 'active' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const duplicate = activated(
      { type: 'subscription.updated' },
      { providerSubscriptionRef: 'sub_B', identifier: 'B', tier: 'PRO' }
    );
    expect(await service.applyEvent('stripe', duplicate)).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_B',
    });
    expect(capability.cancelSubscription).toHaveBeenCalledWith('cus_1', 'sub_B');
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/duplicate[\s\S]*sub_B[\s\S]*sub_A/i)
    );
    warn.mockRestore();
  });

  it('alerts the billing operator and writes an audit row for a cancelled duplicate checkout (KAN-2799)', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const {
      service,
      capability,
      subscriptionService,
      notificationService,
      audit,
    } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_A',
      identifier: 'A',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'sub_B', identifier: 'B', status: 'active' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const duplicate = activated(
      { type: 'subscription.updated' },
      { providerSubscriptionRef: 'sub_B', identifier: 'B', tier: 'PRO' }
    );
    expect(await service.applyEvent('stripe', duplicate)).toEqual({ ok: false });

    // The verify-at-vendor check still runs before the vendor cancellation.
    expect(capability.fetchSubscriptionState.mock.invocationCallOrder[0]).toBeLessThan(
      capability.cancelSubscription.mock.invocationCallOrder[0]
    );
    expect(capability.cancelSubscription).toHaveBeenCalledWith('cus_1', 'sub_B');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        action: 'billing.subscription.duplicate_cancelled',
        metadata: expect.objectContaining({
          provider: 'stripe',
          customerRef: 'cus_1',
          eventType: 'subscription.updated',
          duplicateSubscriptionRef: 'sub_B',
          storedSubscriptionRef: 'sub_A',
          chargeId: null,
          chargeRefunded: false,
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/duplicate subscription cancelled/i),
      expect.stringMatching(/sub_B[\s\S]*sub_A[\s\S]*charge/i)
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Billing operator alert \(duplicate_cancelled\)[\s\S]*sub_B[\s\S]*sub_A[\s\S]*not refunded/i
      )
    );
    warn.mockRestore();
  });

  it('resolves a hinted PayPal activation for a duplicate checkout and cancels the second live subscription (KAN-2712)', async () => {
    const { service, capability, subscriptionService } = build(
      fakeCapability({ name: 'paypal' }),
      { paymentId: 'I-A', paymentProvider: 'paypal' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'I-B', identifier: 'B', status: 'active' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const duplicate = activated(
      { customerRef: 'I-B', orgIdHint: 'org-1' },
      { providerSubscriptionRef: 'I-B', identifier: 'B', tier: 'PRO' }
    );
    expect(await service.applyEvent('paypal', duplicate)).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'I-B',
      providerSubscriptionRef: 'I-B',
    });
    expect(capability.cancelSubscription).toHaveBeenCalledWith('I-B', 'I-B');
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Cancelled duplicate paypal[\s\S]*I-B[\s\S]*I-A/)
    );
    warn.mockRestore();
  });

  it('resolves a hinted PayPal recovery update for a duplicate checkout and cancels the second live subscription (KAN-2712)', async () => {
    const { service, capability, subscriptionService } = build(
      fakeCapability({ name: 'paypal' }),
      { paymentId: 'I-A', paymentProvider: 'paypal' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'I-B', identifier: 'B', status: 'trialing' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const duplicate = activated(
      { type: 'subscription.updated', customerRef: 'I-B', orgIdHint: 'org-1', requiresCardCheck: false },
      { providerSubscriptionRef: 'I-B', identifier: 'B', status: 'trialing' }
    );
    expect(await service.applyEvent('paypal', duplicate)).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'I-B',
      providerSubscriptionRef: 'I-B',
    });
    expect(capability.cancelSubscription).toHaveBeenCalledWith('I-B', 'I-B');
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Cancelled duplicate paypal[\s\S]*I-B[\s\S]*I-A/)
    );
    warn.mockRestore();
  });

  it('ignores a hinted duplicate PayPal activation the vendor reports canceled — only ignores it', async () => {
    const { service, capability, subscriptionService } = build(
      fakeCapability({ name: 'paypal' }),
      { paymentId: 'I-A', paymentProvider: 'paypal' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-A',
      identifier: 'A',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'I-B', identifier: 'B', status: 'canceled' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const stale = activated(
      { customerRef: 'I-B', orgIdHint: 'org-1' },
      { providerSubscriptionRef: 'I-B', identifier: 'B' }
    );
    expect(await service.applyEvent('paypal', stale)).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'I-B',
      providerSubscriptionRef: 'I-B',
    });
    expect(capability.cancelSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/stale[\s\S]*I-B[\s\S]*I-A[\s\S]*replaced subscription/)
    );
    warn.mockRestore();
  });

  it('keeps the hinted-org no-op for a live-row collision when the provider cannot cancel server-side (KAN-2712)', async () => {
    const cap = fakeCapability({ name: 'google', cancelSubscription: undefined });
    const { service, capability, subscriptionService } = build(cap, {
      paymentId: 'tok_A',
      paymentProvider: 'google',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      providerSubscriptionRef: 'tok_A',
      identifier: 'order_A',
      cancelAt: null,
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const stale = activated(
      { customerRef: 'tok_B', orgIdHint: 'org-1' },
      { providerSubscriptionRef: 'tok_B', identifier: 'order_B' }
    );
    expect(await service.applyEvent('google', stale)).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/stale[\s\S]*tok_B[\s\S]*tok_A/)
    );
    warn.mockRestore();
  });

  it('does not cancel a delayed subscription the vendor reports canceled — only ignores it', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
      cancelAt: null,
      pendingTier: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'sub_A', identifier: 'A', status: 'canceled' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const stale = activated(
      { type: 'subscription.updated' },
      { providerSubscriptionRef: 'sub_A', identifier: 'A' }
    );
    expect(await service.applyEvent('stripe', stale)).toEqual({ ok: false });
    expect(capability.cancelSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('keeps the live subscription when a delayed update for the old one arrives', async () => {
    const { service, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
      cancelAt: null,
      pendingTier: null,
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const stale = activated(
      { type: 'subscription.updated' },
      { providerSubscriptionRef: 'sub_A', identifier: 'A', tier: 'AGENCY' }
    );
    expect(await service.applyEvent('stripe', stale)).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('keeps the live subscription when a delayed activation for the old one arrives (KAN-2327)', async () => {
    const { service, subscriptionService, paymentEventRepository, audit, notificationService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
      subscriptionTier: 'TEAM',
      cancelAt: null,
      pendingTier: 'PRO',
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const stale = activated(
      {},
      { providerSubscriptionRef: 'sub_A', identifier: 'A', tier: 'PRO', pendingTier: 'AGENCY' }
    );
    expect(await service.applyEvent('stripe', stale)).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notifySubscriptionCancellation).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('applies a fresh activation over a lapsed row that still stores its old ref', async () => {
    const DAY = 24 * 3600 * 1000;
    const g = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_old', paymentProvider: 'google' });
    g.subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      providerSubscriptionRef: 'tok_old',
      identifier: 'order_old',
      gracePeriodEnd: new Date(Date.now() - DAY),
      pendingTier: 'TEAM',
    });
    g.paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() - DAY));
    g.capability.fetchSubscriptionState.mockResolvedValue(null);

    await expect(
      g.service.applyEvent(
        'google',
        activated(
          { customerRef: 'tok_new', orgIdHint: 'org-1' },
          { providerSubscriptionRef: 'tok_new', identifier: 'order_new' }
        )
      )
    ).resolves.toEqual({ ok: true });
    expect(g.subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'tok_new', 'google');
    expect(g.paymentEventRepository.setGracePeriod).toHaveBeenCalledWith('tok_new', 'google', null);
    expect(g.subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(g.subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      'order_new',
      'tok_new',
      pricing.TEAM.channel,
      'TEAM',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'google',
      expect.objectContaining({ providerSubscriptionRef: 'tok_new' })
    );
  });

  it('applies a fresh activation for a new ref over a lapsed row on the same customer', async () => {
    const DAY = 24 * 3600 * 1000;
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_old',
      identifier: 'old',
      gracePeriodEnd: new Date(Date.now() - DAY),
      cancelAt: null,
    });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'sub_new', identifier: 'new', tier: 'PRO' })
    );

    await expect(
      service.applyEvent(
        'stripe',
        activated({}, { providerSubscriptionRef: 'sub_new', identifier: 'new', tier: 'PRO' })
      )
    ).resolves.toEqual({ ok: true });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      'new',
      'cus_1',
      pricing.PRO.channel,
      'PRO',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'stripe',
      expect.objectContaining({ providerSubscriptionRef: 'sub_new' })
    );
  });

  it('applies a vendor-asserted Google token rotation over the live row it supersedes', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'google' }), {
      paymentId: 'token_old',
      paymentProvider: 'google',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      providerSubscriptionRef: 'token_old',
      identifier: 'order_old',
      cancelAt: null,
    });

    await expect(
      service.applyEvent(
        'google',
        activated(
          {
            customerRef: 'token_new',
            orgIdHint: 'org-1',
            previousCustomerRef: 'token_old',
          },
          { providerSubscriptionRef: 'token_new', identifier: 'order_new', tier: 'PRO' }
        )
      )
    ).resolves.toEqual({ ok: true });
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'token_new', 'google');
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      'order_new',
      'token_new',
      pricing.PRO.channel,
      'PRO',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'google',
      expect.objectContaining({ providerSubscriptionRef: 'token_new' })
    );
  });

  it('treats a legacy row identifier as the stored ref for a vendor-asserted rotation', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'google' }), {
      paymentId: 'token_old',
      paymentProvider: 'google',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      providerSubscriptionRef: null,
      identifier: 'token_old',
      cancelAt: null,
    });

    await expect(
      service.applyEvent(
        'google',
        activated(
          {
            customerRef: 'token_new',
            orgIdHint: 'org-1',
            previousCustomerRef: 'token_old',
          },
          { providerSubscriptionRef: 'token_new', identifier: 'token_new' }
        )
      )
    ).resolves.toEqual({ ok: true });
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'token_new', 'google');
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      expect.anything(),
      'token_new',
      'token_new',
      expect.anything(),
      'TEAM',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'google',
      expect.objectContaining({ providerSubscriptionRef: 'token_new' })
    );
  });

  it('still applies an activation that matches the live subscription ref', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_1',
      identifier: 'u1',
      cancelAt: null,
    });

    await service.applyEvent('stripe', activated());

    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('still applies an update that matches the live subscription ref', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_1',
      identifier: 'u1',
      cancelAt: null,
    });

    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }));

    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('applies an update over a manual grant but still ignores that checkout’s later teardown', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'manual',
      providerSubscriptionRef: null,
      identifier: 'grant1',
      cancelAt: null,
      pendingTier: null,
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await service.applyEvent(
      'stripe',
      activated(
        { type: 'subscription.updated' },
        { providerSubscriptionRef: 'sub_B', identifier: 'B' },
      ),
    );

    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();

    expect(
      await service.applyEvent('stripe', {
        type: 'subscription.canceled',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_B',
        identifier: 'B',
      }),
    ).toEqual({ ok: false });
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('falls back to the app purchase id for legacy rows without a stored ref', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: null,
      identifier: 'B',
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    expect(
      await service.applyEvent('stripe', {
        type: 'subscription.canceled',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_A',
        identifier: 'A',
      })
    ).toEqual({ ok: false });
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();

    await service.applyEvent('stripe', {
      type: 'subscription.canceled',
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
    });
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    warn.mockRestore();
  });

  it('ignores a delayed sale for the old subscription instead of committing the live row’s pending tier', async () => {
    const { service, subscriptionService, capability, trackService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_B',
      identifier: 'B',
      subscriptionTier: 'TEAM',
      pendingTier: 'PRO',
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const paid = {
      type: 'payment.succeeded' as const,
      customerRef: 'cus_1',
      amountCents: 2900,
      currency: 'usd',
      isAddon: false,
      providerSubscriptionRef: 'sub_A',
      subscriptionStatus: 'active' as const,
      userIdHint: 'user-1',
      trackingRef: 'track-1',
    };
    expect(await service.applyEvent('stripe', paid)).toEqual({ ok: false });
    expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    expect(capability.commitPendingTier).not.toHaveBeenCalled();
    expect(trackService.track).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });
});

describe('applyEvent — delayed failure for a replaced subscription (KAN-2320)', () => {
  const liveB = {
    provider: 'stripe',
    providerSubscriptionRef: 'sub_B',
    identifier: 'B',
    subscriptionTier: 'TEAM',
    pendingTier: null,
  };

  it('ignores a delayed invoice.payment_failed for A while live B uses the same customer', async () => {
    const { service, subscriptionService, capability, paymentEventRepository, notificationService } = build();
    subscriptionService.getSubscription.mockResolvedValue(liveB);
    // The delayed event's own subscription A is still past_due at the vendor.
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'past_due', providerSubscriptionRef: 'sub_A' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    expect(
      await service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_A',
        isAddon: false,
      })
    ).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(paymentEventRepository.getGracePeriod).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(subscriptionService.endTrial).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('ignores a delayed subscription.past_due for A while live B uses the same customer', async () => {
    const { service, subscriptionService, capability, paymentEventRepository, notificationService } = build();
    subscriptionService.getSubscription.mockResolvedValue(liveB);
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'past_due', providerSubscriptionRef: 'sub_A' })
    );
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    expect(
      await service.applyEvent('stripe', {
        type: 'subscription.past_due',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_A',
      })
    ).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(paymentEventRepository.getGracePeriod).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(subscriptionService.endTrial).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale[\s\S]*sub_A[\s\S]*sub_B/));
    warn.mockRestore();
  });

  it('still enters grace on a failure that matches the live subscription ref', async () => {
    const { service, subscriptionService, capability, paymentEventRepository, notificationService } = build();
    subscriptionService.getSubscription.mockResolvedValue(liveB);
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'past_due', providerSubscriptionRef: 'sub_B' })
    );

    expect(
      await service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_B',
        isAddon: false,
      })
    ).toEqual({ ok: true, grace: true });
    expect(paymentEventRepository.setGracePeriod).toHaveBeenCalledWith(
      'cus_1',
      'stripe',
      expect.any(Date)
    );
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', category: 'budget' })
    );
  });
});

describe('upcoming payment reminders', () => {
  it('emails active owners once with the trial amount, date, plan, and billing link', async () => {
    const { service, subscriptionService, notificationService, organizationService } = build();
    subscriptionService.getSubscription.mockResolvedValue(reminderSubscription());
    await expect(service.applyEvent('stripe', upcoming())).resolves.toEqual({ ok: true, reminded: true });
    expect(organizationService.getTeam).toHaveBeenCalledWith('org-1');
    expect(notificationService.notify).toHaveBeenCalledWith({
      orgId: 'org-1',
      category: 'budget',
      title: 'Your Postmill trial ends on January 15, 2030',
      message: 'Your free trial will end on January 15, 2030, with a charge of $29.00 for the TEAM plan. Change or cancel your plan: https://app/billing',
      link: 'https://app/billing',
      channels: { email: true, push: false, inApp: false, comms: false },
      override: true,
      targetUserIds: ['owner-1'],
    });
    await service.applyEvent('stripe', upcoming());
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when no active owner is available so a later run can send', async () => {
    const { service, subscriptionService, notificationService, organizationService, paymentEventRepository } =
      build();
    subscriptionService.getSubscription.mockResolvedValue(reminderSubscription());
    organizationService.getTeam.mockResolvedValueOnce({
      users: [
        {
          disabled: true,
          roleRef: { key: 'owner' },
          user: { id: 'owner-1', activated: true },
        },
        {
          disabled: false,
          roleRef: { key: 'member' },
          user: { id: 'member-1', activated: true },
        },
      ],
    });

    await expect(service.applyEvent('stripe', upcoming())).resolves.toEqual({
      ok: true,
      reminded: false,
    });
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).toHaveBeenCalledWith(
      'reminder:stripe:db_sub_1:trial_end:2030-01-15T00:00:00.000Z',
    );

    // The next delivery (the default team has an active owner) sends once.
    await expect(service.applyEvent('stripe', upcoming())).resolves.toEqual({
      ok: true,
      reminded: true,
    });
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
  });

  it('reminds for yearly renewal but not monthly renewal, cancellation, or disabled billing', async () => {
    const annual = build();
    annual.subscriptionService.getSubscription.mockResolvedValue(
      reminderSubscription({ period: 'YEARLY', trialEndsAt: null }),
    );
    await expect(
      annual.service.applyEvent(
        'stripe',
        upcoming({ kind: 'renewal', period: 'YEARLY', amountCents: 29000 }),
      ),
    ).resolves.toEqual({ ok: true, reminded: true });
    expect(annual.notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Your Postmill plan renews on January 15, 2030',
        message: expect.stringContaining('$290.00'),
      }),
    );

    const monthly = build();
    monthly.subscriptionService.getSubscription.mockResolvedValue(reminderSubscription());
    await monthly.service.applyEvent('stripe', upcoming({ kind: 'renewal' }));
    expect(monthly.notificationService.notify).not.toHaveBeenCalled();

    const cancelled = build();
    cancelled.subscriptionService.getSubscription.mockResolvedValue(
      reminderSubscription({ cancelAt: new Date('2029-12-01T00:00:00.000Z') }),
    );
    await cancelled.service.applyEvent('stripe', upcoming());
    expect(cancelled.notificationService.notify).not.toHaveBeenCalled();

    const disabled = build();
    disabled.subscriptionService.getSubscription.mockResolvedValue(reminderSubscription());
    disabled.config.billingEnabled.mockReturnValue(false);
    await disabled.service.applyEvent('stripe', upcoming());
    expect(disabled.notificationService.notify).not.toHaveBeenCalled();
  });

  it('suppresses a renewal event for the trial charge and releases failed sends for retry', async () => {
    const trialCharge = build();
    trialCharge.subscriptionService.getSubscription.mockResolvedValue(
      reminderSubscription({ period: 'YEARLY', trialEndsAt: new Date('2030-01-15T00:00:00.000Z') }),
    );
    await trialCharge.service.applyEvent('stripe', upcoming({ kind: 'renewal', period: 'YEARLY' }));
    expect(trialCharge.notificationService.notify).not.toHaveBeenCalled();

    const retry = build();
    retry.subscriptionService.getSubscription.mockResolvedValue(reminderSubscription());
    retry.notificationService.notify.mockRejectedValueOnce(new Error('mail down'));
    await expect(retry.service.applyEvent('stripe', upcoming())).rejects.toThrow('mail down');
    expect(retry.paymentEventRepository.release).toHaveBeenCalledWith(
      'reminder:stripe:db_sub_1:trial_end:2030-01-15T00:00:00.000Z',
    );
    await retry.service.applyEvent('stripe', upcoming());
    expect(retry.notificationService.notify).toHaveBeenCalledTimes(2);
  });
});

describe('upcoming payment reminder sweep', () => {
  it('passes only the customer reference to a swept provider\'s live-state lookup', async () => {
    const capability = fakeCapability({ name: 'paypal' });
    capability.fetchSubscriptionState.mockResolvedValue(null);
    const f = build(capability, { paymentId: 'I-1', paymentProvider: 'paypal' });
    f.subscriptionService.findReminderCandidates.mockResolvedValue([
      {
        ...reminderSubscription({ provider: 'paypal' }),
        organization: {
          id: 'org-1',
          paymentId: 'I-1',
          paymentProvider: 'paypal',
          isTrailing: false,
        },
      },
    ]);

    await f.service.sendUpcomingReminders(new Date('2030-01-12T00:00:00.000Z'));

    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({ customerRef: 'I-1' });
  });

  it('checks candidates beyond the 200-row page cap', async () => {
    const capability = fakeCapability({ name: 'paypal' });
    capability.fetchSubscriptionState.mockResolvedValue(
      state({
        currentPeriodEnd: new Date('2030-02-12T00:00:00.000Z'),
        trialEndsAt: null,
      }),
    );
    const f = build(capability, { paymentId: 'I-1', paymentProvider: 'paypal' });
    const candidates = Array.from({ length: 201 }, (_, index) => ({
      ...reminderSubscription({
        id: `sub-${index.toString().padStart(3, '0')}`,
        provider: 'paypal',
      }),
      organization: { id: 'org-1', paymentId: 'I-1', paymentProvider: 'paypal', isTrailing: false },
    }));
    f.subscriptionService.findReminderCandidates.mockImplementation(
      async (_now, _trialBefore, _renewalBefore, _limit, afterId?: string) => {
        if (!afterId) return candidates.slice(0, 200);
        if (afterId === candidates[199].id) return candidates.slice(200);
        return [];
      },
    );

    await expect(
      f.service.sendUpcomingReminders(new Date('2030-01-12T00:00:00.000Z')),
    ).resolves.toEqual({ checked: 201, synced: 0, reminded: 0, failed: 0 });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledTimes(201);
    expect(f.subscriptionService.findReminderCandidates).toHaveBeenCalledTimes(2);
    expect(f.subscriptionService.findReminderCandidates).toHaveBeenLastCalledWith(
      new Date('2030-01-12T00:00:00.000Z'),
      new Date('2030-01-15T00:00:00.000Z'),
      new Date('2030-01-19T00:00:00.000Z'),
      200,
      candidates[199].id,
    );
  });

  it('refreshes live state and sends a provider-normalized trial reminder', async () => {
    const capability = fakeCapability({ name: 'paypal' });
    const now = new Date('2030-01-12T00:00:00.000Z');
    const chargeDate = new Date('2030-01-15T00:00:00.000Z');
    const liveState = state({
      period: 'MONTHLY',
      status: 'trialing',
      isTrialing: true,
      trialEndsAt: chargeDate,
      currentPeriodEnd: chargeDate,
      upcomingAmountCents: 4900,
      upcomingCurrency: 'usd',
    });
    capability.fetchSubscriptionState.mockResolvedValue(liveState);
    const f = build(capability, { paymentId: 'I-1', paymentProvider: 'paypal' });
    const candidate = {
      ...reminderSubscription({ provider: 'paypal', currentPeriodEnd: chargeDate }),
      organization: { id: 'org-1', paymentId: 'I-1', paymentProvider: 'paypal', isTrailing: true },
    };
    f.subscriptionService.findReminderCandidates.mockResolvedValue([candidate]);
    f.subscriptionService.getSubscription.mockResolvedValue(candidate);
    await expect(f.service.sendUpcomingReminders(now)).resolves.toEqual({
      checked: 1,
      synced: 0,
      reminded: 1,
      failed: 0,
    });
    expect(f.subscriptionService.updateSchedule).toHaveBeenCalledWith('org-1', {
      trialEndsAt: chargeDate,
      currentPeriodEnd: chargeDate,
    });
    expect(f.notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('$49.00') }),
    );
  });

  it('does nothing with billing disabled', async () => {
    const f = build();
    f.config.billingEnabled.mockReturnValue(false);
    await expect(f.service.sendUpcomingReminders()).resolves.toEqual({
      checked: 0,
      synced: 0,
      reminded: 0,
      failed: 0,
    });
    expect(f.subscriptionService.findReminderCandidates).not.toHaveBeenCalled();
    expect(f.notificationService.notify).not.toHaveBeenCalled();
  });

  it('backfills missing schedules and stamps the check even when live state is unavailable', async () => {
    const now = new Date('2030-01-12T00:00:00.000Z');
    const liveState = state({
      period: 'MONTHLY',
      status: 'active',
      trialEndsAt: null,
      currentPeriodEnd: new Date('2030-02-12T00:00:00.000Z'),
    });

    const synced = build(fakeCapability({ name: 'paypal' }), { paymentId: 'I-1', paymentProvider: 'paypal' });
    synced.capability.fetchSubscriptionState.mockResolvedValue(liveState);
    synced.subscriptionService.findSubscriptionsMissingSchedule.mockResolvedValue([
      {
        ...reminderSubscription({ provider: 'paypal', organizationId: 'org-1' }),
        organization: { id: 'org-1', paymentId: 'I-1', paymentProvider: 'paypal', isTrailing: false },
      },
    ]);
    await expect(synced.service.sendUpcomingReminders(now)).resolves.toEqual({
      checked: 0,
      synced: 1,
      reminded: 0,
      failed: 0,
    });
    expect(synced.subscriptionService.markScheduleChecked).toHaveBeenCalledWith('org-1', now);
    expect(synced.subscriptionService.updateSchedule).toHaveBeenCalledWith('org-1', {
      trialEndsAt: null,
      currentPeriodEnd: new Date('2030-02-12T00:00:00.000Z'),
    });

    // A row with no live provider state still counts as checked, so it is
    // skipped for the recheck window instead of pinning the capped query.
    const stuck = build(fakeCapability({ name: 'paypal' }), { paymentId: 'I-2', paymentProvider: 'paypal' });
    stuck.capability.fetchSubscriptionState.mockResolvedValue(null);
    stuck.subscriptionService.findSubscriptionsMissingSchedule.mockResolvedValue([
      {
        ...reminderSubscription({ provider: 'paypal', organizationId: 'org-2' }),
        organization: { id: 'org-2', paymentId: 'I-2', paymentProvider: 'paypal', isTrailing: false },
      },
    ]);
    await expect(stuck.service.sendUpcomingReminders(now)).resolves.toEqual({
      checked: 0,
      synced: 0,
      reminded: 0,
      failed: 0,
    });
    expect(stuck.subscriptionService.markScheduleChecked).toHaveBeenCalledWith('org-2', now);
    expect(stuck.subscriptionService.updateSchedule).not.toHaveBeenCalled();
  });
});

describe('applyEvent — stale subscription snapshots (F5/I3)', () => {
  const updated = (stateOverrides: Record<string, any> = {}) =>
    activated({ type: 'subscription.updated' }, stateOverrides);

  it('does not recreate a canceled subscription from a delayed active update', async () => {
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'canceled' }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.applyEvent('stripe', updated())).toEqual({ ok: false });
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_1',
    });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale snapshot[\s\S]*recreating paid access/));
    warn.mockRestore();
  });

  it('ignores an update with no live row when the vendor can no longer find the subscription', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(null);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.applyEvent('stripe', updated())).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('leaves an update with no live row unapplied and retryable when the live lookup fails', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockRejectedValue(new Error('stripe down'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(service.applyEvent('stripe', updated())).rejects.toThrow('stripe down');
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('leaves a created event with no live row unapplied when the live lookup fails', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockRejectedValue(new Error('stripe down'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(service.applyEvent('stripe', activated())).rejects.toThrow('stripe down');
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('verifyNativePurchase rejects and writes no row when the live lookup throws', async () => {
    const native = fakeCapability({ name: 'apple', capabilities: { ...fakeCapability().capabilities, checkoutMode: 'native' }, verifyPurchase: vi.fn() });
    const { service, capability, subscriptionService, org } = build(native, { paymentId: null, paymentProvider: null });
    capability.verifyPurchase.mockResolvedValue([activated({ customerRef: 'otx_1', orgIdHint: 'org-1' })]);
    capability.fetchSubscriptionState.mockRejectedValue(new Error('app store down'));
    subscriptionService.getSubscription.mockResolvedValue(null);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(service.verifyNativePurchase(org as any, 'apple', { jws: 'x' })).rejects.toThrow('app store down');
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rebuilds an update from the authoritative live state, not the stale snapshot', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ tier: 'PRO', identifier: 'live-id' })
    );
    await service.applyEvent('stripe', updated({ tier: 'AGENCY', identifier: 'stale-id', cancelAt: new Date(Date.now() + 86400000) }));
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      'live-id',
      'cus_1',
      pricing.PRO.channel,
      'PRO',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'stripe',
      { trialEndsAt: null, currentPeriodEnd: null, providerSubscriptionRef: 'sub_1' }
    );
  });

  it('answers 500 when the live lookup fails, so the redelivery applies the update once', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_retry',
      eventType: 'customer.subscription.updated',
      events: [updated()],
    });
    capability.fetchSubscriptionState.mockRejectedValueOnce(new Error('stripe down'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({
      status: 500,
    });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    expect(paymentEventRepository.release).toHaveBeenCalledWith('evt_retry', expect.any(Date));
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();

    capability.fetchSubscriptionState.mockResolvedValue(state());
    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({
      ok: true,
    });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith(
      'evt_retry',
      expect.any(Date)
    );

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).resolves.toEqual({
      ok: true,
    });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('re-subscribes a torn-down org from the new subscription the vendor reports active', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ identifier: 'live-id', providerSubscriptionRef: 'sub_2' })
    );

    await service.applyEvent('stripe', updated({ providerSubscriptionRef: 'sub_2' }));

    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_2',
    });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      'live-id',
      'cus_1',
      pricing.TEAM.channel,
      'TEAM',
      'MONTHLY',
      null,
      undefined,
      'org-1',
      'stripe',
      { trialEndsAt: null, currentPeriodEnd: null, providerSubscriptionRef: 'sub_2' }
    );
  });

  it('keeps a live local subscription on the snapshot path without an extra vendor call', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    await service.applyEvent('stripe', updated());
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });

  it('never lets a provider without a live-state hook recreate a torn-down row from an update', async () => {
    const cap = fakeCapability({ name: 'paypal', fetchSubscriptionState: undefined });
    const { service, subscriptionService } = build(cap, { paymentId: 'I-1', paymentProvider: 'paypal' });
    subscriptionService.getSubscription.mockResolvedValue(null);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.applyEvent('paypal', activated({ type: 'subscription.updated', customerRef: 'I-1' }))).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects a resurrected created event when the vendor reports it canceled', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'canceled' }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.applyEvent('stripe', activated())).toEqual({ ok: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('still processes a first activation when the vendor cannot confirm it yet', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(null);
    await service.applyEvent('stripe', activated());
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
  });
});

describe('createOrUpdateAddon concurrency', () => {
  it('serializes concurrent first purchases for one organization and add-on type', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
    let active = 0;
    let maxActive = 0;
    capability.upsertAddon.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      active--;
    });

    await Promise.all([
      service.createOrUpdateAddon('org-1', 'storage', 1),
      service.createOrUpdateAddon('org-1', 'storage', 1),
    ]);

    expect(maxActive).toBe(1);
    expect(capability.upsertAddon).toHaveBeenCalledTimes(2);
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledTimes(2);
    expect(lockState.held.size).toBe(0);
  });

  it('serializes locally when the distributed lock always grants (no REDIS_URL)', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
    const acquire = vi.mocked(acquireLockWithOwner);
    const original = acquire.getMockImplementation();
    acquire.mockImplementation(async (key: string) => key);
    try {
      let active = 0;
      let maxActive = 0;
      capability.upsertAddon.mockImplementation(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        active--;
      });

      await Promise.all([
        service.createOrUpdateAddon('org-1', 'storage', 1),
        service.createOrUpdateAddon('org-1', 'storage', 1),
      ]);

      expect(maxActive).toBe(1);
    } finally {
      acquire.mockImplementation(original!);
    }
  });

  it('rejects without a vendor call when the lock cannot be acquired in the bounded wait', async () => {
    vi.useFakeTimers();
    try {
      const { service, capability } = build();
      lockState.held.set('billing:addon:org-1:storage', 'another-owner');
      const pending = service.createOrUpdateAddon('org-1', 'storage', 1);
      const assertion = expect(pending).rejects.toThrow('already in progress');
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
      expect(capability.upsertAddon).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renews the lease so a purchase paused past the TTL keeps another replica out', async () => {
    vi.useFakeTimers();
    const acquire = vi.mocked(acquireLockWithOwner);
    const renew = vi.mocked(renewLock);
    const release = vi.mocked(releaseLock);
    const acquired = acquire.getMockImplementation();
    const renewed = renew.getMockImplementation();
    const released = release.getMockImplementation();
    const owners = new Map<string, string>();
    const expiries = new Map<string, number>();
    acquire.mockImplementation(async (key: string, ttlSec = 120) => {
      if ((expiries.get(key) ?? 0) > Date.now()) return null;
      const token = `owner-${owners.size + 1}`;
      owners.set(key, token);
      expiries.set(key, Date.now() + ttlSec * 1000);
      return token;
    });
    renew.mockImplementation(async (key: string, owner: string, ttlSec = 120) => {
      if (owners.get(key) !== owner) return false;
      expiries.set(key, Date.now() + ttlSec * 1000);
      return true;
    });
    release.mockImplementation(async (key: string, owner: string) => {
      if (owners.get(key) === owner) {
        owners.delete(key);
        expiries.delete(key);
      }
    });
    try {
      const first = build();
      const second = build();
      first.subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
      second.subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
      let releasePurchase!: () => void;
      let purchaseStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        purchaseStarted = resolve;
      });
      first.capability.upsertAddon.mockImplementation(async () => {
        purchaseStarted();
        await new Promise<void>((resolve) => {
          releasePurchase = resolve;
        });
      });

      const firstRun = first.service.createOrUpdateAddon('org-1', 'storage', 1);
      await started;
      // The first purchase is paused beyond the lock's original 120s TTL.
      await vi.advanceTimersByTimeAsync(125_000);
      expect(renew).toHaveBeenCalled();

      const secondRun = second.service.createOrUpdateAddon('org-1', 'storage', 1);
      const rejected = expect(secondRun).rejects.toThrow('already in progress');
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
      expect(second.capability.upsertAddon).not.toHaveBeenCalled();
      expect(first.capability.upsertAddon).toHaveBeenCalledTimes(1);

      releasePurchase();
      await firstRun;
      expect(owners.size).toBe(0);
    } finally {
      acquire.mockImplementation(acquired!);
      renew.mockImplementation(renewed!);
      release.mockImplementation(released!);
      vi.useRealTimers();
    }
  });

  it('fences the local write-through when the lease is lost after the vendor call', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
    const renew = vi.mocked(renewLock);
    const original = renew.getMockImplementation();
    renew
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    try {
      await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toThrow(
        'lost its lock',
      );
      expect(capability.upsertAddon).toHaveBeenCalledTimes(1);
      expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
      expect(lockState.held.size).toBe(0);
    } finally {
      renew.mockImplementation(original!);
    }
  });

  it('fences the local quantity write when the lease is lost during the add-on quantity read', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
    const renew = vi.mocked(renewLock);
    const original = renew.getMockImplementation();
    let leaseLost = false;
    capability.listAddonQuantities.mockImplementation(async () => {
      // Another replica takes the expired lease while the vendor read is in flight.
      leaseLost = true;
      return { storage: 2 };
    });
    renew.mockImplementation(async () => !leaseLost);
    try {
      await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('lost its lock'),
      });
      expect(capability.listAddonQuantities).toHaveBeenCalledTimes(1);
      expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
      expect(lockState.held.size).toBe(0);
    } finally {
      renew.mockImplementation(original!);
    }
  });

  it('fences the local quantity write when the lease is lost during a cancel resync read', async () => {
    const { service, capability, subscriptionService } = build();
    const renew = vi.mocked(renewLock);
    const original = renew.getMockImplementation();
    let leaseLost = false;
    capability.listAddonQuantities.mockImplementation(async () => {
      leaseLost = true;
      return { storage: 0 };
    });
    renew.mockImplementation(async () => !leaseLost);
    try {
      await expect(service.cancelAddon('org-1', 'storage')).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('lost its lock'),
      });
      expect(capability.cancelAddon).toHaveBeenCalledTimes(1);
      expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
      expect(lockState.held.size).toBe(0);
    } finally {
      renew.mockImplementation(original!);
    }
  });

  it('fences the customer binding write when the lease is lost during ensureCustomer', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), {
      paymentId: null,
      paymentProvider: null,
    });
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe', isLifetime: false });
    const renew = vi.mocked(renewLock);
    const original = renew.getMockImplementation();
    let leaseLost = false;
    capability.ensureCustomer.mockImplementation(async () => {
      leaseLost = true;
      return 'cus_new';
    });
    renew.mockImplementation(async () => !leaseLost);
    try {
      await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('lost its lock'),
      });
      expect(capability.ensureCustomer).toHaveBeenCalledTimes(1);
      expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
      expect(capability.upsertAddon).not.toHaveBeenCalled();
      expect(lockState.held.size).toBe(0);
    } finally {
      renew.mockImplementation(original!);
    }
  });
});

describe('applyEvent — org resolution by hint', () => {
  it('binds an unbound org from orgIdHint on first activation', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'paypal' }), { paymentId: null, paymentProvider: null });
    await service.applyEvent('paypal', activated({ customerRef: 'I-1', orgIdHint: 'org-1' }));
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'I-1', 'paypal');
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(expect.anything(), 'u1', 'I-1', expect.anything(), 'TEAM', 'MONTHLY', null, undefined, 'org-1', 'paypal', expect.anything());
  });

  it('re-points a rotated Google purchase token only when the vendor asserts the link (previousCustomerRef)', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'google' }), { paymentId: 'token_old', paymentProvider: 'google' });
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'google' });
    // Same org id in the hint, but no link to the org's current token: a stranger's purchase — ignored.
    expect(await service.applyEvent('google', activated({ customerRef: 'token_attacker', orgIdHint: 'org-1' }))).toEqual({ ok: false });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    await service.applyEvent('google', activated({ customerRef: 'token_new', orgIdHint: 'org-1', previousCustomerRef: 'token_old' }));
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'token_new', 'google');
  });

  it('a lapsed native subscriber re-binds freely on a fresh purchase (no live row ⇒ stale binding)', async () => {
    // Google: full expiry deleted the row; the org still carries the dead token.
    const g = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_dead', paymentProvider: 'google' });
    g.subscriptionService.getSubscription.mockResolvedValue(null);
    await g.service.applyEvent('google', activated({ customerRef: 'tok_fresh', orgIdHint: 'org-1' }));
    expect(g.subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'tok_fresh', 'google');
    expect(g.subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();
    // Apple: resubscribing from another Apple ID yields a new originalTransactionId with no link.
    const a = build(fakeCapability({ name: 'apple' }), { paymentId: 'otx_dead', paymentProvider: 'apple' });
    a.subscriptionService.getSubscription.mockResolvedValue(null);
    await a.service.applyEvent('apple', activated({ customerRef: 'otx_new', orgIdHint: 'org-1' }));
    expect(a.subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'otx_new', 'apple');
    // …but an org with a LIVE subscription on this provider is still protected.
    const live = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_live', paymentProvider: 'google' });
    live.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google' });
    expect(await live.service.applyEvent('google', activated({ customerRef: 'tok_attacker', orgIdHint: 'org-1' }))).toEqual({ ok: false });
    expect(live.subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('a zombie row (lapsed grace, or a missed teardown past cancelAt) no longer blocks a fresh purchase — and the re-bind resets the stale grace/downgrade', async () => {
    const DAY = 24 * 3600 * 1000;
    const graceLapsed = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_zombie', paymentProvider: 'google' });
    graceLapsed.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google', gracePeriodEnd: new Date(Date.now() - DAY) });
    graceLapsed.paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() - DAY));
    // A re-bind is a fresh purchase on a new ref, not a replayed update: it clears the lapsed
    // marker even when the store's live lookup finds nothing.
    graceLapsed.capability.fetchSubscriptionState.mockResolvedValue(null);
    await graceLapsed.service.applyEvent('google', activated({ customerRef: 'tok_fresh', orgIdHint: 'org-1' }));
    expect(graceLapsed.subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'tok_fresh', 'google');
    expect(graceLapsed.paymentEventRepository.setGracePeriod).toHaveBeenCalledWith('tok_fresh', 'google', null);
    expect(graceLapsed.capability.fetchSubscriptionState).toHaveBeenCalledTimes(1);
    expect(graceLapsed.subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(graceLapsed.subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();

    const cancelPassed = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_zombie', paymentProvider: 'google' });
    cancelPassed.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google', cancelAt: new Date(Date.now() - 2 * DAY) });
    await cancelPassed.service.applyEvent('google', activated({ customerRef: 'tok_fresh', orgIdHint: 'org-1' }));
    expect(cancelPassed.subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'tok_fresh', 'google');

    // …while a genuinely live row (grace or scheduled end still ahead) keeps the guard.
    for (const live of [{ gracePeriodEnd: new Date(Date.now() + DAY) }, { cancelAt: new Date(Date.now() + DAY) }]) {
      const b = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_live', paymentProvider: 'google' });
      b.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google', ...live });
      expect(await b.service.applyEvent('google', activated({ customerRef: 'tok_attacker', orgIdHint: 'org-1' }))).toEqual({ ok: false });
      expect(b.subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    }

    // An adapter that echoes pendingTier === tier means "nothing pending": the zombie's old downgrade is still cleared.
    const echoed = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_zombie', paymentProvider: 'google' });
    echoed.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google', gracePeriodEnd: new Date(Date.now() - DAY) });
    await echoed.service.applyEvent('google', activated({ customerRef: 'tok_fresh', orgIdHint: 'org-1' }, { pendingTier: 'TEAM' }));
    expect(echoed.subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(echoed.subscriptionService.setPendingTier).not.toHaveBeenCalled();

    // An unpaid (incomplete) activation re-binds the ref but never revives the zombie's entitlement.
    const incomplete = build(fakeCapability({ name: 'google' }), { paymentId: 'tok_zombie', paymentProvider: 'google' });
    incomplete.subscriptionService.getSubscription.mockResolvedValue({ provider: 'google', gracePeriodEnd: new Date(Date.now() - DAY) });
    expect(await incomplete.service.applyEvent('google', activated({ customerRef: 'tok_fresh', orgIdHint: 'org-1' }, { status: 'incomplete' }))).toEqual({ ok: false });
    expect(incomplete.paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(incomplete.subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('a hint never re-binds an org already bound to another provider, even before its first subscription row', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'paypal' }), { paymentId: 'cus_1', paymentProvider: 'stripe' });
    subscriptionService.getSubscription.mockResolvedValue(null);
    expect(await service.applyEvent('paypal', activated({ customerRef: 'I-1', orgIdHint: 'org-1' }))).toEqual({ ok: false });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('hints are honoured on activation only — a cancel or past-due event for an unknown ref no-ops', async () => {
    const { service, subscriptionService, paymentEventRepository } = build(fakeCapability({ name: 'google' }), { paymentId: 'token_new', paymentProvider: 'google' });
    await service.applyEvent('google', { type: 'subscription.canceled', customerRef: 'token_old', orgIdHint: 'org-1' });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('token_old', 'google');
    await service.applyEvent('google', { type: 'subscription.past_due', customerRef: 'token_old', orgIdHint: 'org-1', providerSubscriptionRef: 'token_old' });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('never lets a hint steal an org billed by another provider', async () => {
    const { service, subscriptionService } = build(fakeCapability({ name: 'apple' }), { paymentId: 'cus_1', paymentProvider: 'stripe' });
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.applyEvent('apple', activated({ customerRef: 'otx_1', orgIdHint: 'org-1' }))).toEqual({ ok: false });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
    // The locked rule is a deliberate product decision: the log names both providers and the operator escape hatch.
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/locked to stripe[\s\S]*through apple[\s\S]*Organization\.paymentProvider/));
    warn.mockRestore();
  });

  it('ignores a hint for an unknown org', async () => {
    const { service, subscriptionService } = build();
    expect(await service.applyEvent('stripe', activated({ customerRef: 'cus_x', orgIdHint: 'org-nope' }))).toEqual({ ok: false });
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });
});

describe('dunning grace (F5)', () => {
  it('updated with status active/trialing clears the grace marker once the live subscription is paid', async () => {
    for (const status of ['active', 'trialing'] as const) {
      const { service, capability, subscriptionService, paymentEventRepository } = build();
      subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
      paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() + 3600_000));
      capability.fetchSubscriptionState.mockResolvedValue(state({ status }));
      await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { status }));
      expect(capability.fetchSubscriptionState).toHaveBeenCalledTimes(1);
      expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
      });
      expect(paymentEventRepository.setGracePeriod).toHaveBeenCalledWith('cus_1', 'stripe', null);
    }
  });

  it('leaves an open grace window when a late active update disagrees with the live past_due subscription', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() + 3600_000));
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { status: 'active' }));
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'cus_1',
      providerSubscriptionRef: 'sub_1',
    });
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('does not consult the vendor when there is no grace marker to clear', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    await service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { status: 'active' }));
    expect(paymentEventRepository.getGracePeriod).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('keeps the event retryable when the live lookup fails instead of clearing grace unverified', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({ provider: 'stripe' });
    paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() + 3600_000));
    capability.fetchSubscriptionState.mockRejectedValue(new Error('api down'));
    await expect(
      service.applyEvent('stripe', activated({ type: 'subscription.updated' }, { status: 'active' }))
    ).rejects.toThrow('api down');
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('a suspended PayPal subscription that is re-activated clears its grace marker', async () => {
    const { service, capability, paymentEventRepository } = build(
      fakeCapability({ name: 'paypal' }),
      { paymentId: 'I-1', paymentProvider: 'paypal' }
    );
    // Suspension opens the window…
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'past_due', providerSubscriptionRef: 'I-1' })
    );
    await service.applyEvent('paypal', {
      type: 'subscription.past_due',
      customerRef: 'I-1',
      providerSubscriptionRef: 'I-1',
    });
    expect(paymentEventRepository.setGracePeriod).toHaveBeenCalledWith(
      'I-1',
      'paypal',
      expect.any(Date)
    );

    // …and RE-ACTIVATED arrives as `subscription.updated` for the bound ref.
    paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() + 3600_000));
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'active', providerSubscriptionRef: 'I-1' })
    );
    await service.applyEvent('paypal', {
      type: 'subscription.updated',
      customerRef: 'I-1',
      state: state({ status: 'active', providerSubscriptionRef: 'I-1' }),
    });
    expect(paymentEventRepository.setGracePeriod).toHaveBeenLastCalledWith('I-1', 'paypal', null);
  });

  it('an update for a different subscription id never touches the org’s grace marker', async () => {
    const { service, paymentEventRepository } = build(
      fakeCapability({ name: 'paypal' }),
      { paymentId: 'I-1', paymentProvider: 'paypal' }
    );
    expect(
      await service.applyEvent('paypal', {
        type: 'subscription.updated',
        customerRef: 'I-OTHER',
        state: state({ status: 'active', providerSubscriptionRef: 'I-OTHER' }),
      })
    ).toEqual({ ok: false });
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('activated (a brand-new subscription) does not touch the marker', async () => {
    const { service, paymentEventRepository } = build();
    await service.applyEvent('stripe', activated());
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('payment.succeeded clears the marker only when the live status is active/trialing', async () => {
    const paid = (subscriptionStatus: any) => ({ type: 'payment.succeeded' as const, customerRef: 'cus_1', amountCents: 2900, currency: 'usd', isAddon: false, providerSubscriptionRef: 'sub_1', subscriptionStatus });
    const a = build();
    await a.service.applyEvent('stripe', paid('active'));
    expect(a.paymentEventRepository.setGracePeriod).toHaveBeenCalledWith('cus_1', 'stripe', null);
    const b = build();
    await b.service.applyEvent('stripe', paid('past_due'));
    expect(b.paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    const c = build();
    await c.service.applyEvent('stripe', { ...paid('active'), isAddon: true });
    expect(c.paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('opens a 7-day window + notifies when the live subscription is genuinely past_due', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    const result = await service.applyEvent('stripe', { type: 'subscription.past_due', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' });
    expect(result).toEqual({ ok: true, grace: true });
    const [ref, provider, until] = paymentEventRepository.setGracePeriod.mock.calls[0];
    expect(ref).toBe('cus_1');
    expect(provider).toBe('stripe');
    expect(until).toBeInstanceOf(Date);
    expect((until as Date).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1', category: 'budget', link: 'https://app/billing' }));
  });

  it('keeps a failed add-on invoice out of org grace while a failed base invoice opens it', async () => {
    const addon = build();
    addon.capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));

    await expect(
      addon.service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_addon',
        isAddon: true,
      }),
    ).resolves.toEqual({ ok: true });
    expect(addon.paymentEventRepository.getGracePeriod).not.toHaveBeenCalled();
    expect(addon.paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(addon.subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
    expect(addon.notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'budget',
        link: 'https://app/billing',
        message: expect.stringContaining('paid add-on capacity stays active while the payment is retried'),
      }),
    );
    expect(addon.notificationService.notify).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('add-on is off'),
      }),
    );

    const base = build();
    base.capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    await expect(
      base.service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_base',
        isAddon: false,
      }),
    ).resolves.toEqual({ ok: true, grace: true });
    expect(base.paymentEventRepository.setGracePeriod).toHaveBeenCalledWith(
      'cus_1',
      'stripe',
      expect.any(Date),
    );
  });

  it('ignores a delayed past_due snapshot processed after recovery', async () => {
    const { service, capability, paymentEventRepository } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'active' }));
    expect(await service.applyEvent('stripe', { type: 'payment.failed', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toEqual({ ok: true });
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('keeps an existing unexpired window without re-setting it', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    paymentEventRepository.getGracePeriod.mockResolvedValue(new Date(Date.now() + 3600_000));
    expect(await service.applyEvent('stripe', { type: 'subscription.past_due', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toEqual({ ok: true, grace: true });
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('a failed payment after the window lapsed neither extends it nor notifies again', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    const expired = new Date(Date.now() - 24 * 3600 * 1000);
    paymentEventRepository.getGracePeriod.mockResolvedValue(expired);
    expect(
      await service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
      })
    ).toEqual({ ok: true, grace: true });
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('opens a new window when a failure follows a recovery', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due' }));
    let marker: Date | null = null;
    paymentEventRepository.getGracePeriod.mockImplementation(async () => marker);
    paymentEventRepository.setGracePeriod.mockImplementation(async (_ref, _provider, until: Date | null) => {
      marker = until;
    });

    expect(
      await service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
      })
    ).toEqual({ ok: true, grace: true });
    expect(marker).toBeInstanceOf(Date);
    expect(notificationService.notify).toHaveBeenCalledTimes(1);

    await service.applyEvent('stripe', {
      type: 'payment.succeeded',
      customerRef: 'cus_1',
      amountCents: 2900,
      currency: 'usd',
      isAddon: false,
      providerSubscriptionRef: 'sub_1',
      subscriptionStatus: 'active',
    });
    expect(marker).toBeNull();

    expect(
      await service.applyEvent('stripe', {
        type: 'payment.failed',
        customerRef: 'cus_1',
        providerSubscriptionRef: 'sub_1',
      })
    ).toEqual({ ok: true, grace: true });
    expect(marker).toBeInstanceOf(Date);
    expect(notificationService.notify).toHaveBeenCalledTimes(2);
  });

  it('a verification outage stays retryable and opens no window or notification', async () => {
    const { service, capability, paymentEventRepository, notificationService } = build();
    capability.fetchSubscriptionState.mockRejectedValue(new Error('api down'));
    await expect(
      service.applyEvent('stripe', { type: 'payment.failed', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })
    ).rejects.toThrow('api down');
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  it('skips the guard when the event carries no subscription ref to verify', async () => {
    const { service, capability, paymentEventRepository } = build();
    expect(await service.applyEvent('stripe', { type: 'payment.failed', customerRef: 'cus_1' })).toEqual({ ok: true });
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(paymentEventRepository.setGracePeriod).not.toHaveBeenCalled();
  });

  it('providers without a live-state hook enter grace on the vendor’s word', async () => {
    const { service, paymentEventRepository, subscriptionService, org } = build(fakeCapability({ name: 'paypal', fetchSubscriptionState: undefined }), { paymentId: 'I-1', paymentProvider: 'paypal', isTrailing: true });
    expect(await service.applyEvent('paypal', { type: 'subscription.past_due', customerRef: 'I-1' })).toEqual({ ok: true, grace: true });
    expect(paymentEventRepository.setGracePeriod).toHaveBeenCalled();
    expect(subscriptionService.endTrial).toHaveBeenCalledWith(org.id);
  });

  it('a trial that ends past_due clears the trial marker while dunning continues', async () => {
    const { service, capability, subscriptionService, paymentEventRepository, org } = build(fakeCapability(), { isTrailing: true });
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'past_due', isTrialing: false }));
    expect(await service.applyEvent('stripe', { type: 'subscription.past_due', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toEqual({ ok: true, grace: true });
    // The org is no longer trialing (so `GET /billing/is-trial-finished` reports finished)
    // while the subscription is still in the dunning window.
    expect(subscriptionService.endTrial).toHaveBeenCalledWith(org.id);
    expect(paymentEventRepository.setGracePeriod).toHaveBeenCalled();
  });

  it('does not clear the trial marker for a delayed past_due snapshot after recovery', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { isTrailing: true });
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'active' }));
    expect(await service.applyEvent('stripe', { type: 'subscription.past_due', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })).toEqual({ ok: true });
    expect(subscriptionService.endTrial).not.toHaveBeenCalled();
  });

  it('keeps the trial marker when a past_due cannot be verified as real dunning', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { isTrailing: true });
    capability.fetchSubscriptionState.mockRejectedValue(new Error('api down'));
    await expect(
      service.applyEvent('stripe', { type: 'subscription.past_due', customerRef: 'cus_1', providerSubscriptionRef: 'sub_1' })
    ).rejects.toThrow('api down');
    expect(subscriptionService.endTrial).not.toHaveBeenCalled();
  });
});

describe('payment.succeeded — pendingTier apply-on-renewal (B9.2) + tracking', () => {
  const paid = { type: 'payment.succeeded' as const, customerRef: 'cus_1', amountCents: 2900, currency: 'usd', isAddon: false, providerSubscriptionRef: 'sub_1', subscriptionStatus: 'active' as const, userIdHint: 'user-1', trackingRef: 'track-1' };

  it('applies the pending tier, clears it, commits it at the vendor and tracks the purchase', async () => {
    const { service, capability, subscriptionService, trackService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ pendingTier: 'PRO', subscriptionTier: 'TEAM', period: 'MONTHLY' });
    await service.applyEvent('stripe', paid);
    expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledWith('org-1', pricing.PRO.channel, 'PRO');
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(capability.commitPendingTier).toHaveBeenCalledWith('cus_1', 'PRO', 'sub_1');
    expect(trackService.track).toHaveBeenCalledWith('track-1', '1.1.1.1', 'ua', expect.anything(), { value: 29 });
  });

  it('does not let the subscription.updated emitted by commitPendingTier undo the committed Stripe tier', async () => {
    const { service, capability, subscriptionService } = build();
    let row: Record<string, any> = {
      subscriptionTier: 'TEAM',
      period: 'MONTHLY',
      pendingTier: 'PRO',
      pendingPeriod: null,
      pendingApprovalTier: null,
      pendingApprovalPeriod: null,
      provider: 'stripe',
      providerSubscriptionRef: 'sub_1',
      identifier: 'u1',
      cancelAt: null,
      isLifetime: false,
    };
    subscriptionService.getSubscription.mockImplementation(async () => ({ ...row }));
    subscriptionService.setPendingTier.mockImplementation(
      async (_org: string, tier: any, period?: any) => {
        row = { ...row, pendingTier: tier, pendingPeriod: period ?? null };
      }
    );
    subscriptionService.clearPendingTier.mockImplementation(async () => {
      row = { ...row, pendingTier: null, pendingPeriod: null };
    });

    let releaseUpdatedWrite!: () => void;
    const updatedWriteGate = new Promise<void>((resolve) => {
      releaseUpdatedWrite = resolve;
    });
    let signalUpdatedWrite!: () => void;
    const updatedAtWrite = new Promise<void>((resolve) => {
      signalUpdatedWrite = resolve;
    });
    subscriptionService.createOrUpdateSubscription.mockImplementation(
      async (...args: any[]) => {
        signalUpdatedWrite();
        await updatedWriteGate;
        row = { ...row, subscriptionTier: args[4], period: args[5] };
        return { ok: true };
      }
    );
    subscriptionService.modifySubscriptionByOrg.mockImplementation(
      async (_org: string, _channels: any, tier: any) => {
        // The payment handler's local write lands after the racing webhook
        // has already read the stale TEAM/pendingTier=PRO row.
        await updatedAtWrite;
        row = { ...row, subscriptionTier: tier };
      }
    );

    let updatedRun: Promise<unknown> | undefined;
    capability.commitPendingTier.mockImplementation(async () => {
      // Stripe emits customer.subscription.updated for the metadata change; it
      // can be processed by another worker before payment.succeeded writes the
      // local row.
      updatedRun = service.applyEvent('stripe', {
        type: 'subscription.updated',
        customerRef: 'cus_1',
        state: state({
          tier: 'PRO',
          period: 'MONTHLY',
          pendingTier: null,
          providerSubscriptionRef: 'sub_1',
          identifier: 'u1',
        }),
      });
    });

    const payment = service.applyEvent('stripe', paid);
    await updatedAtWrite;
    await payment;
    expect(row).toMatchObject({ subscriptionTier: 'PRO', pendingTier: null });
    releaseUpdatedWrite();
    await updatedRun;

    expect(capability.commitPendingTier).toHaveBeenCalledWith('cus_1', 'PRO', 'sub_1');
    expect(row).toMatchObject({ subscriptionTier: 'PRO', pendingTier: null });
  });

  it('keeps the pending tier durable when the vendor commit fails so a redelivery completes it', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    let pendingTier: 'PRO' | null = 'PRO';
    subscriptionService.getSubscription.mockImplementation(async () => ({
      pendingTier,
      subscriptionTier: pendingTier ? 'TEAM' : 'PRO',
      period: 'MONTHLY',
    }));
    subscriptionService.clearPendingTier.mockImplementation(async () => {
      pendingTier = null;
    });
    capability.receiveWebhook.mockResolvedValue({
      eventId: 'evt_renew',
      eventType: 'invoice.payment_succeeded',
      events: [paid],
    });
    capability.commitPendingTier.mockRejectedValueOnce(new Error('stripe down'));

    await expect(service.handleWebhook('stripe', Buffer.from(''), {}, {})).rejects.toMatchObject({ status: 500 });
    expect(paymentEventRepository.completeProcessing).not.toHaveBeenCalled();
    expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();

    // Stripe recovered: the same event is redelivered and the durable local
    // pendingTier lets it finish the vendor + local transition exactly once.
    await service.handleWebhook('stripe', Buffer.from(''), {}, {});
    expect(paymentEventRepository.completeProcessing).toHaveBeenCalledWith(
      'evt_renew',
      expect.any(Date)
    );
    expect(capability.commitPendingTier).toHaveBeenCalledTimes(2);
    expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledWith(
      'org-1',
      pricing.PRO.channel,
      'PRO'
    );
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');

    // A third delivery is a no-op now that the marker is gone.
    await service.handleWebhook('stripe', Buffer.from(''), {}, {});
    expect(capability.commitPendingTier).toHaveBeenCalledTimes(2);
    expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledTimes(1);
  });

  it('does not apply a pending tier from a sale whose live status is no longer paid', async () => {
    for (const subscriptionStatus of ['past_due', 'canceled'] as const) {
      const { service, capability, subscriptionService, trackService } = build();
      subscriptionService.getSubscription.mockResolvedValue({ pendingTier: 'PRO', subscriptionTier: 'TEAM', period: 'MONTHLY' });
      await service.applyEvent('stripe', { ...paid, subscriptionStatus });
      expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
      expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
      expect(capability.commitPendingTier).not.toHaveBeenCalled();
      // The charge itself is still tracked — it really happened.
      expect(trackService.track).toHaveBeenCalled();
    }
  });

  it('does nothing when there is no pending tier and skips add-on invoices entirely', async () => {
    const { service, subscriptionService, capability } = build();
    subscriptionService.getSubscription.mockResolvedValue({ pendingTier: null });
    await service.applyEvent('stripe', paid);
    expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
    await service.applyEvent('stripe', { ...paid, isAddon: true });
    expect(subscriptionService.getSubscription).toHaveBeenCalledTimes(1);
    expect(capability.commitPendingTier).not.toHaveBeenCalled();
  });

  it('skips conversion tracking when the vendor gives no amount (never attributes the list price)', async () => {
    const { service, subscriptionService, trackService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ pendingTier: null, subscriptionTier: 'PRO', period: 'YEARLY' });
    await service.applyEvent('stripe', { ...paid, amountCents: undefined });
    expect(trackService.track).not.toHaveBeenCalled();
  });
});

describe('web checkout + plan changes', () => {
  it('refuses checkout for a lifetime organization before any vendor call', async () => {
    const { service, capability, subscriptionService, userService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'AGENCY',
      period: 'MONTHLY',
      isLifetime: true,
      provider: 'manual',
    });

    await expect(
      service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false)
    ).rejects.toMatchObject({
      status: 400,
      message: 'Checkout is not available for a lifetime subscription',
    });
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.createCheckout).not.toHaveBeenCalled();
    expect(capability.changePlan).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(userService.getUserById).not.toHaveBeenCalled();
  });

  it('first purchase creates the vendor customer, binds it and returns the embedded secret', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
    capability.createCheckout.mockResolvedValue({ kind: 'client_secret', clientSecret: 'cs', autoApplyCoupon: 'WELCOME' });
    const result = await service.startCheckout('embedded', 'track-1', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY', utm: 'ads', dub: '', datafast_session_id: undefined } as any, true);
    expect(result).toEqual({ client_secret: 'cs', auto_apply_coupon: 'WELCOME' });
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'cus_new', 'stripe');
    expect(capability.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        customerRef: 'cus_new',
        plan: { tier: 'PRO', monthlyCents: pricing.PRO.month_price * 100, yearlyCents: pricing.PRO.year_price * 100, currency: 'usd' },
        period: 'MONTHLY',
        allowTrial: true,
        trackingRef: 'track-1',
        metadata: { utm: 'ads' },
        mode: 'embedded',
        returnUrls: { success: expect.stringMatching(/^https:\/\/app\/posts\?onboarding=true&check=.{10}&utm_source=ads$/), cancel: 'https://app/billing?cancel=true&utm_source=ads' },
      }),
    );
  });

  it('an org with a subscription upgrades in place; a portal fallback is passed through', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'STARTER', period: 'MONTHLY', isLifetime: false });
    capability.changePlan.mockResolvedValue({ kind: 'applied' });
    expect(await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false)).toEqual({ id: expect.any(String) });
    expect(capability.changePlan).toHaveBeenCalledWith(expect.objectContaining({ direction: 'upgrade', currentTier: 'STARTER', customerRef: 'cus_1' }));
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    subscriptionService.clearPendingTier.mockClear();
    capability.changePlan.mockResolvedValue({ kind: 'portal', url: 'https://portal' });
    expect(await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false)).toEqual({ portal: 'https://portal' });
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    capability.changePlan.mockResolvedValue({ kind: 'redirect', url: 'https://approve' });
    expect(await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false)).toEqual({ url: 'https://approve' });
    expect(subscriptionService.setPendingApproval).toHaveBeenCalledWith('org-1', 'PRO', 'MONTHLY');
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('an upgrade from a manual grant starts a new checkout instead of an in-place change', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: 'user-1', paymentProvider: 'manual' });
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', period: 'MONTHLY', isLifetime: false, provider: 'manual' });
    capability.createCheckout.mockResolvedValue({ kind: 'client_secret', clientSecret: 'cs' });
    expect(await service.startCheckout('embedded', undefined, 'org-1', 'user-1', { billing: 'AGENCY', period: 'MONTHLY' } as any, true)).toEqual({ client_secret: 'cs' });
    expect(capability.changePlan).not.toHaveBeenCalled();
    expect(capability.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ customerRef: 'cus_new', plan: expect.objectContaining({ tier: 'AGENCY' }) }));
    // The customer is created by the checkout, never by an in-place plan change.
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'cus_new', 'stripe');
  });

  it('an existing subscriber selecting a lower tier in the same period gets a deferred downgrade', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', period: 'YEARLY', isLifetime: false });
    capability.changePlan.mockResolvedValue({ kind: 'pending', tier: 'PRO' });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'YEARLY' } as any, false),
    ).toEqual({ pendingTier: 'PRO' });
    expect(capability.changePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'downgrade',
        currentTier: 'TEAM',
        period: 'YEARLY',
        plan: expect.objectContaining({ tier: 'PRO' }),
      }),
    );
    expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', 'PRO');
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('refuses a lower tier with a different billing period instead of silently keeping the old one', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', period: 'YEARLY', isLifetime: false });
    await expect(
      service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(capability.changePlan).not.toHaveBeenCalled();
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('a past-due subscriber selecting a lower tier keeps the payment-update portal path', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'TEAM',
      period: 'MONTHLY',
      isLifetime: false,
      gracePeriodEnd: new Date('2031-01-01'),
    });
    capability.changePlan.mockResolvedValue({ kind: 'portal', url: 'https://portal' });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false),
    ).toEqual({ portal: 'https://portal' });
    expect(capability.changePlan).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'upgrade', currentTier: 'TEAM', period: 'MONTHLY' }),
    );
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('an upgrade from the legacy billing page clears a pending downgrade only after the vendor applies it', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', period: 'MONTHLY', isLifetime: false });
    capability.changePlan.mockResolvedValue({ kind: 'applied' });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'TEAM', period: 'YEARLY' } as any, false),
    ).toEqual({ id: expect.any(String) });
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(capability.changePlan).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'upgrade', period: 'YEARLY' }),
    );
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();

    // A portal fallback means the vendor did not apply the upgrade; the local
    // pending marker must survive so a later renewal still applies it.
    subscriptionService.clearPendingTier.mockClear();
    capability.changePlan.mockResolvedValue({ kind: 'portal', url: 'https://portal' });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'TEAM', period: 'YEARLY' } as any, false),
    ).toEqual({ portal: 'https://portal' });
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('re-selecting the current tier from the legacy billing page is a no-op', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', period: 'MONTHLY', isLifetime: false });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false),
    ).toEqual({ id: expect.any(String) });
    expect(capability.changePlan).not.toHaveBeenCalled();
  });

  it('a same-tier monthly ↔ yearly switch still re-prices immediately', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', period: 'MONTHLY', isLifetime: false });
    capability.changePlan.mockResolvedValue({ kind: 'applied' });
    expect(
      await service.startCheckout('hosted', 't', 'org-1', 'user-1', { billing: 'PRO', period: 'YEARLY' } as any, false),
    ).toEqual({ id: expect.any(String) });
    expect(capability.changePlan).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'upgrade', currentTier: 'PRO', period: 'YEARLY' }),
    );
  });

  it('prorate charges an upgrade but quotes nothing for a deferred downgrade', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', period: 'MONTHLY', isLifetime: false });
    capability.previewProration.mockResolvedValue({ amountCents: 1250 });
    expect(await service.prorate('org-1', { billing: 'TEAM', period: 'MONTHLY' } as any)).toEqual({ price: 12.5 });
    expect(capability.previewProration).toHaveBeenCalledTimes(1);

    capability.previewProration.mockClear();
    expect(await service.prorate('org-1', { billing: 'STARTER', period: 'MONTHLY' } as any)).toEqual({ price: 0 });
    expect(capability.previewProration).not.toHaveBeenCalled();

    // A same-tier monthly ↔ yearly switch is charged immediately and must show
    // the real quote, not the downgrade's $0.
    capability.previewProration.mockResolvedValue({ amountCents: 15000 });
    expect(await service.prorate('org-1', { billing: 'PRO', period: 'YEARLY' } as any)).toEqual({ price: 150 });
    expect(capability.previewProration).toHaveBeenCalledWith(
      expect.objectContaining({ period: 'YEARLY', plan: expect.objectContaining({ tier: 'PRO' }) }),
    );
  });

  it('a hosted provider asked for embedded checkout gets a redirect', async () => {
    const cap = fakeCapability({ name: 'paypal', capabilities: { ...fakeCapability().capabilities, checkoutMode: 'hosted' } });
    const { service, capability } = build(cap, { paymentId: null, paymentProvider: null });
    capability.ensureCustomer.mockResolvedValue(null);
    capability.createCheckout.mockResolvedValue({ kind: 'redirect', url: 'https://approve' });
    expect(await service.startCheckout('embedded', undefined, 'org-1', 'user-1', { billing: 'PRO', period: 'YEARLY' } as any, false)).toEqual({ url: 'https://approve' });
    expect(capability.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ mode: 'hosted', customerRef: null }));
  });

  describe('PayPal approval revisions stay pending until the next-cycle payment', () => {
    const paypalCap = () =>
      fakeCapability({
        name: 'paypal',
        capabilities: {
          ...fakeCapability().capabilities,
          checkoutMode: 'hosted',
          proration: false,
          periodEndCancel: false,
        },
      });
    const paypalOrg = { paymentProvider: 'paypal', paymentId: 'I-ABC' };
    const paypalPaid = {
      type: 'payment.succeeded' as const,
      customerRef: 'I-ABC',
      amountCents: 2900,
      currency: 'usd',
      isAddon: false,
      providerSubscriptionRef: 'I-ABC',
      subscriptionStatus: 'active' as const,
    };
    const paypalRow = (overrides: Record<string, any> = {}) => ({
      subscriptionTier: 'PRO',
      period: 'MONTHLY',
      pendingTier: null,
      pendingPeriod: null,
      pendingApprovalTier: null,
      pendingApprovalPeriod: null,
      provider: 'paypal',
      providerSubscriptionRef: 'I-ABC',
      cancelAt: null,
      isLifetime: false,
      ...overrides,
    });
    const buildStateful = (row: Record<string, any>) => {
      const ctx = build(paypalCap(), paypalOrg);
      let current = row;
      ctx.subscriptionService.getSubscription.mockImplementation(async () => current);
      ctx.subscriptionService.setPendingTier.mockImplementation(async (_org: string, tier: any, period: any) => {
        current = { ...current, pendingTier: tier, pendingPeriod: period };
      });
      ctx.subscriptionService.clearPendingTier.mockImplementation(async () => {
        current = { ...current, pendingTier: null, pendingPeriod: null };
      });
      ctx.subscriptionService.setPendingApproval.mockImplementation(async (_org: string, tier: any, period: any) => {
        current = { ...current, pendingApprovalTier: tier, pendingApprovalPeriod: period };
      });
      ctx.subscriptionService.clearPendingApproval.mockImplementation(async () => {
        current = { ...current, pendingApprovalTier: null, pendingApprovalPeriod: null };
      });
      return ctx;
    };

    it('records an upgrade target as approval-pending without touching pendingTier', async () => {
      const { service, capability, subscriptionService } = build(paypalCap(), paypalOrg);
      subscriptionService.getSubscription.mockResolvedValue({
        subscriptionTier: 'PRO',
        period: 'MONTHLY',
        isLifetime: false,
      });
      capability.changePlan.mockResolvedValue({ kind: 'redirect', url: 'https://paypal.com/approve' });

      expect(await service.changePlan('org-1', 'user-1', 'TEAM')).toEqual({
        url: 'https://paypal.com/approve',
      });
      expect(capability.changePlan).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'upgrade', currentTier: 'PRO', period: 'MONTHLY' }),
      );
      expect(subscriptionService.setPendingApproval).toHaveBeenCalledWith('org-1', 'TEAM', 'MONTHLY');
      expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
      expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    });

    it('records a downgrade target as approval-pending without touching pendingTier', async () => {
      const { service, capability, subscriptionService } = build(paypalCap(), paypalOrg);
      subscriptionService.getSubscription.mockResolvedValue({
        subscriptionTier: 'TEAM',
        period: 'MONTHLY',
        isLifetime: false,
      });
      capability.changePlan.mockResolvedValue({ kind: 'redirect', url: 'https://paypal.com/approve' });

      expect(await service.changePlan('org-1', 'user-1', 'PRO')).toEqual({
        url: 'https://paypal.com/approve',
      });
      expect(capability.changePlan).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'downgrade', currentTier: 'TEAM' }),
      );
      expect(subscriptionService.setPendingApproval).toHaveBeenCalledWith('org-1', 'PRO', 'MONTHLY');
      expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
      expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    });

    it('an abandoned approval never applies at renewal', async () => {
      const { service, subscriptionService, capability } = buildStateful(
        paypalRow({
          subscriptionTier: 'PRO',
          period: 'MONTHLY',
          pendingApprovalTier: 'TEAM',
          pendingApprovalPeriod: 'MONTHLY',
        })
      );

      await service.applyEvent('paypal', paypalPaid);

      expect(subscriptionService.modifySubscriptionByOrg).not.toHaveBeenCalled();
      expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
      expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
      expect(capability.commitPendingTier).not.toHaveBeenCalled();
      expect(subscriptionService.clearPendingApproval).toHaveBeenCalledWith('org-1');
    });

    it.each([
      { label: 'downgrade', current: 'TEAM' as const, target: 'PRO' as const },
      { label: 'upgrade', current: 'PRO' as const, target: 'TEAM' as const },
    ])(
      'an approved $label snapshot keeps the paid tier until payment.succeeded applies the target',
      async ({ current, target }) => {
        const { service, subscriptionService, capability } = buildStateful(
          paypalRow({
            subscriptionTier: current,
            period: 'MONTHLY',
            pendingApprovalTier: target,
            pendingApprovalPeriod: 'MONTHLY',
          })
        );

        await service.applyEvent('paypal', {
          type: 'subscription.updated',
          customerRef: 'I-ABC',
          state: state({
            tier: target,
            period: 'MONTHLY',
            providerSubscriptionRef: 'I-ABC',
            identifier: 'uid-1',
          }),
        });
        expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
          false,
          'uid-1',
          'I-ABC',
          pricing[current].channel,
          current,
          'MONTHLY',
          null,
          undefined,
          'org-1',
          'paypal',
          expect.objectContaining({ providerSubscriptionRef: 'I-ABC' }),
        );
        expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', target);
        expect(subscriptionService.clearPendingApproval).toHaveBeenCalledWith('org-1');
        expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();

        // The renewal payment is what applies the approved target.
        await service.applyEvent('paypal', paypalPaid);
        expect(capability.commitPendingTier).toHaveBeenCalledWith('I-ABC', target, 'I-ABC');
        expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledWith(
          'org-1',
          pricing[target].channel,
          target,
        );
        expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
      },
    );

    it('applies an approved tier-and-period revision at renewal (PRO MONTHLY -> TEAM YEARLY)', async () => {
      const { service, subscriptionService, capability } = buildStateful(
        paypalRow({
          subscriptionTier: 'PRO',
          period: 'MONTHLY',
          pendingApprovalTier: 'TEAM',
          pendingApprovalPeriod: 'YEARLY',
        })
      );

      await service.applyEvent('paypal', {
        type: 'subscription.updated',
        customerRef: 'I-ABC',
        state: state({
          tier: 'TEAM',
          period: 'YEARLY',
          providerSubscriptionRef: 'I-ABC',
          identifier: 'uid-1',
        }),
      });
      // Still on PRO MONTHLY until the renewal payment; the approved period is
      // preserved as pending instead of being discarded.
      expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        'uid-1',
        'I-ABC',
        pricing.PRO.channel,
        'PRO',
        'MONTHLY',
        null,
        undefined,
        'org-1',
        'paypal',
        expect.objectContaining({ providerSubscriptionRef: 'I-ABC' }),
      );
      expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', 'TEAM', 'YEARLY');
      expect(subscriptionService.clearPendingApproval).toHaveBeenCalledWith('org-1');

      await service.applyEvent('paypal', paypalPaid);
      expect(capability.commitPendingTier).toHaveBeenCalledWith('I-ABC', 'TEAM', 'I-ABC');
      expect(subscriptionService.modifySubscriptionByOrg).toHaveBeenCalledWith(
        'org-1',
        pricing.TEAM.channel,
        'TEAM',
        'YEARLY',
      );
      expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    });

    it('defers a late PayPal approval snapshot even when no approval marker remains', async () => {
      const { service, subscriptionService } = buildStateful(
        paypalRow({
          subscriptionTier: 'PRO',
          period: 'MONTHLY',
        })
      );

      await service.applyEvent('paypal', {
        type: 'subscription.updated',
        customerRef: 'I-ABC',
        state: state({
          tier: 'TEAM',
          period: 'YEARLY',
          providerSubscriptionRef: 'I-ABC',
          identifier: 'uid-1',
        }),
      });
      expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        'uid-1',
        'I-ABC',
        pricing.PRO.channel,
        'PRO',
        'MONTHLY',
        null,
        undefined,
        'org-1',
        'paypal',
        expect.objectContaining({ providerSubscriptionRef: 'I-ABC' }),
      );
      expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', 'TEAM', 'YEARLY');
      expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
    });

    it('an approved undo snapshot clears the deferred downgrade', async () => {
      const { service, subscriptionService } = buildStateful(
        paypalRow({
          subscriptionTier: 'TEAM',
          period: 'MONTHLY',
          pendingTier: 'PRO',
          pendingPeriod: null,
          pendingApprovalTier: 'TEAM',
          pendingApprovalPeriod: 'MONTHLY',
        })
      );

      await service.applyEvent('paypal', {
        type: 'subscription.updated',
        customerRef: 'I-ABC',
        state: state({
          tier: 'TEAM',
          period: 'MONTHLY',
          providerSubscriptionRef: 'I-ABC',
          identifier: 'uid-1',
        }),
      });
      expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
      expect(subscriptionService.clearPendingApproval).toHaveBeenCalledWith('org-1');
      expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
    });
  });

  it('proration preview for an org with no customer is free and does not create one', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability({ previewProration: vi.fn() }), { paymentId: null, paymentProvider: null });
    expect(await service.prorate('org-1', { billing: 'PRO', period: 'MONTHLY' } as any)).toEqual({ price: 0 });
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.previewProration).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('proration preview uses the existing customer without creating one', async () => {
    const { service, capability } = build(fakeCapability({ previewProration: vi.fn().mockResolvedValue({ amountCents: 1234 }) }));
    expect(await service.prorate('org-1', { billing: 'PRO', period: 'MONTHLY' } as any)).toEqual({ price: 12.34 });
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.previewProration).toHaveBeenCalledWith(expect.objectContaining({ customerRef: 'cus_1' }));
  });

  it('changePlan: same tier is a no-op, upgrade clears pendingTier and re-subscribes, downgrade sets pendingTier', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'PRO', period: 'YEARLY', isLifetime: false });
    expect(await service.changePlan('org-1', 'user-1', 'PRO')).toEqual({ ok: true });

    capability.changePlan.mockResolvedValue({ kind: 'applied' });
    await service.changePlan('org-1', 'user-1', 'AGENCY');
    expect(subscriptionService.clearPendingTier).toHaveBeenCalledWith('org-1');
    expect(capability.changePlan).toHaveBeenLastCalledWith(expect.objectContaining({ direction: 'upgrade', period: 'YEARLY', plan: expect.objectContaining({ tier: 'AGENCY' }) }));

    capability.changePlan.mockResolvedValue({ kind: 'pending', tier: 'STARTER' });
    expect(await service.changePlan('org-1', 'user-1', 'STARTER')).toEqual({ pendingTier: 'STARTER' });
    expect(subscriptionService.setPendingTier).toHaveBeenCalledWith('org-1', 'STARTER');
  });

  it('changePlan: a downgrade for an org with no customer is refused without creating one', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', period: 'MONTHLY', isLifetime: false, provider: 'manual' });
    await expect(service.changePlan('org-1', 'user-1', 'PRO')).rejects.toThrow('No payment customer found for this organization');
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.changePlan).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('changePlan: the current tier undoes a pending downgrade at the vendor before clearing it locally', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', pendingTier: 'PRO', period: 'YEARLY' });
    const calls: string[] = [];
    capability.changePlan.mockImplementation(async () => {
      calls.push('vendor');
      return { kind: 'applied' };
    });
    subscriptionService.clearPendingTier.mockImplementation(async () => {
      calls.push('local');
    });

    expect(await service.changePlan('org-1', 'user-1', 'TEAM')).toEqual({ ok: true });
    expect(capability.changePlan).toHaveBeenCalledWith(expect.objectContaining({
      direction: 'undo',
      currentTier: 'TEAM',
      period: 'YEARLY',
      plan: expect.objectContaining({ tier: 'TEAM' }),
    }));
    expect(calls).toEqual(['vendor', 'local']);
    expect(subscriptionService.setPendingTier).not.toHaveBeenCalled();
  });

  it('changePlan: a failed vendor undo keeps the local pending marker', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', pendingTier: 'PRO', period: 'MONTHLY' });
    capability.changePlan.mockRejectedValue(new Error('stripe down'));

    await expect(service.changePlan('org-1', 'user-1', 'TEAM')).rejects.toThrow('stripe down');
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('changePlan: a provider approval redirect records an approval-pending undo and keeps the marker', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', pendingTier: 'PRO', period: 'MONTHLY' });
    capability.changePlan.mockResolvedValue({ kind: 'redirect', url: 'https://paypal.com/approve' });

    expect(await service.changePlan('org-1', 'user-1', 'TEAM')).toEqual({ url: 'https://paypal.com/approve' });
    expect(capability.changePlan).toHaveBeenCalledWith(expect.objectContaining({
      direction: 'undo',
      metadata: { returnUrl: 'https://app/settings/subscription' },
    }));
    expect(subscriptionService.setPendingApproval).toHaveBeenCalledWith('org-1', 'TEAM', 'MONTHLY');
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('changePlan: a portal fallback keeps the local pending marker', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', pendingTier: 'PRO', period: 'MONTHLY' });
    capability.changePlan.mockResolvedValue({ kind: 'portal', url: 'https://portal' });

    expect(await service.changePlan('org-1', 'user-1', 'TEAM')).toEqual({ portal: 'https://portal' });
    expect(subscriptionService.clearPendingTier).not.toHaveBeenCalled();
  });

  it('unsupported operations surface as PaymentsUnsupportedOperationError', async () => {
    const { service } = build(fakeCapability({ name: 'paypal', manageUrl: undefined, previewProration: undefined }), { paymentProvider: 'paypal', paymentId: 'I-1' });
    await expect(service.portalUrl('org-1')).rejects.toBeInstanceOf(PaymentsUnsupportedOperationError);
    expect(await service.prorate('org-1', { billing: 'PRO', period: 'MONTHLY' } as any)).toEqual({ price: 0 });
  });

  it('finishTrial drives the provider and lets a provider failure escape', async () => {
    const { service, capability, org } = build(fakeCapability(), { isTrailing: true });
    await service.finishTrial(org as any);
    expect(capability.finishTrial).toHaveBeenCalledWith('cus_1');

    capability.finishTrial.mockRejectedValueOnce(new Error('stripe unavailable'));
    await expect(service.finishTrial(org as any)).rejects.toThrow('stripe unavailable');
  });

  it('finishTrial refuses without a bound customer', async () => {
    const { service, capability, org } = build(fakeCapability(), { isTrailing: true, paymentId: null, paymentProvider: null });
    await expect(service.finishTrial(org as any)).rejects.toThrow('No payment customer found');
    expect(capability.finishTrial).not.toHaveBeenCalled();
  });

  it('finishTrial acknowledges an already-finished trial without calling the provider', async () => {
    const capability = fakeCapability();
    capability.finishTrial.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'id')"));
    const { service, org } = build(capability, { isTrailing: false });

    await expect(service.finishTrial(org as any)).resolves.toBeUndefined();
    expect(capability.finishTrial).not.toHaveBeenCalled();
  });

  it('refuses when no provider is configured', async () => {
    const { service, config } = build();
    config.tryResolve.mockReturnValue(null);
    config.defaultWebProvider.mockReturnValue(null);
    await expect(service.portalUrl('org-1')).rejects.toThrow('No payment provider is configured');
    config.billingEnabled.mockReturnValue(false);
    expect(service.getPackages()).toEqual({});
  });
});

describe('native-only deployment fallback', () => {
  const nativeCap = () => fakeCapability({ name: 'apple', capabilities: { ...fakeCapability().capabilities, checkoutMode: 'native', portal: true }, manageUrl: vi.fn().mockResolvedValue('https://apps.apple.com/account/subscriptions'), createCheckout: undefined, ensureCustomer: undefined });

  it('a never-subscribed org binds to the store provider when no web provider exists', async () => {
    const { service, config, org } = build(nativeCap(), { paymentId: null, paymentProvider: null });
    config.defaultWebProvider.mockReturnValue(null);
    config.defaultNativeProvider.mockReturnValue('apple');
    const cfg = await service.getConfig(org as any);
    expect(cfg.org).toEqual({
      provider: 'apple',
      checkoutMode: 'native',
      capabilities: expect.objectContaining({ checkoutMode: 'native' }),
      manageUrl: 'https://apps.apple.com/account/subscriptions',
      lockedTo: null,
    });
    await expect(
      service.startCheckout('hosted', undefined, 'org-1', 'user-1', { billing: 'PRO', period: 'MONTHLY' } as any, false),
    ).rejects.toMatchObject({ operation: 'createCheckout' });
  });

  it('the web default still wins over the store fallback, and lockedTo reflects the org row', async () => {
    const { service, config, org } = build(fakeCapability(), { paymentId: 'cus_1', paymentProvider: 'stripe' });
    config.defaultNativeProvider.mockReturnValue('apple');
    const cfg = await service.getConfig(org as any);
    expect(cfg.org).toMatchObject({ provider: 'stripe', checkoutMode: 'embedded', lockedTo: 'stripe' });
  });
});

describe('add-on purchases', () => {
  it('rejects an add-on with no base subscription before touching the vendor', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
    subscriptionService.getSubscription.mockResolvedValue(null);
    await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.upsertAddon).not.toHaveBeenCalled();
    expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
  });

  it('rejects lifetime and manual subscriptions', async () => {
    for (const row of [
      { isLifetime: true, provider: 'manual' },
      { isLifetime: false, provider: 'manual' },
    ]) {
      const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
      subscriptionService.getSubscription.mockResolvedValue(row);
      await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toBeInstanceOf(BadRequestException);
      expect(capability.ensureCustomer).not.toHaveBeenCalled();
      expect(capability.upsertAddon).not.toHaveBeenCalled();
    }
  });

  it('buys add-ons for an existing Stripe subscription and writes the capacity through', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ isLifetime: false, provider: 'stripe' });
    capability.listAddonQuantities.mockResolvedValue({ storage: 2 });
    await expect(service.createOrUpdateAddon('org-1', 'storage', 2)).resolves.toEqual({ ok: true });
    expect(capability.upsertAddon).toHaveBeenCalledWith('cus_1', expect.objectContaining({ type: 'storage' }), 2);
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ [ADDONS.storage.column]: addonPackSize('storage') * 2 }),
    );
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('prunes channels and seats when an add-on pack quantity goes down', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      isLifetime: false,
      provider: 'stripe',
      extraChannels: 2 * addonPackSize('channels'),
      extraTeamMembers: 1 * addonPackSize('team_seats'),
    });
    capability.listAddonQuantities.mockResolvedValue({ channels: 1, team_seats: 0 });
    await expect(service.createOrUpdateAddon('org-1', 'channels', 1)).resolves.toEqual({ ok: true });
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        [ADDONS.channels.column]: addonPackSize('channels'),
        [ADDONS.team_seats.column]: 0,
      }),
    );
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('a declined up-front increase keeps the previously paid packs during past_due', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      isLifetime: false,
      provider: 'stripe',
      extraChannels: addonPackSize('channels'),
    });
    capability.upsertAddon.mockResolvedValue(undefined);
    // Stripe still applies the increased quantity when always_invoice declines,
    // marking the add-on past_due, so active/trialing quantities read as empty.
    capability.listAddonQuantities.mockResolvedValue({});
    capability.listPastDueAddonTypes.mockResolvedValue(['channels']);

    await expect(service.createOrUpdateAddon('org-1', 'channels', 2)).resolves.toEqual({ ok: true });
    expect(capability.upsertAddon).toHaveBeenCalledWith('cus_1', expect.objectContaining({ type: 'channels' }), 2);
    const payload = subscriptionService.updateAddonQuantities.mock.calls[0]?.[1] ?? {};
    expect(payload).not.toHaveProperty(ADDONS.channels.column);
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('propagates an inactive add-on creation failure and writes no capacity through', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ isLifetime: false, provider: 'stripe' });
    capability.upsertAddon.mockRejectedValue(
      new Error('Add-on subscription sub_addon was created with status incomplete; expected active')
    );
    capability.listAddonQuantities.mockResolvedValue({ storage: 2 });

    await expect(service.createOrUpdateAddon('org-1', 'storage', 1)).rejects.toThrow(
      /status incomplete; expected active/
    );
    expect(capability.listAddonQuantities).not.toHaveBeenCalled();
    expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
  });
});

describe('refund-charges cancellation choice', () => {
  it('cancels the vendor subscription immediately after a successful refund by default', async () => {
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build();
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });

    expect(capability.refund).toHaveBeenCalledWith('cus_1', ['ch_1']);
    expect(paymentEventRepository.beginRefundDecision).toHaveBeenNthCalledWith(1, {
      provider: 'stripe',
      chargeId: 'ch_1',
      organizationId: 'org-1',
      cancelSubscription: true,
      attemptId: expect.any(String),
      subscriptionId: null,
      providerSubscriptionRef: null,
      subscriptionIdentifier: null,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toMatchObject({
      provider: 'stripe',
      chargeId: 'ch_1',
      organizationId: 'org-1',
      cancelSubscription: true,
      pending: false,
      cancelled: true,
      cancellationError: null,
    });
    expect(paymentEventRepository.beginRefundDecision.mock.invocationCallOrder[0]).toBeLessThan(
      capability.refund.mock.invocationCallOrder[0]
    );
    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(capability.refund.mock.invocationCallOrder[0]).toBeLessThan(
      capability.cancelNow.mock.invocationCallOrder[0]
    );
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(paymentEventRepository.markRefundDecisionCancelled).toHaveBeenCalledWith('stripe', ['ch_1']);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        action: 'billing.subscription.changed',
        metadata: { status: 'deleted' },
      })
    );
  });

  it('leaves the subscription active when the operator opts out and records the decision', async () => {
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build();
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: ['ch_2'] });

    await expect(service.refundCharges('org-1', ['ch_1', 'ch_2'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: ['ch_2'],
      cancelled: false,
    });

    expect(paymentEventRepository.beginRefundDecision).toHaveBeenNthCalledWith(1, {
      provider: 'stripe',
      chargeId: 'ch_1',
      organizationId: 'org-1',
      cancelSubscription: false,
      attemptId: expect.any(String),
      subscriptionId: null,
      providerSubscriptionRef: null,
      subscriptionIdentifier: null,
    });
    expect(paymentEventRepository.recordRefundDecision).toHaveBeenCalledWith({
      provider: 'stripe',
      chargeId: 'ch_1',
      organizationId: 'org-1',
      cancelSubscription: false,
      attemptId: expect.any(String),
      pending: false,
      cancelled: false,
      cancellationError: null,
      subscriptionId: null,
      providerSubscriptionRef: null,
      subscriptionIdentifier: null,
    });
    expect(paymentEventRepository.beginRefundDecision).toHaveBeenCalledTimes(2);
    expect(paymentEventRepository.recordRefundDecision).toHaveBeenCalledTimes(1);
    expect(paymentEventRepository.deletePendingRefundDecisions).toHaveBeenCalledWith(
      'stripe',
      ['ch_2'],
      expect.any(String)
    );
    expect(paymentEventRepository.refundDecisions.has('stripe:ch_2')).toBe(false);
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('does not cancel when every refund failed', async () => {
    const { service, capability, subscriptionService, paymentEventRepository } = build();
    capability.refund.mockResolvedValue({ refunded: [], failed: ['ch_foreign'] });

    await expect(service.refundCharges('org-1', ['ch_foreign'])).resolves.toEqual({
      refunded: [],
      failed: ['ch_foreign'],
      cancelled: false,
    });
    expect(paymentEventRepository.deletePendingRefundDecisions).toHaveBeenCalledWith(
      'stripe',
      ['ch_foreign'],
      expect.any(String)
    );
    expect(paymentEventRepository.refundDecisions.size).toBe(0);
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('reports a partial outcome when refund succeeded but vendor cancellation failed', async () => {
    const { service, capability, subscriptionService } = build();
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });
    capability.cancelNow.mockRejectedValue(new Error('stripe unavailable'));

    await expect(service.refundCharges('org-1', ['ch_1'])).rejects.toThrow(
      /Refunded ch_1 but failed to cancel the stripe subscription: stripe unavailable/
    );
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('refuses to silently skip cancellation when the provider cannot cancel', async () => {
    const cap = fakeCapability({ name: 'apple', cancelNow: undefined });
    const { service, capability, subscriptionService } = build(cap, {
      paymentId: '2000000123',
      paymentProvider: 'apple',
    });
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).rejects.toThrow(
      /Refunded ch_1 but apple cannot cancel the subscription/
    );
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('rejects providers without a refund capability before writing any decision rows', async () => {
    const base = fakeCapability({ name: 'apple', refund: undefined, cancelNow: undefined });
    const cap = {
      ...base,
      capabilities: { ...base.capabilities, refunds: false },
    };
    const { service, paymentEventRepository } = build(cap, {
      paymentId: '2000000123',
      paymentProvider: 'apple',
    });

    await expect(service.refundCharges('org-1', ['ch_1'])).rejects.toBeInstanceOf(
      PaymentsUnsupportedOperationError
    );
    expect(paymentEventRepository.beginRefundDecision).not.toHaveBeenCalled();
    expect(paymentEventRepository.recordRefundDecision).not.toHaveBeenCalled();
    expect(paymentEventRepository.refundDecisions.size).toBe(0);
  });
});

describe('refund and dispute webhook events', () => {
  const chargeEvent = (overrides: Record<string, any> = {}) => ({
    type: 'payment.refunded' as const,
    customerRef: 'cus_1',
    providerChargeRef: 'ch_1',
    providerSubscriptionRef: 'sub_live',
    isAddon: false,
    amountCents: 2900,
    currency: 'usd',
    fullRefund: true,
    ...overrides,
  });
  const disputeEvent = (overrides: Record<string, any> = {}) => ({
    type: 'payment.disputed' as const,
    customerRef: 'cus_1',
    providerChargeRef: 'ch_1',
    providerSubscriptionRef: 'sub_live',
    isAddon: false,
    providerDisputeRef: 'dp_1',
    amountCents: 2900,
    currency: 'usd',
    reason: 'fraudulent',
    ...overrides,
  });

  it('revokes a live subscription on a full refund and alerts the operator', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_live',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });

    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        action: 'billing.subscription.changed',
        metadata: { status: 'deleted' },
      })
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          provider: 'stripe',
          chargeId: 'ch_1',
          amountCents: 2900,
          fullRefund: true,
          autoRevoked: true,
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('ch_1')
    );
  });

  it('only alerts on a partial refund and leaves the entitlement active', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_live',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });

    await expect(
      service.applyEvent('stripe', chargeEvent({ fullRefund: false, amountCents: 1000 }))
    ).resolves.toEqual({ ok: true, revoked: false });

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/partial/i),
      expect.stringContaining('partial refund')
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({ autoRevoked: false, fullRefund: false }),
      })
    );
  });

  it.each([
    [
      'cancelled duplicate subscription',
      { providerSubscriptionRef: 'sub_duplicate', isAddon: false },
    ],
    ['add-on invoice', { providerSubscriptionRef: 'sub_live', isAddon: true }],
    [
      'previous replaced subscription',
      { providerSubscriptionRef: 'sub_previous', isAddon: false },
    ],
    ['unresolved subscription', { providerSubscriptionRef: undefined, isAddon: false }],
  ])(
    'leaves the live subscription untouched and alerts the operator on a full refund of a %s charge',
    async (_label, overrides) => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
      const { service, capability, subscriptionService, notificationService, audit } = build();
      subscriptionService.getSubscription.mockResolvedValue({
        provider: 'stripe',
        providerSubscriptionRef: 'sub_live',
        subscriptionTier: 'TEAM',
        deletedAt: null,
      });

      await expect(service.applyEvent('stripe', chargeEvent(overrides))).resolves.toEqual({
        ok: true,
        revoked: false,
      });

      expect(capability.cancelNow).not.toHaveBeenCalled();
      expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'billing.subscription.changed' })
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.charge.refunded',
          metadata: expect.objectContaining({ autoRevoked: false, chargeId: 'ch_1' }),
        })
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'ops@example.com',
        expect.stringMatching(/Billing alert: refund/),
        expect.stringContaining('ch_1')
      );
    }
  );

  it.each([
    [
      'cancelled duplicate subscription',
      { providerSubscriptionRef: 'sub_duplicate', isAddon: false },
    ],
    ['add-on invoice', { providerSubscriptionRef: 'sub_live', isAddon: true }],
    ['unresolved subscription', { providerSubscriptionRef: undefined, isAddon: false }],
  ])(
    'leaves the live subscription untouched and alerts the operator on a dispute of a %s charge',
    async (_label, overrides) => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
      const { service, capability, subscriptionService, notificationService } = build();
      subscriptionService.getSubscription.mockResolvedValue({
        provider: 'stripe',
        providerSubscriptionRef: 'sub_live',
        subscriptionTier: 'TEAM',
        deletedAt: null,
      });

      await expect(service.applyEvent('stripe', disputeEvent(overrides))).resolves.toEqual({
        ok: true,
        revoked: false,
      });

      expect(capability.cancelNow).not.toHaveBeenCalled();
      expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'ops@example.com',
        expect.stringMatching(/chargeback dispute/),
        expect.stringContaining('ch_1')
      );
    }
  );

  it('does not auto-revoke a legacy live row whose vendor subscription ref is unknown', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: null,
      identifier: 'purchase_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('ch_1')
    );
  });

  it('honors the operator cancelSubscription=false choice on the resulting full-refund webhook', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const {
      service,
      capability,
      subscriptionService,
      notificationService,
      audit,
      paymentEventRepository,
    } = build();
    const live = { provider: 'stripe', subscriptionTier: 'TEAM', deletedAt: null };
    subscriptionService.getSubscription.mockResolvedValue(live);
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: false,
    });
    expect(paymentEventRepository.recordRefundDecision).toHaveBeenCalledWith(
      expect.objectContaining({ chargeId: 'ch_1', cancelSubscription: false })
    );

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          autoRevoked: false,
          operatorDecision: 'keep',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('kept active by operator refund decision')
    );
  });

  it('persists the opt-out before the vendor refund so an in-flight webhook cannot revoke', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const {
      service,
      capability,
      subscriptionService,
      notificationService,
      audit,
      paymentEventRepository,
    } = build();
    const live = {
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    };
    subscriptionService.getSubscription.mockResolvedValue(live);
    let inFlightResult: unknown;
    capability.refund.mockImplementation(async () => {
      inFlightResult = await service.applyEvent('stripe', chargeEvent());
      return { refunded: ['ch_1'], failed: [] };
    });

    await expect(service.refundCharges('org-1', ['ch_1'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: false,
    });

    expect(inFlightResult).toEqual({ ok: true, revoked: false });
    expect(paymentEventRepository.beginRefundDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        chargeId: 'ch_1',
        cancelSubscription: false,
        attemptId: expect.any(String),
        subscriptionId: 'sub_old',
        providerSubscriptionRef: 'sub_vendor_old',
        subscriptionIdentifier: null,
      })
    );
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toMatchObject({
      pending: false,
      cancelled: false,
      cancelSubscription: false,
      subscriptionId: 'sub_old',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionIdentifier: null,
    });
    expect(paymentEventRepository.beginRefundDecision.mock.invocationCallOrder[0]).toBeLessThan(
      capability.refund.mock.invocationCallOrder[0]
    );
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          autoRevoked: false,
          operatorDecision: 'keep',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('kept active by operator refund decision')
    );
  });

  it('keeps the prewritten opt-out when the post-refund decision update fails', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });
    paymentEventRepository.recordRefundDecision.mockRejectedValueOnce(new Error('db write failed'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.refundCharges('org-1', ['ch_1'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: false,
    });

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({ operatorDecision: 'keep' }),
      })
    );
  });

  it('preserves a pending keep-active decision across a failed retry and delayed webhook', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      identifier: 'purchase_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.refund.mockResolvedValueOnce({ refunded: ['ch_1'], failed: [] });
    paymentEventRepository.recordRefundDecision.mockRejectedValueOnce(new Error('db write failed'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.refundCharges('org-1', ['ch_1'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: false,
    });
    const pendingDecision = paymentEventRepository.refundDecisions.get('stripe:ch_1');
    expect(pendingDecision).toMatchObject({
      cancelSubscription: false,
      pending: true,
      cancelled: false,
      subscriptionIdentifier: 'purchase_old',
    });

    // A duplicate submit/retry includes the same already-refunded charge. The
    // vendor reports it failed; cleanup must not delete the pre-existing
    // pending keep-active row or overwrite its choice.
    capability.refund.mockResolvedValueOnce({ refunded: [], failed: ['ch_1'] });
    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: [],
      failed: ['ch_1'],
      cancelled: false,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toBe(pendingDecision);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          autoRevoked: false,
          operatorDecision: 'keep',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('kept active by operator refund decision')
    );
  });

  it('does not tear down an in-place legacy resubscription when the recorded vendor ref was null', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_legacy',
      provider: 'stripe',
      providerSubscriptionRef: null,
      identifier: 'purchase_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.refund.mockResolvedValueOnce({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toMatchObject({
      cancelSubscription: true,
      pending: false,
      cancelled: true,
      subscriptionId: 'sub_legacy',
      providerSubscriptionRef: null,
      subscriptionIdentifier: 'purchase_old',
    });

    // The customer resubscribed after an interrupted local delete; the legacy
    // row was upserted in place with a new vendor ref and purchase identifier.
    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_legacy',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_new',
      identifier: 'purchase_new',
      subscriptionTier: 'PRO',
      deletedAt: null,
    });
    subscriptionService.deleteSubscription.mockClear();
    audit.record.mockClear();
    capability.cancelNow.mockClear();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.subscription.changed' })
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          operatorDecision: 'cancelled',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('already cancelled by the operator refund')
    );
  });

  it('finishes interrupted local teardown for the same legacy row whose vendor ref is still null', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, audit, paymentEventRepository } = build();
    const legacy = {
      id: 'sub_legacy',
      provider: 'stripe',
      providerSubscriptionRef: null,
      identifier: 'purchase_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    };
    subscriptionService.getSubscription.mockResolvedValue(legacy);
    capability.refund.mockResolvedValueOnce({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toMatchObject({
      subscriptionId: 'sub_legacy',
      providerSubscriptionRef: null,
      subscriptionIdentifier: 'purchase_old',
    });
    subscriptionService.deleteSubscription.mockClear();
    audit.record.mockClear();
    capability.cancelNow.mockClear();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.subscription.changed',
        metadata: { status: 'deleted' },
      })
    );
  });

  it('preserves a finalized keep-active decision across a failed refund retry', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit, paymentEventRepository } = build();
    const live = {
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    };
    subscriptionService.getSubscription.mockResolvedValue(live);
    capability.refund.mockResolvedValueOnce({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'], false)).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: false,
    });
    const finalized = paymentEventRepository.refundDecisions.get('stripe:ch_1');
    expect(finalized).toMatchObject({
      cancelSubscription: false,
      pending: false,
      cancelled: false,
    });

    // A retry (single or mixed batch) must not overwrite/delete the finalized
    // decision when the vendor reports the charge as failed.
    capability.refund.mockResolvedValueOnce({ refunded: [], failed: ['ch_1', 'ch_2'] });
    await expect(service.refundCharges('org-1', ['ch_1', 'ch_2'])).resolves.toEqual({
      refunded: [],
      failed: ['ch_1', 'ch_2'],
      cancelled: false,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toBe(finalized);
    expect(paymentEventRepository.refundDecisions.has('stripe:ch_2')).toBe(false);

    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          autoRevoked: false,
          operatorDecision: 'keep',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('kept active by operator refund decision')
    );
  });

  it('preserves a finalized cancellation decision across a failed retry and delayed resubscribed webhook', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit, paymentEventRepository } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.refund.mockResolvedValueOnce({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });
    const finalized = paymentEventRepository.refundDecisions.get('stripe:ch_1');
    expect(finalized).toMatchObject({
      cancelSubscription: true,
      pending: false,
      cancelled: true,
    });

    capability.refund.mockResolvedValueOnce({ refunded: [], failed: ['ch_1'] });
    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: [],
      failed: ['ch_1'],
      cancelled: false,
    });
    expect(paymentEventRepository.refundDecisions.get('stripe:ch_1')).toBe(finalized);

    subscriptionService.getSubscription.mockResolvedValue({
      id: 'sub_new',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_new',
      subscriptionTier: 'PRO',
      deletedAt: null,
    });
    subscriptionService.deleteSubscription.mockClear();
    audit.record.mockClear();
    capability.cancelNow.mockClear();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.subscription.changed' })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('already cancelled by the operator refund')
    );
  });

  it('does not tear down a resubscribed live row when a delayed default-path refund webhook arrives', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit } = build();
    const oldSub = {
      id: 'sub_old',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_old',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    };
    subscriptionService.getSubscription.mockResolvedValue(oldSub);
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });

    // The customer later resubscribed under the same provider + customer ref.
    const newSub = {
      id: 'sub_new',
      provider: 'stripe',
      providerSubscriptionRef: 'sub_vendor_new',
      subscriptionTier: 'PRO',
      deletedAt: null,
    };
    subscriptionService.getSubscription.mockResolvedValue(newSub);
    subscriptionService.deleteSubscription.mockClear();
    audit.record.mockClear();
    capability.cancelNow.mockClear();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });
    warn.mockRestore();

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.subscription.changed' })
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          operatorDecision: 'cancelled',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('already cancelled by the operator refund')
    );
  });

  it('recognizes an already-cancelled default-path refund on the resulting webhook', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_live',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.refund.mockResolvedValue({ refunded: ['ch_1'], failed: [] });

    await expect(service.refundCharges('org-1', ['ch_1'])).resolves.toEqual({
      refunded: ['ch_1'],
      failed: [],
      cancelled: true,
    });
    // The HTTP path hard-deletes the row; simulate that state for the later webhook.
    subscriptionService.getSubscription.mockResolvedValue(null);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });
    warn.mockRestore();

    expect(capability.cancelNow).toHaveBeenCalledTimes(1);
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.refunded',
        metadata: expect.objectContaining({
          autoRevoked: false,
          operatorDecision: 'cancelled',
          chargeId: 'ch_1',
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining('already cancelled by the operator refund')
    );
    expect(notificationService.sendEmail.mock.calls[0][2]).not.toContain('left active');
  });

  it('revokes a live subscription and alerts the operator when a chargeback dispute opens', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, subscriptionService, notificationService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_live',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });

    await expect(service.applyEvent('stripe', disputeEvent())).resolves.toEqual({
      ok: true,
      revoked: true,
    });

    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/chargeback dispute/),
      expect.stringContaining('dp_1')
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.charge.disputed',
        metadata: expect.objectContaining({
          disputeId: 'dp_1',
          reason: 'fraudulent',
          autoRevoked: true,
        }),
      })
    );
  });

  it.each([
    [
      'PAYMENT.SALE.REFUNDED',
      'refunded',
      chargeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-1',
      }),
    ],
    [
      'PAYMENT.SALE.REVERSED',
      'refunded',
      chargeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-2',
      }),
    ],
    [
      'CUSTOMER.DISPUTE.CREATED',
      'disputed',
      disputeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-ABC',
        isAddon: false,
        providerChargeRef: 'SALE-3',
        providerDisputeRef: 'PP-D-1',
      }),
    ],
  ])('PayPal %s normalized event revokes the subscription and reaches the operator alert', async (_source, action, event) => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const cap = fakeCapability({ name: 'paypal' });
    const { service, capability, subscriptionService, notificationService, audit } = build(cap, {
      paymentId: 'I-ABC',
      paymentProvider: 'paypal',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'paypal',
      providerSubscriptionRef: 'I-ABC',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });

    await expect(service.applyEvent('paypal', event)).resolves.toEqual({
      ok: true,
      revoked: true,
    });

    expect(capability.cancelNow).toHaveBeenCalledWith('I-ABC');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('I-ABC', 'paypal');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: `billing.charge.${action}`,
        metadata: expect.objectContaining({
          provider: 'paypal',
          customerRef: 'I-ABC',
          chargeId: event.providerChargeRef,
          autoRevoked: true,
        }),
      })
    );
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      action === 'disputed'
        ? expect.stringMatching(/chargeback dispute/)
        : expect.stringMatching(/Billing alert: refund/),
      expect.stringContaining(String(event.providerChargeRef))
    );
  });

  it.each([
    [
      'PAYMENT.SALE.REFUNDED',
      'refunded',
      chargeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-OTHER',
        isAddon: false,
        providerChargeRef: 'SALE-1',
      }),
    ],
    [
      'PAYMENT.SALE.REVERSED',
      'refunded',
      chargeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-OTHER',
        isAddon: false,
        providerChargeRef: 'SALE-2',
      }),
    ],
    [
      'CUSTOMER.DISPUTE.CREATED',
      'disputed',
      disputeEvent({
        customerRef: 'I-ABC',
        providerSubscriptionRef: 'I-OTHER',
        isAddon: false,
        providerChargeRef: 'SALE-3',
        providerDisputeRef: 'PP-D-1',
      }),
    ],
  ])(
    'PayPal %s normalized event alerts without revoking when its subscription differs from the live row',
    async (_source, action, event) => {
      process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
      const cap = fakeCapability({ name: 'paypal' });
      const { service, capability, subscriptionService, notificationService, audit } = build(cap, {
        paymentId: 'I-ABC',
        paymentProvider: 'paypal',
      });
      subscriptionService.getSubscription.mockResolvedValue({
        provider: 'paypal',
        providerSubscriptionRef: 'I-ABC',
        subscriptionTier: 'TEAM',
        deletedAt: null,
      });

      await expect(service.applyEvent('paypal', event)).resolves.toEqual({
        ok: true,
        revoked: false,
      });

      expect(capability.cancelNow).not.toHaveBeenCalled();
      expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: `billing.charge.${action}`,
          metadata: expect.objectContaining({
            provider: 'paypal',
            customerRef: 'I-ABC',
            chargeId: event.providerChargeRef,
            autoRevoked: false,
          }),
        })
      );
      expect(notificationService.sendEmail).toHaveBeenCalledWith(
        'ops@example.com',
        action === 'disputed'
          ? expect.stringMatching(/chargeback dispute/)
          : expect.stringMatching(/Billing alert: refund/),
        expect.stringContaining(String(event.providerChargeRef))
      );
    }
  );

  it('still logs and audits when no operator alert address is configured', async () => {
    const { service, capability, notificationService, audit, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue(null);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(service.applyEvent('stripe', chargeEvent())).resolves.toEqual({
      ok: true,
      revoked: false,
    });

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(notificationService.sendEmail).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.charge.refunded' })
    );
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Billing operator alert \(refunded\)/));
    warn.mockRestore();
  });

  it('alerts and keeps the webhook retryable when revocation fails', async () => {
    process.env.ADMIN_NOTIFICATIONS_EMAIL = 'ops@example.com';
    const { service, capability, notificationService, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      providerSubscriptionRef: 'sub_live',
      subscriptionTier: 'TEAM',
      deletedAt: null,
    });
    capability.cancelNow.mockRejectedValue(new Error('stripe down'));

    await expect(service.applyEvent('stripe', disputeEvent())).rejects.toThrow('stripe down');

    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(notificationService.sendEmail).toHaveBeenCalledWith(
      'ops@example.com',
      expect.stringMatching(/chargeback dispute/),
      expect.stringContaining('cancellation failed')
    );
  });
});

describe('cancel + expiry', () => {
  it('explicit cancel passes the vendor cancelAt through; an immediate teardown drops the row', async () => {
    const { service, capability, subscriptionService, notificationService } = build();
    const cancelAt = new Date('2030-01-01');
    capability.setCancelAtPeriodEnd.mockResolvedValue({ cancelAt, cancelAtPeriodEnd: true, canceledNow: false });
    expect(await service.cancelAtPeriodEnd('org-1')).toEqual({ id: expect.any(String), cancel_at: cancelAt });
    expect(capability.setCancelAtPeriodEnd).toHaveBeenCalledWith('cus_1', true);
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();

    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', cancelAt: null });
    capability.setCancelAtPeriodEnd.mockResolvedValue({ cancelAt: null, cancelAtPeriodEnd: false, canceledNow: true });
    await service.cancelAtPeriodEnd('org-1');
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('cus_1', 'stripe');
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledWith('org-1', 'TEAM', expect.any(Date));
  });

  it('resume explicitly clears the vendor cancellation without notifying', async () => {
    const { service, capability, notificationService } = build();
    capability.setCancelAtPeriodEnd.mockResolvedValue({ cancelAt: null, cancelAtPeriodEnd: false, canceledNow: false });
    await service.resumeSubscription('org-1');
    expect(capability.setCancelAtPeriodEnd).toHaveBeenCalledWith('cus_1', false);
    expect(notificationService.notifySubscriptionCancellation).not.toHaveBeenCalled();
  });

  it('cancel/resume for an org with no customer is refused: no create, no provider call', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
    await expect(service.cancelAtPeriodEnd('org-1')).rejects.toThrow('No payment customer found for this organization');
    await expect(service.resumeSubscription('org-1')).rejects.toThrow('No payment customer found for this organization');
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.setCancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('a provider without period-end cancel keeps the row with cancelAt for the expiry cron', async () => {
    const cap = fakeCapability({ name: 'paypal', capabilities: { ...fakeCapability().capabilities, periodEndCancel: false } });
    const { service, capability, subscriptionService, notificationService } = build(cap, { paymentId: 'I-1', paymentProvider: 'paypal' });
    const cancelAt = new Date('2030-02-01');
    subscriptionService.getSubscription.mockResolvedValue({ subscriptionTier: 'TEAM', cancelAt: null });
    capability.setCancelAtPeriodEnd.mockResolvedValue({ cancelAt, cancelAtPeriodEnd: false, canceledNow: false });
    await service.cancelAtPeriodEnd('org-1');
    expect(subscriptionService.setCancelAt).toHaveBeenCalledWith('org-1', cancelAt);
    expect(notificationService.notifySubscriptionCancellation).toHaveBeenCalledWith('org-1', 'TEAM', cancelAt);
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('expireCanceledSubscriptions tears each expired row down exactly once', async () => {
    const { service, subscriptionService, paymentEventRepository } = build(fakeCapability({ name: 'paypal' }), { paymentId: 'I-1', paymentProvider: 'paypal' });
    const past = new Date('2020-01-01');
    // Stripe and manual rows never reach the cron (excluded at the query).
    subscriptionService.findExpiredCancellations.mockResolvedValue([
      { id: 's1', organizationId: 'org-1', provider: 'paypal', cancelAt: past, organization: { id: 'org-1', paymentId: 'I-1', paymentProvider: 'paypal' } },
    ]);
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 1, tornDown: 1, failed: 0, staleStripe: 0 });
    expect(subscriptionService.markExpiryChecked).toHaveBeenCalledWith('org-1', expect.any(Date));
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledTimes(1);
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('I-1', 'paypal');
    expect(paymentEventRepository.record).toHaveBeenCalledWith(`expiry:s1:${past.getTime()}`, 'subscription.expired', 'paypal');
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 1, tornDown: 0, failed: 0, staleStripe: 0 });
  });

  it('counts and warns about Stripe rows past cancelAt with no teardown webhook, without touching them', async () => {
    const { service, subscriptionService } = build();
    const past = new Date('2020-01-01');
    subscriptionService.findStaleStripeCancellations.mockResolvedValue({
      count: 2,
      sample: [
        { id: 's7', organizationId: 'org-7', cancelAt: past },
        { id: 's8', organizationId: 'org-8', cancelAt: past },
      ],
    });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 0, tornDown: 0, failed: 0, staleStripe: 2 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/2 Stripe subscription[\s\S]*s7[\s\S]*s8/));
    expect(subscriptionService.markStaleStripeChecked).toHaveBeenCalledWith('org-7', expect.any(Date));
    expect(subscriptionService.markStaleStripeChecked).toHaveBeenCalledWith('org-8', expect.any(Date));
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a failing stale-Stripe read is non-fatal', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.findStaleStripeCancellations.mockRejectedValue(new Error('db hiccup'));
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 0, tornDown: 0, failed: 0, staleStripe: 0 });
  });

  it('a failed stale-Stripe stamp is non-fatal and still stamps the rest of the sample', async () => {
    const { service, subscriptionService } = build();
    const past = new Date('2020-01-01');
    subscriptionService.findStaleStripeCancellations.mockResolvedValue({
      count: 2,
      sample: [
        { id: 's7', organizationId: 'org-7', cancelAt: past },
        { id: 's8', organizationId: 'org-8', cancelAt: past },
      ],
    });
    subscriptionService.markStaleStripeChecked.mockRejectedValueOnce(new Error('stamp failed'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 0, tornDown: 0, failed: 0, staleStripe: 2 });
    expect(subscriptionService.markStaleStripeChecked).toHaveBeenCalledWith('org-8', expect.any(Date));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Failed to stamp stale-Stripe check for subscription s7/));
    warn.mockRestore();
  });

  it('expireCanceledSubscriptions survives one bad row and still tears down the rest', async () => {
    const { service, subscriptionService, config } = build(fakeCapability({ name: 'paypal' }), { paymentId: 'I-2', paymentProvider: 'paypal' });
    const past = new Date('2020-01-01');
    subscriptionService.findExpiredCancellations.mockResolvedValue([
      { id: 's1', organizationId: 'org-9', provider: 'razorpay', cancelAt: past, organization: { id: 'org-9', paymentId: 'rz_1', paymentProvider: 'razorpay' } },
      { id: 's2', organizationId: 'org-1', provider: 'paypal', cancelAt: past, organization: { id: 'org-1', paymentId: 'I-2', paymentProvider: 'paypal' } },
    ]);
    config.resolve.mockImplementation((id: string) => {
      if (id !== 'paypal') throw new Error(`not configured: ${id}`);
      return fakeCapability({ name: 'paypal' });
    });
    expect(await service.expireCanceledSubscriptions()).toEqual({ checked: 2, tornDown: 1, failed: 1, staleStripe: 0 });
    expect(subscriptionService.deleteSubscription).toHaveBeenCalledWith('I-2', 'paypal');
  });
});

describe('add-on cancellation', () => {
  it('an org with no customer is a no-op: no create, no provider call', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), { paymentId: null, paymentProvider: null });
    expect(await service.cancelAddon('org-1', 'storage')).toEqual({ ok: true });
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.cancelAddon).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
    expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
  });

  it('cancels against the existing customer and resyncs the add-on tallies', async () => {
    const { service, capability, subscriptionService } = build();
    capability.listAddonQuantities.mockResolvedValue({ storage: 0 });
    expect(await service.cancelAddon('org-1', 'storage')).toEqual({ ok: true });
    expect(capability.ensureCustomer).not.toHaveBeenCalled();
    expect(capability.cancelAddon).toHaveBeenCalledWith('cus_1', 'storage');
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith('org-1', expect.objectContaining({ extraStorageGb: 0 }));
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });

  it('prunes excess channels and seats when cancelling an add-on lowers its synced quantity', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      extraChannels: addonPackSize('channels'),
      extraTeamMembers: addonPackSize('team_seats'),
    });
    capability.listAddonQuantities.mockResolvedValue({});
    expect(await service.cancelAddon('org-1', 'channels')).toEqual({ ok: true });
    expect(subscriptionService.updateAddonQuantities).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ extraChannels: 0, extraTeamMembers: 0 }),
    );
    expect(subscriptionService.pruneToPlanLimits).toHaveBeenCalledWith('org-1');
  });
});

describe('add-on changes', () => {
  it('refuses to buy or change an add-on (409) while the subscription is scheduled to cancel', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      isLifetime: false,
      cancelAt: new Date('2030-01-01'),
    });

    await expect(service.createOrUpdateAddon('org-1', 'storage', 2)).rejects.toMatchObject({
      status: 409,
    });
    expect(capability.upsertAddon).not.toHaveBeenCalled();
    expect(subscriptionService.updateAddonQuantities).not.toHaveBeenCalled();
  });

  it('still allows add-on changes when no cancellation is scheduled', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      isLifetime: false,
      cancelAt: null,
    });

    expect(await service.createOrUpdateAddon('org-1', 'storage', 2)).toEqual({ ok: true });
    expect(capability.upsertAddon).toHaveBeenCalledWith('cus_1', expect.objectContaining({ type: 'storage' }), 2);
  });

  it('keeps rejecting add-ons for lifetime organizations', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({ isLifetime: true, cancelAt: null });

    await expect(service.createOrUpdateAddon('org-1', 'storage', 2)).rejects.toMatchObject({
      status: 400,
    });
    expect(capability.upsertAddon).not.toHaveBeenCalled();
  });
});

describe('lifetime codes', () => {
  it('redeems a code minted by CodesService and records its plaintext as used', async () => {
    const { service, subscriptionService } = build();
    const code = new CodesService().mintLifetimeCodes(1)[0];

    expect(await service.lifetimeDeal(ORG.id, code)).toEqual({ success: true });

    const plaintext = AuthService.fixedDecryption(code);
    expect(subscriptionService.getCode).toHaveBeenCalledWith(plaintext);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      expect.any(String),
      ORG.id,
      pricing.AGENCY.channel,
      'AGENCY',
      'MONTHLY',
      null,
      plaintext,
      ORG.id,
      MANUAL_PROVIDER
    );
  });

  it('refuses a code that has already been recorded as used', async () => {
    const { service, subscriptionService } = build();
    const code = new CodesService().mintLifetimeCodes(1)[0];
    subscriptionService.getCode.mockResolvedValue({ id: 'used-1' });

    expect(await service.lifetimeDeal(ORG.id, code)).toEqual({ success: false });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
  });
});

describe('organization deletion cancellation', () => {
  it('cancels a live vendor subscription through cancelNow and leaves local rows for teardown', async () => {
    const { service, capability, subscriptionService, organizationService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });

    await service.cancelForOrganizationDeletion('org-1');

    expect(organizationService.getOrgById).toHaveBeenCalledWith('org-1');
    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it.each([
    ['manual grant', { provider: MANUAL_PROVIDER, isLifetime: false, deletedAt: null }],
    ['lifetime code', { provider: MANUAL_PROVIDER, isLifetime: true, deletedAt: null }],
    ['soft-deleted row', { provider: 'stripe', isLifetime: false, deletedAt: new Date() }],
  ])('makes no vendor call for a %s', async (_label, subscription) => {
    const { service, capability, subscriptionService, organizationService } = build();
    subscriptionService.getSubscription.mockResolvedValue(subscription);

    await service.cancelForOrganizationDeletion('org-1');

    expect(organizationService.getOrgById).not.toHaveBeenCalled();
    expect(capability.cancelNow).not.toHaveBeenCalled();
  });

  it('makes no vendor call when the organization has no subscription', async () => {
    const { service, capability, organizationService } = build();

    await service.cancelForOrganizationDeletion('org-1');

    expect(organizationService.getOrgById).not.toHaveBeenCalled();
    expect(capability.cancelNow).not.toHaveBeenCalled();
  });

  it('proceeds when the vendor reports there is nothing left to cancel', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });
    capability.cancelNow.mockResolvedValue({ canceled: false });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).resolves.toBeUndefined();
    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
  });

  it('refuses with a clear error when the vendor cancellation fails', async () => {
    const { service, capability, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });
    capability.cancelNow.mockRejectedValue(new Error('stripe unavailable'));

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(
      "Failed to cancel the organization's stripe subscription: stripe unavailable. Cancel it at stripe before deleting the organization."
    );
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
  });

  it('refuses when the bound provider is no longer configured', async () => {
    const { service, capability, config, subscriptionService } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });
    config.tryResolve.mockReturnValue(null);

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/no longer configured/);
    expect(capability.cancelNow).not.toHaveBeenCalled();
  });

  it('refuses when the provider cannot cancel the subscription', async () => {
    const { service, capability, subscriptionService } = build(
      fakeCapability({ cancelNow: undefined })
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/Postmill cannot cancel/);
    expect(capability.cancelNow).toBeUndefined();
  });

  it('refuses when the organization has no matching customer reference', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), {
      paymentProvider: 'paypal',
      paymentId: 'I-1',
    });
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/no stripe customer reference is stored/);
    expect(capability.cancelNow).not.toHaveBeenCalled();
  });

  it('deletes a store organization whose vendor state is canceled even though cancelNow is unavailable', async () => {
    const fetchSubscriptionState = vi.fn().mockResolvedValue(state({ status: 'canceled' }));
    const { service, subscriptionService } = build(
      fakeCapability({ name: 'apple', cancelNow: undefined, fetchSubscriptionState }),
      { paymentProvider: 'apple', paymentId: '2000000123' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'apple',
      isLifetime: false,
      deletedAt: null,
      cancelAt: null,
      gracePeriodEnd: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).resolves.toBeUndefined();
    expect(fetchSubscriptionState).toHaveBeenCalledWith({ customerRef: '2000000123' });
  });

  it('deletes a stale store organization when the vendor has no live state and the row cannot bill', async () => {
    const fetchSubscriptionState = vi.fn().mockResolvedValue(null);
    const { service, subscriptionService } = build(
      fakeCapability({ name: 'google', cancelNow: undefined, fetchSubscriptionState }),
      { paymentProvider: 'google', paymentId: 'purchase-token' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      isLifetime: false,
      deletedAt: null,
      cancelAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      gracePeriodEnd: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).resolves.toBeUndefined();
    expect(fetchSubscriptionState).toHaveBeenCalledWith({ customerRef: 'purchase-token' });
  });

  it('refuses a genuinely live store subscription when cancelNow is unavailable', async () => {
    const fetchSubscriptionState = vi.fn().mockResolvedValue(state({ status: 'active' }));
    const { service, subscriptionService } = build(
      fakeCapability({ name: 'apple', cancelNow: undefined, fetchSubscriptionState }),
      { paymentProvider: 'apple', paymentId: '2000000456' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'apple',
      isLifetime: false,
      deletedAt: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/Postmill cannot cancel/);
    expect(fetchSubscriptionState).toHaveBeenCalledWith({ customerRef: '2000000456' });
  });

  it.each([
    ['apple', '2000000789'],
    ['google', 'play-purchase-token'],
  ])(
    'deletes a %s store organization whose auto-renew is off with paid time left',
    async (provider, paymentId) => {
      const cancelAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const fetchSubscriptionState = vi
        .fn()
        .mockResolvedValue(state({ status: 'active', cancelAt }));
      const { service, subscriptionService } = build(
        fakeCapability({ name: provider, cancelNow: undefined, fetchSubscriptionState }),
        { paymentProvider: provider, paymentId }
      );
      subscriptionService.getSubscription.mockResolvedValue({
        provider,
        isLifetime: false,
        deletedAt: null,
        cancelAt,
        gracePeriodEnd: null,
      });

      await expect(
        service.cancelForOrganizationDeletion('org-1')
      ).resolves.toBeUndefined();
      expect(fetchSubscriptionState).toHaveBeenCalledWith({ customerRef: paymentId });
    }
  );

  it('still refuses a store subscription that auto-renews with paid time left', async () => {
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const fetchSubscriptionState = vi
      .fn()
      .mockResolvedValue(state({ status: 'active', cancelAt: null, expiresAt }));
    const { service, subscriptionService } = build(
      fakeCapability({ name: 'google', cancelNow: undefined, fetchSubscriptionState }),
      { paymentProvider: 'google', paymentId: 'renewing-purchase-token' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      isLifetime: false,
      deletedAt: null,
      cancelAt: null,
      gracePeriodEnd: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/Postmill cannot cancel/);
    expect(fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'renewing-purchase-token',
    });
  });

  it('treats an absent store state with a live local dunning grace as live', async () => {
    const fetchSubscriptionState = vi.fn().mockResolvedValue(null);
    const { service, subscriptionService } = build(
      fakeCapability({ name: 'google', cancelNow: undefined, fetchSubscriptionState }),
      { paymentProvider: 'google', paymentId: 'dunning-token' }
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'google',
      isLifetime: false,
      deletedAt: null,
      cancelAt: null,
      gracePeriodEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/Postmill cannot cancel/);
  });

  it('refuses deletion when the live vendor-state lookup fails', async () => {
    const fetchSubscriptionState = vi.fn().mockRejectedValue(new Error('store outage'));
    const { service, capability, subscriptionService } = build(
      fakeCapability({ fetchSubscriptionState })
    );
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      isLifetime: false,
      deletedAt: null,
    });

    await expect(
      service.cancelForOrganizationDeletion('org-1')
    ).rejects.toThrow(/Could not verify.*store outage/);
    expect(capability.cancelNow).not.toHaveBeenCalled();
  });
});

describe('operator plan grants', () => {
  it('records one audit row with the operator and the before/after plan', async () => {
    const { service, capability, subscriptionService, audit } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state());
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'PRO',
      provider: 'stripe',
      deletedAt: null,
    });

    await service.grantSubscription('org-1', 'user-1', 'TEAM');

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      action: 'billing.subscription.granted',
      resource: 'subscription',
      resourceId: 'org-1',
      resourceName: 'TEAM',
      metadata: {
        tier: 'TEAM',
        previousTier: 'PRO',
        previousProvider: 'stripe',
        cancelledVendorSubscription: {
          provider: 'stripe',
          customerRef: 'cus_1',
        },
      },
    });
  });

  it('records a null previous plan and cancelled vendor for an unbound org', async () => {
    const { service, subscriptionService, audit } = build(fakeCapability(), {
      paymentId: null,
      paymentProvider: null,
    });

    await service.grantSubscription('org-1', 'user-1', 'AGENCY');

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        metadata: {
          tier: 'AGENCY',
          previousTier: null,
          previousProvider: null,
          cancelledVendorSubscription: null,
        },
      })
    );
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'AGENCY'
    );
  });

  it('does not fail a completed grant when the audit write fails', async () => {
    const { service, subscriptionService, audit } = build(fakeCapability(), {
      paymentId: null,
      paymentProvider: null,
    });
    audit.record.mockRejectedValue(new Error('audit down'));

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).resolves.toBeUndefined();
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'TEAM'
    );
  });

  it('refuses a grant to a lifetime org without a vendor call, a rebind or an audit row', async () => {
    const { service, capability, subscriptionService, audit } = build();
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'AGENCY',
      provider: 'manual',
      isLifetime: true,
      deletedAt: null,
    });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/lifetime plan/);
    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each(['active', 'trialing', 'past_due', 'incomplete'])(
    'cancels a %s vendor subscription before rebinding the org to the manual plan',
    async (status) => {
      const { service, capability, subscriptionService } = build();
      capability.fetchSubscriptionState.mockResolvedValue(state({ status }));

      await service.grantSubscription('org-1', 'user-1', 'TEAM');

      expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
        customerRef: 'cus_1',
      });
      expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
      const cancelOrder = capability.cancelNow.mock.invocationCallOrder[0];
      const grantOrder =
        subscriptionService.addSubscription.mock.invocationCallOrder[0];
      expect(cancelOrder).toBeLessThan(grantOrder);
      expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'TEAM'
      );
    }
  );

  it('does not call the vendor again for an already-canceled subscription and grants over the stale row', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state({ status: 'canceled' }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await service.grantSubscription('org-1', 'user-1', 'PRO');

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Vendor stripe reports no live subscription.*stale local row/)
    );
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'PRO'
    );
    warn.mockRestore();
  });

  it('grants over the stale row without a Starter teardown when the vendor has nothing left to cancel', async () => {
    const { service, capability, subscriptionService } = build();
    // The deleted webhook was missed: no live vendor subscription, but the
    // local row still looks live.
    capability.fetchSubscriptionState.mockResolvedValue(null);
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      deletedAt: null,
      gracePeriodEnd: null,
      cancelAt: null,
    });
    capability.cancelNow.mockResolvedValue({ canceled: false });
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await service.grantSubscription('org-1', 'user-1', 'TEAM');

    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Vendor stripe reports no live subscription.*stale local row/)
    );
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'TEAM'
    );
    warn.mockRestore();
  });

  it('still refuses the grant when the vendor auth check fails', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockRejectedValue(new Error('Invalid API Key provided'));
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      deletedAt: null,
      gracePeriodEnd: null,
      cancelAt: null,
    });
    capability.cancelNow.mockRejectedValue(new Error('Invalid API Key provided'));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/Invalid API Key/);
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('makes no vendor call when the org has no vendor binding', async () => {
    const { service, capability, subscriptionService } = build(fakeCapability(), {
      paymentId: null,
      paymentProvider: null,
    });

    await service.grantSubscription('org-1', 'user-1', 'AGENCY');

    expect(capability.fetchSubscriptionState).not.toHaveBeenCalled();
    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'AGENCY'
    );
  });

  it('refuses the grant when the provider cannot cancel the live subscription', async () => {
    const { service, capability, subscriptionService, audit } = build(
      fakeCapability({ cancelNow: undefined })
    );
    capability.fetchSubscriptionState.mockResolvedValue(state());

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/Postmill cannot cancel/);
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('tells the operator the customer must cancel a store subscription and waits for expiry', async () => {
    const { service, capability, subscriptionService } = build(
      fakeCapability({ name: 'apple', cancelNow: undefined }),
      { paymentProvider: 'apple', paymentId: '2000000123' }
    );
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ status: 'active', cancelAt: new Date('2030-01-01') })
    );

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(
      'The organization has a live apple subscription that Postmill cannot cancel. The customer must cancel it in their apple subscription settings; grant the plan after it has expired.'
    );
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: '2000000123',
    });
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
  });

  it('refuses the grant when the vendor cancellation fails', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state());
    capability.cancelNow.mockRejectedValue(new Error('stripe unavailable'));

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/stripe unavailable/);
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
  });

  it('cancels a dunning subscription the live read hides (Stripe excludes past_due)', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(null);
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      deletedAt: null,
      gracePeriodEnd: new Date('2030-01-01'),
      cancelAt: null,
    });

    await service.grantSubscription('org-1', 'user-1', 'TEAM');

    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.addSubscription).toHaveBeenCalled();
  });

  it('does not call the vendor when the live read is null and no vendor row remains', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockResolvedValue(null);
    subscriptionService.getSubscription.mockResolvedValue(null);

    await service.grantSubscription('org-1', 'user-1', 'TEAM');

    expect(capability.cancelNow).not.toHaveBeenCalled();
    expect(subscriptionService.addSubscription).toHaveBeenCalled();
  });

  it('refuses the grant when the bound provider is no longer configured and a vendor row remains', async () => {
    const { service, config, subscriptionService } = build();
    config.tryResolve.mockReturnValue(null);
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      deletedAt: null,
    });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/no longer configured/);
    expect(subscriptionService.addSubscription).not.toHaveBeenCalled();
  });

  it('falls back to the row when the live vendor state cannot be read', async () => {
    const { service, capability, subscriptionService } = build();
    capability.fetchSubscriptionState.mockRejectedValue(new Error('read failed'));
    subscriptionService.getSubscription.mockResolvedValue({
      provider: 'stripe',
      deletedAt: null,
      gracePeriodEnd: null,
      cancelAt: null,
    });

    await service.grantSubscription('org-1', 'user-1', 'TEAM');

    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.addSubscription).toHaveBeenCalled();
  });

  it('persists a grant intent before cancellation and records a failed local write', async () => {
    const { service, capability, subscriptionService, grantIntent, audit } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state());
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'PRO',
      provider: 'stripe',
      deletedAt: null,
    });
    subscriptionService.addSubscription.mockRejectedValue(new Error('local write failed'));

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(
      /Cancelled the organization's stripe subscription cus_1, but the manual plan grant failed: local write failed/
    );

    expect(grantIntent.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        tier: 'TEAM',
        previousPaymentId: 'cus_1',
        previousPaymentProvider: 'stripe',
        previousTier: 'PRO',
        previousProvider: 'stripe',
        vendorProvider: 'stripe',
        vendorCustomerRef: 'cus_1',
      })
    );
    expect(grantIntent.begin.mock.invocationCallOrder[0]).toBeLessThan(
      capability.cancelNow.mock.invocationCallOrder[0]
    );
    expect(capability.cancelNow).toHaveBeenCalledTimes(1);
    expect(grantIntent.markVendorCanceled).toHaveBeenCalledWith(
      'org-1',
      'stripe',
      'cus_1'
    );
    expect(grantIntent.recordFailure).toHaveBeenCalledWith(
      'org-1',
      'local write failed'
    );
    expect(grantIntent.clear).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(subscriptionService.deleteSubscription).not.toHaveBeenCalled();
    expect(subscriptionService.updateCustomerId).not.toHaveBeenCalled();
  });

  it('reconciles a cancelled vendor grant intent on retry and completes the intended grant', async () => {
    const { service, capability, subscriptionService, grantIntent, audit } = build();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    capability.fetchSubscriptionState
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(state({ status: 'canceled' }));
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'PRO',
      provider: 'stripe',
      deletedAt: null,
    });
    subscriptionService.addSubscription
      .mockRejectedValueOnce(new Error('local write failed'))
      .mockResolvedValueOnce({ ok: true });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/pending grant intent was recorded/);

    // The retry finds the durable intent after the earlier cancellation.
    grantIntent.get.mockResolvedValue({
      organizationId: 'org-1',
      userId: 'user-1',
      tier: 'TEAM',
      status: 'vendor_canceled',
      previousPaymentId: 'cus_1',
      previousPaymentProvider: 'stripe',
      previousTier: 'PRO',
      previousProvider: 'stripe',
      vendorProvider: 'stripe',
      vendorCustomerRef: 'cus_1',
      vendorCanceledAt: new Date('2030-01-01'),
    });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).resolves.toEqual({ ok: true });

    // The retry re-verifies vendor state before skipping cancellation; the
    // vendor confirms it is canceled, so cancelNow is not repeated. The original
    // previous plan/binding is retained in the audit row and the intent is
    // cleared after the local write.
    expect(capability.fetchSubscriptionState).toHaveBeenCalledTimes(2);
    expect(capability.cancelNow).toHaveBeenCalledTimes(1);
    expect(grantIntent.begin).toHaveBeenLastCalledWith(
      expect.objectContaining({ resumeVendorCancellation: true })
    );
    expect(subscriptionService.addSubscription).toHaveBeenCalledTimes(2);
    expect(subscriptionService.addSubscription).toHaveBeenLastCalledWith(
      'org-1',
      'user-1',
      'TEAM'
    );
    expect(audit.record).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      action: 'billing.subscription.granted',
      resource: 'subscription',
      resourceId: 'org-1',
      resourceName: 'TEAM',
      metadata: {
        tier: 'TEAM',
        previousTier: 'PRO',
        previousProvider: 'stripe',
        cancelledVendorSubscription: {
          provider: 'stripe',
          customerRef: 'cus_1',
        },
      },
    });
    expect(grantIntent.clear).toHaveBeenCalledWith('org-1');
    warn.mockRestore();
  });

  it('re-cancels a new live vendor subscription under the same customer ref on retry', async () => {
    const { service, capability, subscriptionService, grantIntent, audit } = build();
    capability.fetchSubscriptionState.mockResolvedValue(
      state({ providerSubscriptionRef: 'sub_new' })
    );
    subscriptionService.getSubscription.mockResolvedValue({
      subscriptionTier: 'PRO',
      provider: 'stripe',
      deletedAt: null,
    });
    subscriptionService.addSubscription
      .mockRejectedValueOnce(new Error('local write failed'))
      .mockResolvedValueOnce({ ok: true });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).rejects.toThrow(/pending grant intent was recorded/);

    // Before the operator retries, the customer starts a new subscription
    // under the same Stripe customer ref. The retry must not trust the old
    // vendor_canceled marker and leave that new subscription billing.
    grantIntent.get.mockResolvedValue({
      organizationId: 'org-1',
      userId: 'user-1',
      tier: 'TEAM',
      status: 'vendor_canceled',
      previousPaymentId: 'cus_1',
      previousPaymentProvider: 'stripe',
      previousTier: 'PRO',
      previousProvider: 'stripe',
      vendorProvider: 'stripe',
      vendorCustomerRef: 'cus_1',
      vendorCanceledAt: new Date('2030-01-01'),
    });

    await expect(
      service.grantSubscription('org-1', 'user-1', 'TEAM')
    ).resolves.toEqual({ ok: true });

    expect(capability.fetchSubscriptionState).toHaveBeenCalledTimes(2);
    expect(capability.cancelNow).toHaveBeenCalledTimes(2);
    expect(capability.cancelNow).toHaveBeenLastCalledWith('cus_1');
    expect(
      capability.cancelNow.mock.invocationCallOrder[1]
    ).toBeLessThan(subscriptionService.addSubscription.mock.invocationCallOrder[1]);
    expect(subscriptionService.addSubscription).toHaveBeenCalledTimes(2);
    expect(subscriptionService.addSubscription).toHaveBeenLastCalledWith(
      'org-1',
      'user-1',
      'TEAM'
    );
    expect(grantIntent.markVendorCanceled).toHaveBeenCalledTimes(2);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          tier: 'TEAM',
          previousTier: 'PRO',
          previousProvider: 'stripe',
          cancelledVendorSubscription: {
            provider: 'stripe',
            customerRef: 'cus_1',
          },
        }),
      })
    );
    expect(grantIntent.clear).toHaveBeenCalledWith('org-1');
  });

  it('does not resume a stale intent after the org moved on to a new vendor binding', async () => {
    const { service, capability, subscriptionService, grantIntent } = build();
    capability.fetchSubscriptionState.mockResolvedValue(state());
    subscriptionService.getSubscription.mockResolvedValue(null);
    grantIntent.get.mockResolvedValue({
      organizationId: 'org-1',
      userId: 'user-1',
      tier: 'TEAM',
      previousPaymentId: 'cus_old',
      previousPaymentProvider: 'stripe',
      previousTier: 'PRO',
      previousProvider: 'stripe',
      vendorProvider: 'stripe',
      vendorCustomerRef: 'cus_old',
      vendorCanceledAt: new Date('2030-01-01'),
    });

    await service.grantSubscription('org-1', 'user-1', 'AGENCY');

    expect(grantIntent.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        previousPaymentId: 'cus_1',
        previousPaymentProvider: 'stripe',
        vendorCustomerRef: 'cus_1',
      })
    );
    expect(grantIntent.begin.mock.calls[0][0]).not.toHaveProperty(
      'resumeVendorCancellation'
    );
    expect(capability.fetchSubscriptionState).toHaveBeenCalledWith({
      customerRef: 'cus_1',
    });
    expect(capability.cancelNow).toHaveBeenCalledWith('cus_1');
    expect(subscriptionService.addSubscription).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'AGENCY'
    );
  });
});

describe('checkSubscription + native verify', () => {
  it('returns 2 from the DB, else pulls from the provider ref, else maps checkoutStatus', async () => {
    const { service, capability, subscriptionService, org } = build(fakeCapability({ name: 'paypal', pullSubscription: vi.fn() }), { paymentId: null, paymentProvider: null });
    subscriptionService.checkSubscription.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    capability.pullSubscription.mockResolvedValue([activated({ customerRef: 'I-9', orgIdHint: 'org-1' })]);
    expect(await service.checkSubscription(org as any, 'u1', 'I-9')).toBe(2);
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalled();

    subscriptionService.checkSubscription.mockResolvedValue(false);
    capability.pullSubscription.mockResolvedValue([]);
    capability.checkoutStatus.mockResolvedValue('canceled');
    expect(await service.checkSubscription(org as any, 'u1', 'I-9')).toBe(1);
    capability.checkoutStatus.mockResolvedValue('pending');
    expect(await service.checkSubscription(org as any, 'u1')).toBe(0);
  });

  it('verifyNativePurchase only accepts native providers and applies what the store confirms', async () => {
    const native = fakeCapability({ name: 'apple', capabilities: { ...fakeCapability().capabilities, checkoutMode: 'native' }, verifyPurchase: vi.fn() });
    const { service, capability, subscriptionService, org } = build(native, { paymentId: null, paymentProvider: null });
    capability.verifyPurchase.mockResolvedValue([activated({ customerRef: 'otx_1', orgIdHint: 'org-1' })]);
    subscriptionService.getSubscription.mockResolvedValueOnce(null).mockResolvedValue({ subscriptionTier: 'TEAM' });
    expect(await service.verifyNativePurchase(org as any, 'apple', { jws: 'x' })).toEqual({ ok: true, tier: 'TEAM' });
    expect(subscriptionService.updateCustomerId).toHaveBeenCalledWith('org-1', 'otx_1', 'apple');

    const web = build();
    await expect(web.service.verifyNativePurchase(org as any, 'stripe', {})).rejects.toBeInstanceOf(PaymentsUnsupportedOperationError);

    capability.verifyPurchase.mockRejectedValue(new PaymentsWebhookVerificationError('bad receipt'));
    await expect(service.verifyNativePurchase(org as any, 'apple', { jws: 'x' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('lifetimeDeal', () => {
  it('answers 400 with a distinguishable code when the org already has a non-lifetime subscription', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({ isLifetime: false });
    await expect(service.lifetimeDeal('org-1', 'code')).rejects.toMatchObject({
      status: 400,
      response: { error: 'billing_already_subscribed' },
    });
    expect(subscriptionService.getCode).not.toHaveBeenCalled();
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
  });
  const plainCode = 'lifetime-race-code';
  const encryptedCode = () => AuthService.fixedEncryption(plainCode);

  it('grants AGENCY and records the decrypted code', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.createOrUpdateSubscription.mockResolvedValue(undefined);

    await expect(service.lifetimeDeal('org-1', encryptedCode())).resolves.toEqual({
      success: true,
    });
    expect(subscriptionService.createOrUpdateSubscription).toHaveBeenCalledWith(
      false,
      expect.any(String),
      'org-1',
      pricing.AGENCY.channel,
      'AGENCY',
      'MONTHLY',
      null,
      plainCode,
      'org-1',
      'manual'
    );
  });

  it('rejects a code the pre-check finds already used', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getCode.mockResolvedValue({ id: 'used', code: plainCode });

    await expect(service.lifetimeDeal('org-1', encryptedCode())).resolves.toEqual({
      success: false,
    });
    expect(subscriptionService.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('reports failure when a concurrent request won the unique insert', async () => {
    const { service, subscriptionService } = build();
    // Both requests pass the pre-check — the race window. The repository's
    // unique-code insert loses and resolves false after rolling back.
    subscriptionService.getCode.mockResolvedValue(null);
    subscriptionService.createOrUpdateSubscription.mockResolvedValue(false);

    await expect(service.lifetimeDeal('org-1', encryptedCode())).resolves.toEqual({
      success: false,
    });
  });

  it('rejects a code that cannot be decrypted', async () => {
    const { service, subscriptionService } = build();

    await expect(service.lifetimeDeal('org-1', 'not-a-code')).resolves.toEqual({
      success: false,
    });
    expect(subscriptionService.getCode).not.toHaveBeenCalled();
  });

  it('refuses to replace an existing non-lifetime subscription', async () => {
    const { service, subscriptionService } = build();
    subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
      subscriptionTier: 'TEAM',
      isLifetime: false,
    });

    await expect(service.lifetimeDeal('org-1', encryptedCode())).rejects.toThrow(
      'You already have a non lifetime subscription'
    );
    expect(subscriptionService.getCode).not.toHaveBeenCalled();
  });
});
