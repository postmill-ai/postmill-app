import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  effectiveChannelLimit,
  effectivePlanLimits,
  effectiveTeamSeatLimit,
  entitledSubscription,
  resolvePlanOptions,
  type SubscriptionPlanColumns,
} from './effective.limits';
import { pricing, SELF_HOST_PLAN } from './pricing';

const MINUTE = 60 * 1000;

function subscription(
  overrides: Partial<SubscriptionPlanColumns> = {}
): SubscriptionPlanColumns {
  return {
    subscriptionTier: 'STARTER',
    totalChannels: pricing.STARTER.channel,
    extraStorageGb: 0,
    extraVideoExports: 0,
    extraChannels: 0,
    extraTeamMembers: 0,
    extraPosts: 0,
    extraBrandKits: 0,
    extraWebhooks: 0,
    extraCompetitors: 0,
    limitOverrides: null,
    gracePeriodEnd: null,
    createdAt: new Date(),
    ...overrides,
  };
}

describe('resolvePlanOptions', () => {
  it('falls back to STARTER when billing is on and the org has no subscription', () => {
    const { subscription: entitled, options } = resolvePlanOptions(
      undefined,
      true
    );

    expect(entitled).toBeNull();
    expect(options.posts_per_month).toBe(pricing.STARTER.posts_per_month);
    expect(options.channel).toBe(pricing.STARTER.channel);
  });

  it('uses the self-host plan when billing is disabled', () => {
    const { options } = resolvePlanOptions(null, false);

    expect(options.posts_per_month).toBe(
      pricing[SELF_HOST_PLAN].posts_per_month
    );
  });

  it('keeps the paid tier and the channel sentinel while grace is open', () => {
    const { subscription: entitled, options } = resolvePlanOptions(
      subscription({
        subscriptionTier: 'TEAM',
        gracePeriodEnd: new Date(Date.now() + MINUTE),
      }),
      true
    );

    expect(entitled).not.toBeNull();
    expect(options.team_members).toBe(pricing.TEAM.team_members);
    expect(options.channel).toBe(-10);
  });

  it('drops a lapsed subscription back to the STARTER baseline', () => {
    const { subscription: entitled, options } = resolvePlanOptions(
      subscription({
        subscriptionTier: 'TEAM',
        gracePeriodEnd: new Date(Date.now() - MINUTE),
      }),
      true
    );

    expect(entitled).toBeNull();
    expect(options.team_members).toBe(pricing.STARTER.team_members);
    expect(options.channel).toBe(pricing.STARTER.channel);
  });

  it('falls back to STARTER for an unrecognized tier instead of throwing', () => {
    const { options } = resolvePlanOptions(
      subscription({ subscriptionTier: 'FREE' }),
      true
    );

    expect(options.posts_per_month).toBe(pricing.STARTER.posts_per_month);
  });
});

describe('effectivePlanLimits', () => {
  it('adds purchased extraPosts to the baseline cap', () => {
    const { options } = effectivePlanLimits(
      subscription({ extraPosts: 500 }),
      true
    );

    expect(options.posts_per_month).toBe(
      pricing.STARTER.posts_per_month + 500
    );
  });

  it('lets a manual override replace base plus add-ons', () => {
    const { options } = effectivePlanLimits(
      subscription({
        extraPosts: 500,
        limitOverrides: { posts_per_month: 42 },
      }),
      true
    );

    expect(options.posts_per_month).toBe(42);
  });

  it('ignores add-ons and overrides once the grace window has lapsed', () => {
    const { options } = effectivePlanLimits(
      subscription({
        subscriptionTier: 'TEAM',
        extraPosts: 500,
        limitOverrides: { posts_per_month: 4200 },
        gracePeriodEnd: new Date(Date.now() - MINUTE),
      }),
      true
    );

    expect(options.posts_per_month).toBe(pricing.STARTER.posts_per_month);
  });
});

describe('entitledSubscription', () => {
  it('returns null for a missing row and the row itself while grace is open', () => {
    expect(entitledSubscription(null)).toBeNull();

    const live = subscription({
      gracePeriodEnd: new Date(Date.now() + MINUTE),
    });
    expect(entitledSubscription(live)).toBe(live);
  });

  it('treats a period-end cancellation as lapsed only past the 24h slack', () => {
    const now = new Date('2026-12-28T12:00:00.000Z');
    const lapsed = subscription({
      subscriptionTier: 'PRO',
      cancelAt: new Date('2026-12-26T12:00:00.000Z'),
    });
    const live = subscription({
      subscriptionTier: 'PRO',
      cancelAt: new Date('2026-12-28T00:00:00.000Z'),
    });

    expect(entitledSubscription(lapsed, now)).toBeNull();
    expect(entitledSubscription(live, now)).toBe(live);
  });
});

