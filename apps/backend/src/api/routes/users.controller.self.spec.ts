import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;

function subscriptionFixture(
  tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
  extra: Record<string, unknown> = {}
) {
  return {
    subscriptionTier: tier,
    totalChannels: pricing[tier].channel,
    isLifetime: false,
    gracePeriodEnd: null,
    cancelAt: null,
    deletedAt: null,
    extraStorageGb: 0,
    extraVideoExports: 0,
    extraChannels: 0,
    extraTeamMembers: 0,
    extraPosts: 0,
    extraBrandKits: 0,
    extraWebhooks: 0,
    extraCompetitors: 0,
    limitOverrides: null,
    ...extra,
  };
}

function buildController(subscription: unknown) {
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(subscription),
  };
  const userService = {
    getProfileByUserId: vi.fn().mockResolvedValue(null),
  };
  const controller = new UsersController(
    subscriptionService as any,
    {} as any,
    {} as any,
    {} as any,
    userService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { controller, subscriptionService };
}

function organization(tier?: string) {
  return {
    id: 'org-1',
    subscription: tier ? { subscriptionTier: tier, isLifetime: false } : undefined,
    users: [{ roleId: 'role-1' }],
  } as any;
}

function getSelf(subscription: unknown, tier?: string) {
  const { controller, subscriptionService } = buildController(subscription);
  return {
    subscriptionService,
    result: controller.getSelf(
      { id: 'user-1', isSuperAdmin: false } as any,
      organization(tier),
      { cookies: {}, headers: {} } as any
    ),
  };
}

describe('UsersController /user/self effective tier', () => {
  beforeEach(() => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  });

  afterEach(() => {
    if (originalStripeKey === undefined) {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
    } else {
      process.env.STRIPE_PUBLISHABLE_KEY = originalStripeKey;
    }
  });

  it('returns STARTER and its channel cap once a dunning grace window lapses', async () => {
    const { result } = getSelf(
      subscriptionFixture('TEAM', {
        gracePeriodEnd: new Date(Date.now() - 60 * 1000),
        extraChannels: 5,
        limitOverrides: { channel: 42 },
      }),
      'TEAM'
    );

    await expect(result).resolves.toMatchObject({
      tier: 'STARTER',
      totalChannels: pricing.STARTER.channel,
      hasLivePlan: false,
    });
  });

  it('returns STARTER and its channel cap more than 24h past cancelAt', async () => {
    const { result } = getSelf(
      subscriptionFixture('PRO', {
        cancelAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        extraChannels: 5,
        limitOverrides: { channel: 42 },
      }),
      'PRO'
    );

    await expect(result).resolves.toMatchObject({
      tier: 'STARTER',
      totalChannels: pricing.STARTER.channel,
      hasLivePlan: false,
    });
  });

  it('keeps the paid tier inside the 24h cancelAt slack window', async () => {
    const { result } = getSelf(
      subscriptionFixture('PRO', {
        cancelAt: new Date(Date.now() - 60 * 60 * 1000),
        totalChannels: 10,
        extraChannels: 5,
      }),
      'PRO'
    );

    await expect(result).resolves.toMatchObject({
      tier: 'PRO',
      totalChannels: 15,
      hasLivePlan: true,
    });
  });

  it('keeps an active paid tier, its add-ons, and super-admin overrides', async () => {
    const { result } = getSelf(
      subscriptionFixture('PRO', {
        totalChannels: 10,
        extraChannels: 5,
        limitOverrides: { channel: 42 },
      }),
      'PRO'
    );

    await expect(result).resolves.toMatchObject({
      tier: 'PRO',
      totalChannels: 42,
      hasLivePlan: true,
    });
  });

  it('returns STARTER without a live plan when the org has no subscription', async () => {
    const { result } = getSelf(null);

    await expect(result).resolves.toMatchObject({
      tier: 'STARTER',
      totalChannels: pricing.STARTER.channel,
      hasLivePlan: false,
    });
  });

  it('returns a live plan for a live STARTER subscription', async () => {
    const { result } = getSelf(subscriptionFixture('STARTER'), 'STARTER');

    await expect(result).resolves.toMatchObject({
      tier: 'STARTER',
      hasLivePlan: true,
    });
  });

  it('keeps the unlimited self-hosted cap and a live plan when billing is disabled', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    const { result, subscriptionService } = getSelf(null, 'PRO');

    await expect(result).resolves.toMatchObject({
      tier: 'PRO',
      totalChannels: 10000,
      hasLivePlan: true,
    });
    expect(subscriptionService.getSubscriptionByOrganizationId).not.toHaveBeenCalled();
  });
});
