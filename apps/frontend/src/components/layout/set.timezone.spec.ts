import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('uses the explicit client zone offset on either side of a DST transition', () => {
    expect(
      newDayjs('2026-04-04T09:00:00', 'Australia/Sydney')
        .utc()
        .toISOString()
    ).toBe('2026-04-03T22:00:00.000Z');
    expect(
      newDayjs('2026-04-06T09:00:00', 'Australia/Sydney')
        .utc()
        .toISOString()
    ).toBe('2026-04-05T23:00:00.000Z');
    expect(
      newDayjs('2026-10-04T09:00:00', 'Australia/Sydney')
        .utc()
        .toISOString()
    ).toBe('2026-10-03T22:00:00.000Z');
  });

  it('preserves the same instant when switching between client and user zones', () => {
    const instant = '2026-03-08T09:00:00';
    const client = newDayjs(instant, 'America/New_York');
    const user = newDayjs(client, 'Asia/Manila');

    expect(client.utc().toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(user.utc().toISOString()).toBe(client.utc().toISOString());
    expect(user.format('YYYY-MM-DD HH:mm')).toBe('2026-03-08 21:00');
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

describe('newDayjs on the runtime zone DST day', () => {
  const original = process.env.TZ;
  afterEach(() => {
    process.env.TZ = original;
  });

  it('keeps the calendar date when the runtime zone changes clocks that day', () => {
    process.env.TZ = 'Australia/Sydney'; // Sydney starts DST on 2026-10-04
    const d = newDayjs('2026-10-04', 'Europe/Berlin');
    expect(d.format('YYYY-MM-DD HH:mm')).toBe('2026-10-04 00:00');
    expect(d.endOf('day').format('YYYY-MM-DD')).toBe('2026-10-04');
  });
});
