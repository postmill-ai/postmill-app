import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hourDate, hourRange, wallTimeDate } from './hour-date';

const LA_MIDNIGHT = () => dayjs.tz('2026-11-01', 'America/Los_Angeles');

describe('ambiguous wall times', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['daylight time', '2026-07-01T12:00:00Z'],
    ['standard time', '2026-12-13T12:00:00Z'],
  ])(
    'resolves the repeated 01:00 hour to the first occurrence in %s',
    (_season, clock) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(clock));

      expect(hourDate(LA_MIDNIGHT(), 1, 'America/Los_Angeles').toISOString()).toBe(
        '2026-11-01T08:00:00.000Z'
      );
      expect(
        wallTimeDate(LA_MIDNIGHT(), 90, 'America/Los_Angeles').toISOString()
      ).toBe('2026-11-01T08:30:00.000Z');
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

const startOfRow = (day: string, hour: number, tz: string) =>
  hourDate(newDayjs(day, tz), hour, tz).toISOString();

describe('hourDate', () => {
  it('starts every repeated hour of a two-hour fall-back at its first occurrence', () => {
    // Antarctica/Troll falls back +02:00 -> +00:00 at 01:00 UTC on 25 October
    // 2026, repeating both 01:00 and 02:00.
    expect(startOfRow('2026-10-25', 0, 'Antarctica/Troll')).toBe(
      '2026-10-24T22:00:00.000Z'
    );
    expect(startOfRow('2026-10-25', 1, 'Antarctica/Troll')).toBe(
      '2026-10-24T23:00:00.000Z'
    );
    expect(startOfRow('2026-10-25', 2, 'Antarctica/Troll')).toBe(
      '2026-10-25T00:00:00.000Z'
    );
    expect(startOfRow('2026-10-25', 3, 'Antarctica/Troll')).toBe(
      '2026-10-25T03:00:00.000Z'
    );
  });

  it('starts every repeated hour of a three-hour fall-back at its first occurrence', () => {
    // Antarctica/Casey fell back +11:00 -> +08:00 at 16:00 UTC on 8 March 2023,
    // repeating 00:00, 01:00 and 02:00 on 9 March.
    expect(startOfRow('2023-03-09', 0, 'Antarctica/Casey')).toBe(
      '2023-03-08T13:00:00.000Z'
    );
    expect(startOfRow('2023-03-09', 1, 'Antarctica/Casey')).toBe(
      '2023-03-08T14:00:00.000Z'
    );
    expect(startOfRow('2023-03-09', 2, 'Antarctica/Casey')).toBe(
      '2023-03-08T15:00:00.000Z'
    );
    expect(startOfRow('2023-03-09', 3, 'Antarctica/Casey')).toBe(
      '2023-03-08T19:00:00.000Z'
    );
  });

  it('starts a half-hour fall-back row at its first occurrence', () => {
    // Australia/Lord_Howe falls back +11:00 -> +10:30 at 15:00 UTC on 5 April
    // 2026, repeating only 01:30-01:59. The 01:00 row therefore spans 1.5 hours.
    expect(startOfRow('2026-04-05', 1, 'Australia/Lord_Howe')).toBe(
      '2026-04-04T14:00:00.000Z'
    );
    expect(startOfRow('2026-04-05', 2, 'Australia/Lord_Howe')).toBe(
      '2026-04-04T15:30:00.000Z'
    );
  });

  it('leaves a spring-forward row empty', () => {
    // Europe/Berlin skips 02:00 on 29 March 2026; the empty row must start and
    // end at the next row's start.
    const day = newDayjs('2026-03-29', 'Europe/Berlin');
    const skipped = hourRange(day, 2, 'Europe/Berlin');
    const next = hourRange(day, 3, 'Europe/Berlin');

    expect(skipped.start.toISOString()).toBe(skipped.end.toISOString());
    expect(skipped.start.toISOString()).toBe(next.start.toISOString());
    expect(next.start.toISOString()).toBe('2026-03-29T01:00:00.000Z');
  });

  it('keys cached row boundaries by day and zone', () => {
    // Cached boundaries must not leak between columns or zones.
    expect(startOfRow('2026-10-25', 1, 'Antarctica/Troll')).toBe(
      '2026-10-24T23:00:00.000Z'
    );
    expect(startOfRow('2026-10-25', 1, 'America/Los_Angeles')).toBe(
      '2026-10-25T08:00:00.000Z'
    );
    expect(startOfRow('2026-10-26', 1, 'Antarctica/Troll')).toBe(
      '2026-10-26T01:00:00.000Z'
    );
  });
});
