import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effectiveTeamSeatLimit } from './effective.limits';
import { pricing } from './pricing';

const now = new Date('2026-12-12T00:00:00.000Z');

function subscription(overrides: Record<string, unknown> = {}) {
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
  };
}

describe('effectiveTeamSeatLimit', () => {
  const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;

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
    expect(effectiveTeamSeatLimit(null, now)).toBe(pricing.STARTER.team_members);
  });

  it('uses the base plan allowance for a live subscription', () => {
    expect(effectiveTeamSeatLimit(subscription(), now)).toBe(
      pricing.PRO.team_members
    );
  });

  it('adds team-seat add-on packs before applying overrides', () => {
    expect(
      effectiveTeamSeatLimit(subscription({ extraTeamMembers: 10 }), now)
    ).toBe(pricing.PRO.team_members + 10);
    expect(
      effectiveTeamSeatLimit(
        subscription({
          extraTeamMembers: 10,
          limitOverrides: { team_members: 4 },
        }),
        now
      )
    ).toBe(4);
  });

  it('falls back to STARTER once a dunning grace window lapsed', () => {
    expect(
      effectiveTeamSeatLimit(
        subscription({ gracePeriodEnd: new Date(now.getTime() - 1) }),
        now
      )
    ).toBe(pricing.STARTER.team_members);
  });

  it('falls back to STARTER for a soft-deleted row or an expired cancellation', () => {
    expect(
      effectiveTeamSeatLimit(
        subscription({ deletedAt: new Date(now.getTime() - 1) }),
        now
      )
    ).toBe(pricing.STARTER.team_members);
    expect(
      effectiveTeamSeatLimit(
        subscription({ cancelAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000) }),
        now
      )
    ).toBe(pricing.STARTER.team_members);
  });

  it('has no cap on self-hosted deployments without billing', () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    expect(effectiveTeamSeatLimit(subscription(), now)).toBe(
      Number.POSITIVE_INFINITY
    );
  });
});
