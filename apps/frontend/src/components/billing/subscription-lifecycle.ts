export type SubscriptionLifecycleState =
  | 'active'
  | 'grace'
  | 'payment_failed'
  | 'ended';

export interface SubscriptionLifecycleFields {
  gracePeriodEnd?: Date | string | null;
  cancelAt?: Date | string | null;
}

const toTimestamp = (value?: Date | string | null): number | null => {
  if (!value) return null;
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
};

/**
 * Mirrors the server's subscription liveness rule for display: a lapsed dunning
 * grace window means the last payment failed, and a passed cancellation date
 * means the subscription ended. A grace window that is still running keeps the
 * current plan visible with a warning.
 */
export const getSubscriptionLifecycleState = (
  subscription: SubscriptionLifecycleFields | null | undefined,
  now: number = Date.now()
): SubscriptionLifecycleState => {
  if (!subscription) return 'active';

  const gracePeriodEnd = toTimestamp(subscription.gracePeriodEnd);
  const cancelAt = toTimestamp(subscription.cancelAt);

  if (gracePeriodEnd !== null && gracePeriodEnd <= now) return 'payment_failed';
  if (cancelAt !== null && cancelAt <= now) return 'ended';
  if (gracePeriodEnd !== null) return 'grace';
  return 'active';
};

export const isSubscriptionLapsed = (
  state: SubscriptionLifecycleState
): boolean => state === 'payment_failed' || state === 'ended';

export const isCancelScheduled = (
  subscription: SubscriptionLifecycleFields | null | undefined,
  now: number = Date.now()
): boolean => {
  const cancelAt = toTimestamp(subscription?.cancelAt);
  return cancelAt !== null && cancelAt > now;
};
