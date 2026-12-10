'use client';

import { FC } from 'react';
import dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import utc from 'dayjs/plugin/utc';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
dayjs.extend(utc);

export const RenderPreviewDate: FC<{ date: string }> = ({ date }) => {
  const t = useT();
  return <>{formatDateForLanguage(dayjs.utc(date).local(), t('preview_date_format', 'MMMM D, YYYY h:mm A'))}</>;
};
