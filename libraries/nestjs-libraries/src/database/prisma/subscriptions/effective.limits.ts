import { ADDONS, PlanInterface, pricing, SELF_HOST_PLAN } from './pricing';
import {
  isSubscriptionLive,
  SubscriptionLivenessColumns,
} from './subscription.liveness';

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

/** Baseline-plan inputs: the tier column plus the liveness markers. */
export interface SubscriptionPlanColumns
  extends SubscriptionLimitColumns,
    SubscriptionLivenessColumns {
  subscriptionTier?: string | null;
  createdAt?: Date | string | null;
}

/**
 * The subscription row that currently entitles its org. Liveness lives in
 * `isSubscriptionLive`: a lapsed dunning grace window, a soft-deleted row, or a
 * row more than a day past `cancelAt` means the org is treated as unsubscribed —
 * the same rule the billing guard has always applied.
 */
export function entitledSubscription<T extends SubscriptionLivenessColumns>(
  subscription: T | null | undefined,
  now: Date = new Date()
): T | null {
  return subscription && isSubscriptionLive(subscription, now)
    ? subscription
    : null;
}

/**
 * Baseline plan options for an org, before add-ons/overrides: the entitled
 * subscription's tier, else STARTER (billing on) or the self-host plan (billing
 * off). `channel` keeps the -10 sentinel for subscribed orgs because
 * `mergeEffectiveLimits` rebuilds it from the persisted `totalChannels` column.
 */
export function resolvePlanOptions<T extends SubscriptionPlanColumns>(
  subscription: T | null | undefined,
  billingEnabled: boolean
): { subscription: T | null; options: PlanInterface } {
  const entitled = entitledSubscription(subscription);
  const tier =
    entitled?.subscriptionTier ||
    (!billingEnabled ? SELF_HOST_PLAN : 'STARTER');
  const plan = pricing[tier] ?? pricing.STARTER;
  const { channel, ...all } = plan;
  return {
    subscription: entitled,
    options: { ...all, channel: entitled ? -10 : channel },
  };
}

/**
 * Effective plan limits for an org — baseline tier (grace-aware) + add-on
 * extras + manual overrides. Single source of truth for every server-side
 * quota: the permissions gate, batch create, and storage quota must all agree.
 */
export function effectivePlanLimits<T extends SubscriptionPlanColumns>(
  subscription: T | null | undefined,
  billingEnabled: boolean
): { subscription: T | null; options: PlanInterface } {
  const resolved = resolvePlanOptions(subscription, billingEnabled);
  return {
    subscription: resolved.subscription,
    options: mergeEffectiveLimits(resolved.options, resolved.subscription),
  };
}

/**
 * Single merge point for plan limits: base plan + add-on extras + manual
 * overrides. Pure — safe to call from permissions gates, storage quota,
 * channel-enable, and dashboard usage alike.
 *
 * Channels are special: `resolvePlanOptions` forces `options.channel` to -10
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
