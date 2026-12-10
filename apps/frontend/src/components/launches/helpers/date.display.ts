import type dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { isUSCitizen } from './isuscitizen.utils';

export const DISPLAY_DATE_FORMAT = 'MMM D, YYYY';

export const formatDisplayDate = (date: dayjs.Dayjs): string =>
  formatDateForLanguage(date, DISPLAY_DATE_FORMAT);

export const formatDisplayDateTime = (date: dayjs.Dayjs): string =>
  `${formatDisplayDate(date)} ${date.format(isUSCitizen() ? 'hh:mm A' : 'HH:mm')}`;
