'use client';

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import { FC } from 'react';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
dayjs.extend(utc);
dayjs.extend(localizedFormat);
export const UtcToLocalDateRender: FC<{
  date: string;
  format: string;
}> = (props) => {
  const { date, format } = props;
  // Dayjs's global locale is only set when the calendar mounts, so format on an
  // instance pinned to the UI language instead. Otherwise `L`/`MMM` patterns
  // render English month names on every other page.
  const locale = normalizeSupportedLanguage(i18next.resolvedLanguage) || 'en';
  return <>{dayjs.utc(date).local().locale(locale).format(format)}</>;
};
