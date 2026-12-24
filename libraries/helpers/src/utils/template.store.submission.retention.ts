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

export const templateStoreSubmissionRetentionLabel = (
  days: number = TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image,
  videoDays: number = TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video,
) =>
  `${days} ${days === 1 ? 'day' : 'days'} (${videoDays} ${
    videoDays === 1 ? 'day' : 'days'
  } for video submissions)`;
