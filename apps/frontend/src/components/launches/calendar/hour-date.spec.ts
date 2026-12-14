import dayjs from 'dayjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hourDate, wallTimeDate } from './hour-date';

const LA_MIDNIGHT = () => dayjs.tz('2026-11-01', 'America/Los_Angeles');

describe('ambiguous wall times', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['daylight time', '2026-07-01T12:00:00Z'],
    ['standard time', '2026-12-13T12:00:00Z'],
  ])(
    'resolves the repeated 01:00 hour to the later occurrence in %s',
    (_season, clock) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(clock));

      expect(hourDate(LA_MIDNIGHT(), 1, 'America/Los_Angeles').toISOString()).toBe(
        '2026-11-01T09:00:00.000Z'
      );
      expect(
        wallTimeDate(LA_MIDNIGHT(), 90, 'America/Los_Angeles').toISOString()
      ).toBe('2026-11-01T09:30:00.000Z');
    }
  );

  it('keeps the skipped spring-forward hour pointing at the transition instant', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));

    expect(
      hourDate(
        dayjs.tz('2026-03-08', 'America/Los_Angeles'),
        2,
        'America/Los_Angeles'
      ).toISOString()
    ).toBe('2026-03-08T10:00:00.000Z');
  });
});
