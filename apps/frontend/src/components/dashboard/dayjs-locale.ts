import dayjs, { ConfigType } from 'dayjs';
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

/**
 * Home formats dates with dayjs patterns that name the month and weekday
 * (`dashboard_date_format`, `chart_date_format`). dayjs itself defaults to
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
