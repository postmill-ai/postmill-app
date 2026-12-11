/**
 * Selection logic for the one-off Stripe add-on reconciliation tool.
 *
 * Add-ons are separate Stripe subscriptions marked with `metadata.addon` and
 * `metadata.service: postmill`. Since v1.7.0 the app cancels them when their
 * base subscription ends, but add-ons whose base ended before that change can
 * still be live and billing. This
 * module decides which of those subscriptions are orphaned. It is pure so the
 * decision can be unit-tested without touching Stripe.
 *
 * "Live" mirrors the adapter's own definition in
 * `libraries/providers/stripe/src/v1/payments.adapter.ts` (`cancelAddons`):
 * every status except the two terminal ones. A base subscription in dunning is
 * intentionally still treated as present — only a base that has actually ended
 * makes its add-ons orphaned.
 */

export const TERMINAL_SUBSCRIPTION_STATUSES = new Set([
  'canceled',
  'incomplete_expired',
]);

/** The Stripe service tag written on every Postmill subscription. */
export const SERVICE_TAG = 'postmill';

/** A subscription still exists (can bill again) in Stripe. */
export function isLiveSubscription(subscription) {
  return (
    Boolean(subscription) &&
    !TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status)
  );
}

/** A Postmill subscription created for an add-on pack. */
export function isAddonSubscription(subscription) {
  // Require our service tag: the adapter supports another app on the same
  // Stripe account, and that app's `metadata.addon` subscriptions must never be
  // selected. Every add-on Postmill has ever created carries the tag.
  return (
    subscription?.metadata?.service === SERVICE_TAG &&
    Boolean(subscription?.metadata?.addon)
  );
}

/** A Postmill base-plan subscription (the subscription add-ons ride on). */
export function isBaseSubscription(subscription) {
  return (
    subscription?.metadata?.service === SERVICE_TAG &&
    !subscription?.metadata?.addon
  );
}

/** The customer id, whether `customer` is an id or an expanded object. */
export function customerIdOf(subscription) {
  const customer = subscription?.customer;
  if (!customer) {
    return null;
  }
  return typeof customer === 'string' ? customer : (customer.id ?? null);
}

/**
 * Select live add-on subscriptions whose customer has no live base
 * subscription.
 *
 * `subscriptions` may contain any mix of base/add-on rows and terminal
 * history; everything that is not a live add-on for an orphaned customer is
 * ignored. Only subscriptions tagged `metadata.service === 'postmill'` count as
 * a base, so another app on the same Stripe account cannot mask an orphan.
 *
 * Returns add-on subscriptions in a stable order (customer id, then
 * subscription id) so dry-run output is deterministic.
 */
export function selectOrphanedAddons(subscriptions) {
  const customers = new Map();

  for (const subscription of subscriptions) {
    if (!isLiveSubscription(subscription)) {
      continue;
    }
    const customer = customerIdOf(subscription);
    if (!customer) {
      continue;
    }

    let entry = customers.get(customer);
    if (!entry) {
      entry = { hasLiveBase: false, addons: [] };
      customers.set(customer, entry);
    }

    if (isAddonSubscription(subscription)) {
      entry.addons.push(subscription);
    } else if (isBaseSubscription(subscription)) {
      entry.hasLiveBase = true;
    }
  }

  return [...customers.entries()]
    .filter(([, entry]) => !entry.hasLiveBase)
    .flatMap(([customer, entry]) =>
      entry.addons.map((subscription) => ({ customer, subscription })),
    )
    .sort(
      (a, b) =>
        a.customer.localeCompare(b.customer) ||
        a.subscription.id.localeCompare(b.subscription.id),
    );
}
