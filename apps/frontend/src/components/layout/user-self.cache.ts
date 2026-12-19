import type { ScopedMutator } from 'swr';

interface RawUserSelf {
  tier?: string;
  [key: string]: unknown;
}

interface UserSelfTierState {
  generation: number;
  /** The most recent tier requested by an in-place plan change. */
  latestTarget: string;
  /** Cleared once GET /user/self reports `latestTarget`. */
  pendingTarget: string | null;
}

const USER_SELF_KEY = '/user/self';
const statesByMutator = new WeakMap<
  ScopedMutator,
  Map<string, UserSelfTierState>
>();

const getStateMap = (mutate: ScopedMutator) => {
  let states = statesByMutator.get(mutate);
  if (!states) {
    states = new Map();
    statesByMutator.set(mutate, states);
  }
  return states;
};

const applyLatestTarget = async (
  mutate: ScopedMutator,
  states: Map<string, UserSelfTierState>
) => {
  await mutate(
    USER_SELF_KEY,
    (previous: RawUserSelf | undefined) => {
      const target = states.get(USER_SELF_KEY)?.latestTarget;
      return previous && target ? { ...previous, tier: target } : previous;
    },
    { revalidate: false }
  );
};

/**
 * Reflect an in-place plan change in the cached raw `/user/self` payload and
 * then revalidate it.
 *
 * The local Subscription row is written by the provider webhook, so an
 * immediate GET /user/self can still report the previous tier. Keep the latest
 * requested raw tier in that case until the webhook catches up instead of
 * reverting the tier-gated UI to the old plan. Changes can overlap before the
 * webhook lands, so a generation guard keeps superseded calls from restoring
 * their older target over the latest one.
 */
export const updateUserSelfTier = async (
  mutate: ScopedMutator,
  tier: string
): Promise<void> => {
  const states = getStateMap(mutate);
  const generation = (states.get(USER_SELF_KEY)?.generation ?? 0) + 1;
  states.set(USER_SELF_KEY, {
    generation,
    latestTarget: tier,
    pendingTarget: tier,
  });

  await applyLatestTarget(mutate, states);

  const refreshed = (await mutate(USER_SELF_KEY)) as RawUserSelf | undefined;
  const latest = states.get(USER_SELF_KEY);
  if (!latest) {
    return;
  }

  const serverMatchesLatest =
    !!refreshed && refreshed.tier === latest.latestTarget;

  if (latest.generation === generation) {
    if (serverMatchesLatest) {
      latest.pendingTarget = null;
      return;
    }
  } else if (serverMatchesLatest) {
    return;
  }

  // The revalidation still returned a pre-webhook (or superseded-call) tier.
  // Re-apply the latest requested target, never this invocation's older tier.
  await applyLatestTarget(mutate, states);
};
