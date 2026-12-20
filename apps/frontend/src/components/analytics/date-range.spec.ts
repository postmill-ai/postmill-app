import { afterEach, describe, expect, it } from 'vitest';
import i18next from 'i18next';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import {
  formatAnalyticsDate,
  formatAnalyticsRange,
  formatPreviousAnalyticsRange,
  previousAnalyticsRange,
} from './date-range';

const originalLanguage = i18next.resolvedLanguage;

afterEach(() => {
  i18next.resolvedLanguage = originalLanguage;
  window.localStorage.removeItem('timezone');
  dayjs.locale('en');
});

describe('analytics date ranges', () => {
  it('formats dates and ranges without raw ISO labels', () => {
    expect(formatAnalyticsDate('2026-11-01')).toBe('Nov 1, 2026');
    expect(formatAnalyticsDate('2026-11-01', true)).toBe('Nov 1');
    expect(formatAnalyticsRange('2026-11-01', '2026-11-20')).toBe('Nov 1 – Nov 20, 2026');
    expect(formatAnalyticsRange('2026-12-31', '2027-01-02')).toBe(
      'Dec 31, 2026 – Jan 2, 2027'
    );
  });

  it('uses the selected UI language independently of the Dayjs global locale', () => {
    i18next.resolvedLanguage = 'ru';
    dayjs.locale('de');

    expect(formatAnalyticsDate('2026-11-01')).toBe('1 нояб. 2026 г.');
    expect(formatAnalyticsDate('2026-11-01', true)).toBe('1 нояб.');
    expect(formatAnalyticsRange('2026-11-01', '2026-11-20')).toBe(
      '1 нояб. – 20 нояб. 2026 г.'
    );
    expect(formatAnalyticsRange('2026-12-31', '2027-01-02')).toBe(
      '31 дек. 2026 г. – 2 янв. 2027 г.'
    );
    expect(dayjs.locale()).toBe('de');
  });

  it('keeps date-only labels in the configured user timezone', () => {
    i18next.resolvedLanguage = 'en';
    window.localStorage.setItem('timezone', 'America/Los_Angeles');

    expect(formatAnalyticsDate('2026-11-01')).toBe('Nov 1, 2026');
  });

  it('calculates the same inclusive previous window as the backend', () => {
    expect(previousAnalyticsRange('2026-11-01', '2026-11-20')).toEqual({
      from: '2026-10-12',
      to: '2026-10-31',
    });
    expect(formatPreviousAnalyticsRange('2026-11-01', '2026-11-20')).toBe(
      'Oct 12 – Oct 31, 2026'
    );
  });
});
