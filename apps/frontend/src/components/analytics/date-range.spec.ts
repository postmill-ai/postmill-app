import { describe, expect, it } from 'vitest';
import {
  formatAnalyticsDate,
  formatAnalyticsRange,
  formatPreviousAnalyticsRange,
  previousAnalyticsRange,
} from './date-range';

describe('analytics date ranges', () => {
  it('formats dates and ranges without raw ISO labels', () => {
    expect(formatAnalyticsDate('2026-11-01')).toBe('Nov 1, 2026');
    expect(formatAnalyticsDate('2026-11-01', true)).toBe('Nov 1');
    expect(formatAnalyticsRange('2026-11-01', '2026-11-20')).toBe('Nov 1 – Nov 20, 2026');
    expect(formatAnalyticsRange('2026-12-31', '2027-01-02')).toBe(
      'Dec 31, 2026 – Jan 2, 2027'
    );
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
