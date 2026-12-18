import dayjs, { ConfigType } from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import 'dayjs/locale/en';
import 'dayjs/locale/ar';
import 'dayjs/locale/de';
import 'dayjs/locale/es';
import 'dayjs/locale/fr';
import 'dayjs/locale/id';
import 'dayjs/locale/it';
import 'dayjs/locale/ja';
import 'dayjs/locale/ko';
import 'dayjs/locale/nl';
import 'dayjs/locale/pl';
import 'dayjs/locale/pt';
import 'dayjs/locale/ru';
import 'dayjs/locale/tr';
import 'dayjs/locale/vi';
import 'dayjs/locale/zh';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

dayjs.extend(localizedFormat);

/**
 * Home formats dates with dayjs patterns that name the month and weekday
 * (`dashboard_date_format`). dayjs itself defaults to
 * English, so pick the UI locale on the returned instance. Reading
 * `i18next.resolvedLanguage` at render time keeps this in sync after a
 * language change (useT re-renders the component).
 */
export const dayjsForLanguage = (
  date?: ConfigType,
  language?: string | null
) => {
  const locale = normalizeSupportedLanguage(language) || 'en';
  return dayjs(date).locale(locale);
};

/** Same as dayjsForLanguage, but in the configured profile timezone. */
export const zonedDayjsForLanguage = (
  date?: ConfigType,
  language?: string | null
) => newDayjs(date).locale(normalizeSupportedLanguage(language) || 'en');

/**
 * Format a date with the UI language on its own instance. Dayjs's global
 * locale is shared across pages and only changes when the calendar mounts, so
 * reading it would render English month names on every other surface.
 *
 * Use this for any pattern naming a month or weekday (`MMM`, `MMMM`, `ddd`,
 * `lll`, `L`, …); pass `language` explicitly when the caller already resolved
 * it for a `useMemo`/render dependency.
 */
export const formatDateForLanguage = (
  date: ConfigType,
  format: string,
  language: string | null | undefined = i18next.resolvedLanguage
) => dayjsForLanguage(date, language).format(format);
