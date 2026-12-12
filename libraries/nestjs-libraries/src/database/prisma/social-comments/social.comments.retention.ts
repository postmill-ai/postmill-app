import dayjs from 'dayjs';
import { getRetentionDays } from '@postmill-ai/nestjs-libraries/analytics/analytics-aggregation';

export const DEFAULT_COMMENT_RETENTION_DAYS = 90;

/**
 * Comment retention window used by comment sync. It resolves through the same
 * parser as the other retention settings, so it always matches the prune sweep
 * and an invalid value falls back to the documented default instead of
 * silently pruning everything (or nothing).
 */
export function getCommentRetentionDays(): number {
  return getRetentionDays(
    'SOCIAL_COMMENT_RETENTION_DAYS',
    DEFAULT_COMMENT_RETENTION_DAYS,
  );
}

/**
 * Oldest comment timestamp that is still retained. Sync must not create or
 * restore comments older than this cutoff: the platform can keep returning
 * them for posts that are still inside POST_DAYS_BACK, and upserting them with
 * restoreDeleted would undo the prune on every sweep (KAN-1420).
 *
 * Subtraction is done in hours so fractional retention windows stay exact.
 */
export function getCommentRetentionCutoff(now: Date = new Date()): Date {
  return dayjs(now)
    .subtract(getCommentRetentionDays() * 24, 'hour')
    .toDate();
}
