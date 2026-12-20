'use client';

import type { Post } from '@prisma/client';
import dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { FC } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';

export const PostPreviewDate: FC<{
  date?: dayjs.Dayjs;
  postState?: Post['state'];
}> = ({ date, postState }) => {
  const t = useT();

  if (postState === 'DRAFT' || !date?.isValid()) {
    return <>{t('draft', 'Draft')}</>;
  }

  const isUS = isUSCitizen();
  const status =
    postState === 'PUBLISHED'
      ? t('published', 'Published')
      : t('scheduled', 'Scheduled');

  return (
    <>
      {t('preview_post_status_date', '{{status}} · {{date}} at {{time}}', {
        status,
        date: formatDateForLanguage(date, isUS ? 'MMM D' : 'D MMM'),
        time: date.format(isUS ? 'hh:mm A' : 'HH:mm'),
      })}
    </>
  );
};
