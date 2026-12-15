import { describe, expect, it } from 'vitest';
import { dayjsForLanguage } from './dayjs-locale';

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
