import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from '@postmill-ai/react/translation/i18next';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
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

dayjs.extend(utc);
dayjs.extend(localizedFormat);

/**
 * Formats a provider lifecycle date (`sunsetAt`) as a calendar date in the UI
 * language. Manifests use date-only values (`YYYY-MM-DD`) that the catalog
 * serializes as UTC midnight, so format in UTC; reading them in the browser's
 * timezone renders the previous day west of UTC.
 */
export const formatProviderDate = (value?: string | null): string => {
  if (!value) return '';
  const date = dayjs.utc(value);
  if (!date.isValid()) return '';
  const locale = normalizeSupportedLanguage(i18next.resolvedLanguage) || 'en';
  return date.locale(locale).format('LL');
};
