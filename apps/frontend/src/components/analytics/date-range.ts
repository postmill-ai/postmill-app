import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export function formatAnalyticsDate(date: string, compact = false) {
  return newDayjs(date).format(compact ? 'MMM D' : 'MMM D, YYYY');
}

export function formatAnalyticsRange(from: string, to: string) {
  const start = newDayjs(from);
  const end = newDayjs(to);
  if (from === to) return start.format('MMM D, YYYY');
  if (start.year() === end.year()) {
    return `${start.format('MMM D')} – ${end.format('MMM D, YYYY')}`;
  }
  return `${start.format('MMM D, YYYY')} – ${end.format('MMM D, YYYY')}`;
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

export function formatPreviousAnalyticsRange(from: string, to: string) {
  const previous = previousAnalyticsRange(from, to);
  return formatAnalyticsRange(previous.from, previous.to);
}
