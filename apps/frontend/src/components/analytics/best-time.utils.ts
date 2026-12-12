import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { MIN_BEST_TIME_POSTS } from '@postmill-ai/nestjs-libraries/analytics/analytics-aggregation';

export { MIN_BEST_TIME_POSTS };

export interface BestTimeSlotValue {
  day: number;
  hour: number;
  postCount?: number;
}

type Translate = (
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
) => string;

const FULL_DAY_LABELS = [
  { key: 'sunday', fallback: 'Sunday' },
  { key: 'monday', fallback: 'Monday' },
  { key: 'tuesday', fallback: 'Tuesday' },
  { key: 'wednesday', fallback: 'Wednesday' },
  { key: 'thursday', fallback: 'Thursday' },
  { key: 'friday', fallback: 'Friday' },
  { key: 'saturday', fallback: 'Saturday' },
];

export const formatBestTimeHour = (hour: number) => {
  const normalized = ((hour % 24) + 24) % 24;
  if (!isUSCitizen()) {
    return `${String(normalized).padStart(2, '0')}:00`;
  }
  const displayHour = normalized % 12 || 12;
  return `${displayHour}:00 ${normalized < 12 ? 'AM' : 'PM'}`;
};

export const formatBestTimeCompactHour = (hour: number) => {
  const normalized = ((hour % 24) + 24) % 24;
  if (!isUSCitizen()) {
    return String(normalized).padStart(2, '0');
  }
  return `${normalized % 12 || 12}${normalized < 12 ? 'a' : 'p'}`;
};

export const formatBestTimeSlot = (slot: BestTimeSlotValue, t: Translate) => {
  const day = FULL_DAY_LABELS[slot.day] || FULL_DAY_LABELS[0];
  return t('best_time_slot_value', '{{day}} · {{time}}', {
    day: t(day.key, day.fallback),
    time: formatBestTimeHour(slot.hour),
  });
};

export const formatBestTimeSample = (count: number, t: Translate) =>
  count === 1
    ? t('best_time_sample_one', 'Based on 1 post')
    : t('best_time_sample', 'Based on {{count}} posts', { count });

export const hasEnoughBestTimeData = (slot: BestTimeSlotValue) =>
  (slot.postCount ?? 0) >= MIN_BEST_TIME_POSTS;

export const hasBestTimeSlot = (slot: {
  day: number | null;
  hour: number | null;
}): slot is BestTimeSlotValue => slot.day !== null && slot.hour !== null;

export const nextBestTimeDate = (
  slot: BestTimeSlotValue,
  now: dayjs.Dayjs = newDayjs(),
) => {
  const timezoneName = (now as any).$x?.$calendarZone as string | undefined;
  if (timezoneName) {
    const daysUntilSlot = (slot.day - now.day() + 7) % 7;
    const targetDate = dayjs.utc(
      Date.UTC(now.year(), now.month(), now.date() + daysUntilSlot),
    );
    const atBestTime = (date: dayjs.Dayjs) =>
      newDayjs(
        date.hour(slot.hour).format('YYYY-MM-DDTHH:mm:ss'),
        timezoneName,
      );

    let zonedCandidate = atBestTime(targetDate);
    if (!zonedCandidate.isAfter(now)) {
      zonedCandidate = atBestTime(targetDate.add(7, 'day'));
    }
    return zonedCandidate;
  }

  let candidate = now
    .day(slot.day)
    .hour(slot.hour)
    .minute(0)
    .second(0)
    .millisecond(0);
  if (!candidate.isAfter(now)) {
    candidate = candidate.add(7, 'day');
  }
  return candidate;
};
