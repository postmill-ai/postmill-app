import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASSISTANT_NOT_INCLUDED_REPLY,
  checkAssistantAccess,
} from './assistant-access';

const HOUR = 60 * 60 * 1000;
const at = (ms: number) => new Date(Date.now() + ms);
const serviceWith = (subscription: unknown) =>
  ({
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(subscription),
  }) as any;

describe('checkAssistantAccess', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows a live plan with the assistant entitlement', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

    await expect(
      checkAssistantAccess(serviceWith({ subscriptionTier: 'PRO' }), 'org-1')
    ).resolves.toEqual({ allowed: true });
  });

  it('allows grace and cancelAt still inside the slack window', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

    await expect(
      checkAssistantAccess(
        serviceWith({ subscriptionTier: 'PRO', gracePeriodEnd: at(HOUR) }),
        'org-1'
      )
    ).resolves.toEqual({ allowed: true });
    await expect(
      checkAssistantAccess(
        serviceWith({ subscriptionTier: 'PRO', cancelAt: at(-HOUR) }),
        'org-1'
      )
    ).resolves.toEqual({ allowed: true });
  });

  it.each([
    ['free STARTER plan', { subscriptionTier: 'STARTER' }],
    ['missing subscription row', null],
    ['soft-deleted subscription', { subscriptionTier: 'PRO', deletedAt: at(-HOUR) }],
    ['lapsed grace window', { subscriptionTier: 'PRO', gracePeriodEnd: at(-1) }],
    ['more than 24h past cancelAt', { subscriptionTier: 'PRO', cancelAt: at(-25 * HOUR) }],
  ])('refuses %s on a hosted deployment with the fixed plan reason', async (_label, subscription) => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

    const result = await checkAssistantAccess(serviceWith(subscription), 'org-1');

    expect(result).toEqual({
      allowed: false,
      reason: ASSISTANT_NOT_INCLUDED_REPLY,
    });
  });

  it('self-host (billing disabled) stays allowed without reading a subscription', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', '');
    const service = serviceWith(null);

    await expect(checkAssistantAccess(service, 'org-1')).resolves.toEqual({
      allowed: true,
    });
    expect(service.getSubscriptionByOrganizationId).not.toHaveBeenCalled();
  });
});
