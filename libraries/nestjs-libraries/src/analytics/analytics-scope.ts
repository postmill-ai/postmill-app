// Channel-filter resolution for campaign-scoped analytics reads.
//
// A request may omit the channel filter (show the whole campaign) or supply one
// explicitly (show only those channels). Those are different intents and must
// not collapse into the same value when the supplied ids resolve to nothing
// (deleted/disabled/foreign/mistyped): that would silently widen a stale link
// or bad API call to the entire campaign.

/**
 * Resolve the effective channel filter for a campaign-scoped read.
 *
 * - filter omitted (`requested.length === 0`) → `undefined`: read every channel
 *   in the campaign (the existing behaviour).
 * - filter supplied and some ids resolve → the resolved org channels.
 * - filter supplied but none resolve → `[]`: match nothing. Callers/repos must
 *   treat an empty array as "no rows", never as "no filter".
 *
 * @param requested ids parsed from the caller's `integrations` query param
 * @param resolved  active, non-deleted org integrations matching `requested`
 */
export function campaignChannelFilter(
  requested: string[],
  resolved: string[]
): string[] | undefined {
  if (requested.length === 0) return undefined;
  return [...resolved];
}
