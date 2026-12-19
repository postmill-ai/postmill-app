import type { ScopedMutator } from 'swr';

interface RawUserSelf {
  tier?: string;
  [key: string]: unknown;
}

/**
 * Reflect an in-place plan change in the cached raw `/user/self` payload and
 * then revalidate it.
 *
 * The local Subscription row is written by the provider webhook, so an
 * immediate GET /user/self can still report the previous tier. Keep the new
 * raw tier in that case until the webhook catches up instead of reverting the
 * tier-gated UI to the old plan.
 */
export const updateUserSelfTier = async (
  mutate: ScopedMutator,
  tier: string
): Promise<void> => {
  let previousTier: string | undefined;
  await mutate(
    '/user/self',
    (previous: RawUserSelf | undefined) => {
      previousTier = previous?.tier;
      return previous ? { ...previous, tier } : previous;
    },
    { revalidate: false }
  );
  const refreshed = (await mutate('/user/self')) as RawUserSelf | undefined;
  if (
    refreshed &&
    refreshed.tier !== tier &&
    (previousTier === undefined || refreshed.tier === previousTier)
  ) {
    await mutate(
      '/user/self',
      (previous: RawUserSelf | undefined) =>
        previous ? { ...previous, tier } : previous,
      { revalidate: false }
    );
  }
};
