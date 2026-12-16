import dayjs from 'dayjs';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import {
  mergeEffectiveLimits,
  SubscriptionLimitColumns,
} from './effective.limits';
import { pricing } from './pricing';
import {
  isSubscriptionLive,
  SubscriptionLivenessColumns,
} from './subscription.liveness';

export interface QuotaSubscriptionColumns
  extends SubscriptionLimitColumns,
    SubscriptionLivenessColumns {
  subscriptionTier: string;
}

export type QuotaLimitKey = 'video_exports';

/**
 * The effective allowance for a billed quota dimension right now: base plan for
 * the live tier plus purchased add-ons and manual overrides. A lapsed dunning
 * grace window, a soft-deleted row, or a `cancelAt` past its slack falls back to
 * STARTER — the same entitlement the permission gates see.
 *
 * Billing-disabled (self-hosted) deployments are uncapped; callers skip their
 * admission check entirely when this returns `Infinity`.
 */
export function effectiveQuotaLimit(
  subscription: QuotaSubscriptionColumns | null | undefined,
  key: QuotaLimitKey,
  now: Date = new Date()
): number {
  if (!billingEnabled()) {
    return Number.POSITIVE_INFINITY;
  }

  const live = isSubscriptionLive(subscription, now) ? subscription : null;
  const base = pricing[live?.subscriptionTier ?? 'STARTER'] ?? pricing.STARTER;
  return mergeEffectiveLimits(base, live)[key];
}

/**
 * Start of the current billing month for an org/subscription. Shared by the
 * read-only allowance gate and the atomic admission path so both count the same
 * `credits` rows.
 */
export function getBillingMonthStart(createdAt: Date): dayjs.Dayjs {
  const start = dayjs(createdAt);
  const now = dayjs();
  let current = start;
  while (current.isBefore(now, 'month') || current.isBefore(now, 'day')) {
    const next = current.add(1, 'month');
    if (next.isAfter(now)) {
      break;
    }
    current = next;
  }
  return current;
}
