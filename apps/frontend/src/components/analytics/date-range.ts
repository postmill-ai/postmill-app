import i18next from 'i18next';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import { getTimezone, newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export function formatAnalyticsDate(
  date: string,
  compact = false,
  language: string | null | undefined = i18next.resolvedLanguage
) {
  const locale = normalizeSupportedLanguage(language) || 'en';
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    ...(!compact && { year: 'numeric' }),
    timeZone: getTimezone(),
  }).format(newDayjs(date).toDate());
}

export function formatAnalyticsRange(from: string, to: string, language?: string | null) {
  const start = newDayjs(from);
  const end = newDayjs(to);
  if (from === to) return formatAnalyticsDate(from, false, language);
  if (start.year() === end.year()) {
    return `${formatAnalyticsDate(from, true, language)} – ${formatAnalyticsDate(to, false, language)}`;
  }
  return `${formatAnalyticsDate(from, false, language)} – ${formatAnalyticsDate(to, false, language)}`;
}

export function previousAnalyticsRange(from: string, to: string) {
  const start = newDayjs(from);
  const days = newDayjs(to).diff(start, 'day') + 1;
  const previousTo = start.subtract(1, 'day');
  const previousFrom = previousTo.subtract(days - 1, 'day');
  return {
    from: previousFrom.format('YYYY-MM-DD'),
    to: previousTo.format('YYYY-MM-DD'),
  };
}

export function formatPreviousAnalyticsRange(from: string, to: string, language?: string | null) {
  const previous = previousAnalyticsRange(from, to);
  return formatAnalyticsRange(previous.from, previous.to, language);
}
