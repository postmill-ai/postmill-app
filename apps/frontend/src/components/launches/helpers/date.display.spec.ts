import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDisplayDate } from './date.display';

describe('formatDisplayDate', () => {
  const originalLanguage = i18next.resolvedLanguage;

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('formats month names in the selected UI language, not the global locale', () => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';

    expect(formatDisplayDate(dayjs('2026-03-09T12:00:00Z'))).toBe('März 9, 2026');
    expect(dayjs.locale()).toBe('en');
  });
});
