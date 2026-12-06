import { describe, it, expect } from 'vitest';
import {
  formatCompactNumber,
  formatPercent,
  formatBestTimeSample,
  formatBestTimeSlot,
  formatBestTimeZone,
  hasEnoughBestTimeSample,
} from './utils';

describe('formatCompactNumber', () => {
  it('formats 0', () => {
    expect(formatCompactNumber(0)).toBe('0');
  });

  it('formats numbers below 1000', () => {
    expect(formatCompactNumber(500)).toBe('500');
    expect(formatCompactNumber(999)).toBe('999');
  });

  it('formats 1000 as 1K', () => {
    expect(formatCompactNumber(1000)).toBe('1.0K');
  });

  it('formats 1500 as 1.5K', () => {
    expect(formatCompactNumber(1500)).toBe('1.5K');
  });

  it('promotes 999_999 to 1.0M rather than the wider 1000.0K', () => {
    // The whole point is fitting a narrow tile; "1000.0K" is six glyphs where
    // "1.0M" is four, so the naive threshold defeated itself.
    expect(formatCompactNumber(999_999)).toBe('1.0M');
    expect(formatCompactNumber(999_499)).toBe('999.5K');
    expect(formatCompactNumber(999_999_999)).toBe('1.0B');
  });

  it('formats 1_000_000 as 1.0M', () => {
    expect(formatCompactNumber(1_000_000)).toBe('1.0M');
  });

  it('formats 1_500_000 as 1.5M', () => {
    expect(formatCompactNumber(1_500_000)).toBe('1.5M');
  });

  it('formats 1_000_000_000 as 1.0B', () => {
    expect(formatCompactNumber(1_000_000_000)).toBe('1.0B');
  });

  it('formats 2_500_000_000 as 2.5B', () => {
    expect(formatCompactNumber(2_500_000_000)).toBe('2.5B');
  });

  it('compacts negatives too, so they fit the same tile', () => {
    expect(formatCompactNumber(-500)).toBe('-500');
    expect(formatCompactNumber(-1_500)).toBe('-1.5K');
    expect(formatCompactNumber(-2_000_000)).toBe('-2.0M');
  });
});

describe('formatPercent', () => {
  it('formats 0', () => {
    expect(formatPercent(0)).toBe('0.0%');
  });

  it('formats 50', () => {
    expect(formatPercent(50)).toBe('50.0%');
  });

  it('formats 100', () => {
    expect(formatPercent(100)).toBe('100.0%');
  });

  it('rounds to one decimal place', () => {
    expect(formatPercent(12.345)).toBe('12.3%');
  });

  it('formats negative percentages', () => {
    expect(formatPercent(-25.5)).toBe('-25.5%');
  });

  it('formats small percentages', () => {
    expect(formatPercent(0.1)).toBe('0.1%');
  });
});


describe('best-time formatting', () => {
  const t = (
    _key: string,
    fallback: string,
    vars?: Record<string, unknown>,
  ) => vars
    ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(vars[key]))
    : fallback;

  it('formats full translated days and 12-hour times', () => {
    expect(formatBestTimeSlot(t, { day: 1, hour: 4 })).toBe('Monday · 4:00 AM');
    expect(formatBestTimeSlot(t, { day: 0, hour: 0 })).toBe('Sunday · 12:00 AM');
    expect(formatBestTimeSlot(t, { day: 6, hour: 20 })).toBe('Saturday · 8:00 PM');
  });

  it('formats singular and plural samples', () => {
    expect(formatBestTimeSample(t, 1)).toBe('Based on 1 post');
    expect(formatBestTimeSample(t, 2)).toBe('Based on 2 posts');
  });

  it('formats the zone and applies the minimum sample threshold', () => {
    expect(formatBestTimeZone(t, 'Asia/Shanghai')).toBe('Asia/Shanghai time');
    expect(hasEnoughBestTimeSample(3)).toBe(false);
    expect(hasEnoughBestTimeSample(4)).toBe(true);
  });
});
