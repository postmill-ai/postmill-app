import { afterEach, describe, expect, it } from 'vitest';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import {
  formatBestTimeCompactHour,
  formatBestTimeHour,
  formatBestTimeSample,
  formatBestTimeSlot,
  hasEnoughBestTimeData,
  nextBestTimeDate,
} from './best-time.utils';

const t = (
  _key: string,
  fallback: string,
  params?: Record<string, string | number>,
) =>
  Object.entries(params || {}).reduce(
    (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
    fallback,
  );

describe('best-time formatting and selection', () => {
  afterEach(() => window.localStorage.clear());

  it('uses the US 12-hour format when the composer uses it', () => {
    window.localStorage.setItem('isUS', 'US');

    expect(formatBestTimeHour(0)).toBe('12:00 AM');
    expect(formatBestTimeHour(12)).toBe('12:00 PM');
    expect(formatBestTimeHour(16)).toBe('4:00 PM');
    expect(formatBestTimeSlot({ day: 1, hour: 16 }, t)).toBe(
      'Monday · 4:00 PM',
    );
    expect(formatBestTimeCompactHour(16)).toBe('4p');
  });

  it('uses 24-hour time for everyone outside the US rule', () => {
    window.localStorage.setItem('isUS', 'GLOBAL');

    expect(formatBestTimeHour(0)).toBe('00:00');
    expect(formatBestTimeHour(12)).toBe('12:00');
    expect(formatBestTimeHour(16)).toBe('16:00');
    expect(formatBestTimeSlot({ day: 1, hour: 16 }, t)).toBe(
      'Monday · 16:00',
    );
    expect(formatBestTimeCompactHour(16)).toBe('16');
  });

  it('uses singular and plural sample copy', () => {
    expect(formatBestTimeSample(1, t)).toBe('Based on 1 post');
    expect(formatBestTimeSample(3, t)).toBe('Based on 3 posts');
  });

  it('requires the minimum sample before suggesting a slot', () => {
    expect(hasEnoughBestTimeData({ day: 1, hour: 9, postCount: 3 })).toBe(
      false,
    );
    expect(hasEnoughBestTimeData({ day: 1, hour: 9, postCount: 4 })).toBe(true);
  });

  it('selects the next future occurrence in the user zone', () => {
    window.localStorage.setItem('timezone', 'Asia/Manila');
    const now = newDayjs('2026-06-01').hour(8);

    expect(
      nextBestTimeDate({ day: 1, hour: 9 }, now).format('YYYY-MM-DD HH:mm'),
    ).toBe('2026-06-01 09:00');
    expect(
      nextBestTimeDate(
        { day: 1, hour: 9 },
        newDayjs('2026-06-01').hour(9),
      ).format('YYYY-MM-DD HH:mm'),
    ).toBe('2026-06-08 09:00');
  });
});
