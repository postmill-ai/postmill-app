import { TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS } from '@postmill-ai/helpers/utils/template.store.submission.retention';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const sellDesignRetentionWindow = (
  t: ReturnType<typeof useT>,
  days: number = TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image,
  videoDays: number = TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video,
) =>
  t('sell_retention_window', '{{days}} ({{videoDays}})', {
    days: t('sell_retention_days', '{{count}} days', { count: days }),
    videoDays: t(
      'sell_retention_video_days',
      '{{count}} days for video submissions',
      { count: videoDays },
    ),
  });