describe('effectiveTeamSeatLimit', () => {
  const seatNow = new Date('2026-12-12T00:00:00.000Z');
  const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;

  function seatSubscription(overrides: Record<string, unknown> = {}) {
    return {
      subscriptionTier: 'PRO',
      totalChannels: pricing.PRO.channel,
      extraStorageGb: 0,
      extraVideoExports: 0,
      extraChannels: 0,
      extraTeamMembers: 0,
      extraPosts: 0,
      extraBrandKits: 0,
      extraWebhooks: 0,
      extraCompetitors: 0,
      limitOverrides: null,
      gracePeriodEnd: null,
      cancelAt: null,
      deletedAt: null,
      ...overrides,
    } as any;
  }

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

  it('uses the STARTER allowance when the organization has no subscription', () => {
    expect(effectiveTeamSeatLimit(null, seatNow)).toBe(pricing.STARTER.team_members);
  });

  it('uses the base plan allowance for a live subscription', () => {
    expect(effectiveTeamSeatLimit(seatSubscription(), seatNow)).toBe(
      pricing.PRO.team_members
    );
  });

  it('adds team-seat add-on packs before applying overrides', () => {
    expect(
      effectiveTeamSeatLimit(seatSubscription({ extraTeamMembers: 10 }), seatNow)
    ).toBe(pricing.PRO.team_members + 10);
    expect(
      effectiveTeamSeatLimit(
        seatSubscription({
          extraTeamMembers: 10,
          limitOverrides: { team_members: 4 },
        }),
        seatNow
      )
    ).toBe(4);
  });

  it('falls back to STARTER once a dunning grace window lapsed', () => {
    expect(
      effectiveTeamSeatLimit(
        seatSubscription({ gracePeriodEnd: new Date(seatNow.getTime() - 1) }),
        seatNow
      )
    ).toBe(pricing.STARTER.team_members);
  });

  it('falls back to STARTER for a soft-deleted row or an expired cancellation', () => {
    expect(
      effectiveTeamSeatLimit(
        seatSubscription({ deletedAt: new Date(seatNow.getTime() - 1) }),
        seatNow
      )
    ).toBe(pricing.STARTER.team_members);
    expect(
      effectiveTeamSeatLimit(
        seatSubscription({ cancelAt: new Date(seatNow.getTime() - 2 * 24 * 60 * 60 * 1000) }),
        seatNow
      )
    ).toBe(pricing.STARTER.team_members);
  });

  it('has no cap on self-hosted deployments without billing', () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    expect(effectiveTeamSeatLimit(seatSubscription(), seatNow)).toBe(
      Number.POSITIVE_INFINITY
    );
  });
});

describe('effectiveChannelLimit', () => {
  const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;
  const now = new Date('2026-12-12T00:00:00.000Z');
  function channelSubscription(overrides: Record<string, unknown> = {}) {
    return {
      subscriptionTier: 'PRO',
      totalChannels: pricing.PRO.channel,
      extraStorageGb: 0,
      extraVideoExports: 0,
      extraChannels: 0,
      extraTeamMembers: 0,
      extraPosts: 0,
      extraBrandKits: 0,
      extraWebhooks: 0,
      extraCompetitors: 0,
      limitOverrides: null,
      gracePeriodEnd: null,
      createdAt: new Date(),
      ...overrides,
    } as any;
  }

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

  it('uses the STARTER allowance when the organization has no subscription', () => {
    expect(effectiveChannelLimit(null, now)).toBe(pricing.STARTER.channel);
  });

  it('uses the persisted base channel count plus add-ons', () => {
    expect(effectiveChannelLimit(channelSubscription(), now)).toBe(
      channelSubscription().totalChannels + 0
    );
    expect(
      effectiveChannelLimit(channelSubscription({ extraChannels: 5 }), now)
    ).toBe(pricing.PRO.channel + 5);
  });

  it('lets a manual override replace base plus add-ons', () => {
    expect(
      effectiveChannelLimit(
        channelSubscription({
          extraChannels: 10,
          limitOverrides: { channel: 4 },
        }),
        now
      )
    ).toBe(4);
  });

  it('falls back to STARTER once a dunning grace window lapsed', () => {
    expect(
      effectiveChannelLimit(
        channelSubscription({ gracePeriodEnd: new Date(now.getTime() - 1) }),
        now
      )
    ).toBe(pricing.STARTER.channel);
  });

  it('falls back to STARTER for a soft-deleted row', () => {
    expect(
      effectiveChannelLimit(
        channelSubscription({ deletedAt: new Date(now.getTime() - 1) }),
        now
      )
    ).toBe(pricing.STARTER.channel);
  });

  it('falls back to STARTER once cancelAt is more than a day past', () => {
    expect(
      effectiveChannelLimit(
        channelSubscription({ cancelAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000) }),
        now
      )
    ).toBe(pricing.STARTER.channel);
  });

  it('keeps the paid cap within a day after cancelAt', () => {
    expect(
      effectiveChannelLimit(
        channelSubscription({ cancelAt: new Date(now.getTime() - 60 * 60 * 1000) }),
        now
      )
    ).toBe(pricing.PRO.channel);
  });

  it('has no cap on self-hosted deployments without billing', () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    expect(effectiveChannelLimit(channelSubscription(), now)).toBe(
      Number.POSITIVE_INFINITY
    );
  });
});
