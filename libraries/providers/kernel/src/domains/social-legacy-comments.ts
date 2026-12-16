/**
 * LinkedIn scheduled comments and inbox replies created before v1.7.0 stored
 * the parent post's URN in the comment-id column. Those URNs identify a post,
 * not the comment, so using one for a comment action deletes or likes the
 * parent instead. Keep this detection in one place so the delete and like
 * paths cannot drift apart.
 */
const LEGACY_LINKEDIN_PARENT_URN = /^urn:li:(?:share|ugcPost|activity):/;

export const LEGACY_LINKEDIN_COMMENT_DELETE_REASON =
  "This LinkedIn comment was saved before v1.7.0 and can't be deleted on LinkedIn. Remove it directly on LinkedIn instead.";

export const LEGACY_LINKEDIN_COMMENT_LIKE_ERROR =
  "This LinkedIn reply was saved before v1.7.0 and can't be liked on LinkedIn. Like it directly on LinkedIn instead.";

export function isLegacyLinkedinCommentId(
  value: string | null | undefined
): boolean {
  return typeof value === 'string' && LEGACY_LINKEDIN_PARENT_URN.test(value);
}
