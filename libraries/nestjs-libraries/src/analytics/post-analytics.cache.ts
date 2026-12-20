// Per-post analytics cache and failure-backoff keys. Both use the day-window
// argument (not a timestamp) so repeated calendar/detail reads reuse the same
// Redis entries instead of writing a new key on every call.
export const postAnalyticsFailureKey = (
  orgId: string,
  postId: string,
  date: number | string
) => `integration-failed:${orgId}:${postId}:${date}`;

export const postAnalyticsFailureTtlSeconds = () =>
  !process.env.NODE_ENV || process.env.NODE_ENV === 'development' ? 60 : 600;
