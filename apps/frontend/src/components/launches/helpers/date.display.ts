import type dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { isUSCitizen } from './isuscitizen.utils';

export const DISPLAY_DATE_FORMAT = 'MMM D, YYYY';

export const formatDisplayDate = (date: dayjs.Dayjs): string =>
  formatDateForLanguage(date, DISPLAY_DATE_FORMAT);

export const formatDisplayDateTime = (date: dayjs.Dayjs): string =>
  `${formatDisplayDate(date)} ${date.format(isUSCitizen() ? 'hh:mm A' : 'HH:mm')}`;

/**
 * Translated date-time formats spell the clock as 24-hour "HH:mm". Swap in
 * "h:mm A" for people on the 12-hour clock, the same preference the calendar
 * uses, so campaign screens don't show "02:45" beside the calendar's "2:45 AM".
 */
export const withClockPreference = (format: string): string =>
  isUSCitizen() ? format.replace('HH:mm', 'h:mm A') : format;
