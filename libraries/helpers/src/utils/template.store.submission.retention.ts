// Locale noun forms (notably ar/ru/pl) match these values; re-check every
// retention translation if either number changes.
export const TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS = {
  image: 7,
  video: 35,
} as const;

export const templateStoreSubmissionExpiryMs = (mode: string) =>
  (mode === 'video'
    ? TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video
    : TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image) *
  24 *
  3600 *
  1000;
