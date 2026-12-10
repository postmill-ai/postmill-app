import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { dayjsForLanguage, formatDateForLanguage } from './dayjs-locale';

describe('dayjsForLanguage', () => {
  it('formats German weekday and month names', () => {
    const date = dayjsForLanguage('2026-11-17', 'de');
    expect(date.format('dddd')).toBe('Dienstag');
    expect(date.format('D. MMMM')).toBe('17. November');
  });

  it('formats Russian month names', () => {
    expect(dayjsForLanguage('2026-11-17', 'ru').format('D MMMM')).toBe(
      '17 ноября'
    );
  });

  it('formats Japanese literal month-day patterns', () => {
    expect(dayjsForLanguage('2026-11-17', 'ja').format('M月D日')).toBe(
      '11月17日'
    );
  });

  it('falls back to English for an unsupported language', () => {
    expect(dayjsForLanguage('2026-11-17', 'xx').format('MMMM D')).toBe(
      'November 17'
    );
  });
});

describe('formatDateForLanguage', () => {
  const originalLanguage = i18next.resolvedLanguage;

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('uses the resolved UI language instead of the global dayjs locale', () => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';

    expect(formatDateForLanguage('2026-03-09T12:00:00Z', 'lll')).toBe(
      '9. März 2026 12:00'
    );
    expect(formatDateForLanguage('2026-03-09T12:00:00Z', 'L')).toBe(
      '09.03.2026'
    );
    expect(dayjs.locale()).toBe('en');
  });
});
