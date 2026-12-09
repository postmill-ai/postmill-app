import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newDayjs } from './set.timezone';

describe('newDayjs', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/Los_Angeles',
    });
  });

  it.each([
    '2026-08-28T09:00:00',
    '2026-08-28 09:00:00',
  ])('parses %s as a wall time in the configured zone', (value) => {
    const date = newDayjs(value);

    expect(date.format('YYYY-MM-DD HH:mm:ss Z')).toBe(
      '2026-08-28 09:00:00 -07:00'
    );
    expect(date.utc().toISOString()).toBe('2026-08-28T16:00:00.000Z');
  });

  it('parses a date-only value as midnight on that configured-zone date', () => {
    expect(newDayjs('2026-08-28').format('YYYY-MM-DD HH:mm:ss Z')).toBe(
      '2026-08-28 00:00:00 -07:00'
    );
  });

  it.each([
    '2026-08-28T16:00:00Z',
    '2026-08-28T18:00:00+02:00',
  ])('preserves the instant represented by %s', (value) => {
    const date = newDayjs(value);

    expect(date.utc().toISOString()).toBe('2026-08-28T16:00:00.000Z');
    expect(date.format('YYYY-MM-DD HH:mm:ss Z')).toBe(
      '2026-08-28 09:00:00 -07:00'
    );
  });

  it('uses the configured zone offset for the wall time date across DST', () => {
    expect(newDayjs('2026-10-15T09:00:00').utc().toISOString()).toBe(
      '2026-10-15T16:00:00.000Z'
    );
    expect(newDayjs('2026-11-15T09:00:00').utc().toISOString()).toBe(
      '2026-11-15T17:00:00.000Z'
    );
  });
});
