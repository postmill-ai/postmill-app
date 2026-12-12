import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { ADDONS, PlanInterface, pricing } from './pricing';
import { isSubscriptionLive, SubscriptionLivenessColumns } from './subscription.liveness';

/**
 * Numeric PlanInterface limits a super-admin may override via
 * `Subscription.limitOverrides`. `analytics_retention_days` is deliberately
 * excluded (data-lifecycle decision, not a purchasable quota).
 */
export const OVERRIDABLE_LIMIT_KEYS = [
  'channel',
  'team_members',
  'posts_per_month',
  'brand_kits',
  'webhooks',
  'competitors',
  'storage_gb',
  'video_exports',
] as const;

export type OverridableLimitKey = (typeof OVERRIDABLE_LIMIT_KEYS)[number];

/** The Subscription columns that feed the effective-limits merge. */
export interface SubscriptionLimitColumns {
  totalChannels: number;
  extraStorageGb: number;
  extraVideoExports: number;
  extraChannels: number;
  extraTeamMembers: number;
  extraPosts: number;
  extraBrandKits: number;
  extraWebhooks: number;
  extraCompetitors: number;
  limitOverrides?: unknown;
}

/**
 * Single merge point for plan limits: base plan + add-on extras + manual
 * overrides. Pure — safe to call from permissions gates, storage quota,
 * channel-enable, and dashboard usage alike.
 *
 * Channels are special: `getPackageOptions` forces `options.channel` to -10
 * when a subscription exists (the persisted `totalChannels` column is the
 * real base), so the channel value is always rebuilt from the subscription.
 * Overrides win last and replace base+add-ons entirely.
 */
export function mergeEffectiveLimits(
  base: PlanInterface,
  subscription: SubscriptionLimitColumns | null | undefined
): PlanInterface {
  const options: PlanInterface = { ...base };

  if (subscription) {
    for (const type of Object.keys(ADDONS) as (keyof typeof ADDONS)[]) {
      const { column, limitKey } = ADDONS[type];
      if (limitKey === 'channel') {
        continue; // handled below — base.channel may be the -10 sentinel
      }
      options[limitKey] += Number(subscription[column] ?? 0);
    }
    options.channel =
      subscription.totalChannels + Number(subscription.extraChannels ?? 0);

    const overrides = subscription.limitOverrides;
    if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const key of OVERRIDABLE_LIMIT_KEYS) {
        const value = (overrides as Record<string, unknown>)[key];
        if (typeof value === 'number' && Number.isFinite(value)) {
          options[key] = value;
        }
      }
    }
  }

  return options;
}

export interface TeamSeatSubscriptionColumns
  extends SubscriptionLimitColumns,
    SubscriptionLivenessColumns {
  subscriptionTier: string;
}

export const TEAM_SEAT_LIMIT_MESSAGE =
  'This workspace has no available team seats. Ask an organization admin to upgrade the plan or remove a member, then try again.';

/**
 * The enabled-member allowance an organization can admit right now: the base
 * plan for its live tier plus team-seat add-ons and manual overrides. A lapsed
 * dunning grace window, a soft-deleted row, or a `cancelAt` past its slack all
 * fall back to STARTER — the same entitlement the permission gates see.
 *
 * Billing-disabled (self-hosted) deployments have no seat cap; the permission
 * layer bypasses quota checks entirely there.
 */
export function effectiveTeamSeatLimit(
  subscription: TeamSeatSubscriptionColumns | null | undefined,
  now: Date = new Date()
): number {
  if (!billingEnabled()) {
    return Number.POSITIVE_INFINITY;
  }

  const live = isSubscriptionLive(subscription, now) ? subscription : null;
  const base = pricing[live?.subscriptionTier ?? 'STARTER'] ?? pricing.STARTER;
  return mergeEffectiveLimits(base, live).team_members;
}

export interface ChannelSubscriptionColumns
  extends SubscriptionLimitColumns,
    SubscriptionLivenessColumns {
  subscriptionTier?: string;
}

/**
 * The effective channel cap an org can connect right now: the base plan for its
 * live tier plus channel add-ons and manual overrides. Mirrors the entitlement
 * gate (`PermissionsService.getPackageOptions`): a lapsed dunning grace window
 * falls back to STARTER. Unlike `isSubscriptionLive`, a `cancelAt` in the past is
 * not treated as lapsed here — the expiry sweep owns that transition and the
 * gate still counts the row until then.
 *
 * Billing-disabled (self-hosted) deployments are uncapped.
 */
export function effectiveChannelLimit(
  subscription: ChannelSubscriptionColumns | null | undefined,
  now: Date = new Date()
): number {
  if (!billingEnabled()) {
    return Number.POSITIVE_INFINITY;
  }

  const graceLapsed =
    !!subscription?.gracePeriodEnd &&
    subscription.gracePeriodEnd.getTime() < now.getTime();
  const live =
    subscription && !subscription.deletedAt && !graceLapsed
      ? subscription
      : null;
  const base = pricing[live?.subscriptionTier ?? 'STARTER'] ?? pricing.STARTER;
  return mergeEffectiveLimits(base, live).channel;
}
