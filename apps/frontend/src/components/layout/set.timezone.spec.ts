import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDayjs } from './set.timezone';

const originalTz = process.env.TZ;

// The dayjs timezone plugin reads the runtime zone, so these specs have to move
// the host into the calendar zone to reproduce the repeated-hour bug.
const useZones = (runtime: string, calendar: string) => {
  process.env.TZ = runtime;
  vi.stubGlobal('localStorage', { getItem: () => calendar });
};

describe('newDayjs', () => {
  beforeEach(() => {
    useZones('UTC', 'America/Los_Angeles');
  });

  afterEach(() => {
    process.env.TZ = originalTz;
    vi.unstubAllGlobals();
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

  it('keeps the instant and wall time inside the repeated hour', () => {
    useZones('America/Los_Angeles', 'America/Los_Angeles');

    // 01:30 PST is the second 01:00 on 1 November 2026.
    const iso = '2026-11-01T09:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-11-01T01:30');
  });

  it('keeps the first occurrence of the repeated hour too', () => {
    useZones('America/Los_Angeles', 'America/Los_Angeles');

    // 01:30 PDT is the first 01:00 on 1 November 2026.
    const iso = '2026-11-01T08:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-11-01T01:30');
  });

  it.each([
    'America/Los_Angeles',
    'America/Denver',
    'America/New_York',
    'Europe/London',
    'UTC',
    'Asia/Tokyo',
  ])('shows the calendar wall clock when the host is %s', (runtime) => {
    useZones(runtime, 'America/Los_Angeles');

    // 01:30 PDT is the first occurrence and 01:30 PST the second one.
    for (const [iso, offset] of [
      ['2026-11-01T08:30:00.000Z', '-07:00'],
      ['2026-11-01T09:30:00.000Z', '-08:00'],
    ]) {
      const date = newDayjs(iso);

      expect(date.toISOString()).toBe(iso);
      expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-11-01T01:30');
      expect(date.format('Z')).toBe(offset);
    }
  });

  it('keeps Date inputs inside both occurrences of the repeated hour', () => {
    // Calendar matching calls newDayjs(post.publishDate) with a Date, so the
    // repeated-hour regression has to hold for Date inputs too. The host is a
    // different US zone that also repeats 01:00 that night.
    useZones('America/New_York', 'America/Los_Angeles');

    for (const [iso, offset] of [
      ['2026-11-01T08:30:00.000Z', '-07:00'],
      ['2026-11-01T09:30:00.000Z', '-08:00'],
    ]) {
      const date = newDayjs(new Date(iso));

      expect(date.toISOString()).toBe(iso);
      expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-11-01T01:30');
      expect(date.format('Z')).toBe(offset);
    }
  });

  it('keeps the instant when the zones differ', () => {
    useZones('UTC', 'Asia/Manila');

    const iso = '2026-11-01T09:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('HH:mm')).toBe('17:30');
  });

  it('shows the calendar offset while the runtime zone springs forward', () => {
    useZones('America/Los_Angeles', 'Europe/Berlin');

    const iso = '2026-03-08T09:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-03-08T10:30');
    expect(date.format('Z')).toBe('+01:00');
  });

  it('does not use the runtime offset when both zones change clocks', () => {
    useZones('Europe/Berlin', 'Europe/London');

    const iso = '2026-03-29T01:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-03-29T02:30');
    expect(date.format('Z')).toBe('+01:00');
  });

  it('shows the calendar wall clock when the runtime wall time is skipped', () => {
    useZones('Europe/London', 'Europe/Berlin');

    const iso = '2026-03-29T00:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm')).toBe('2026-03-29T01:30');
    expect(date.format('Z')).toBe('+01:00');
  });

  it('keeps the zero-offset calendar wall clock through clone and add', () => {
    // The host skips 02:00–02:59 on 8 March, while the UTC calendar still has that
    // wall hour. Building it by shifting the internal date left clone()/add() reading
    // a minute off in the host zone.
    useZones('America/Los_Angeles', 'UTC');

    const iso = '2026-03-08T02:30:00.000Z';
    const date = newDayjs(iso);

    expect(date.toISOString()).toBe(iso);
    expect(date.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-03-08T02:30 +00:00');
    expect(date.clone().format('YYYY-MM-DD HH:mm')).toBe('2026-03-08 02:30');
    expect(date.add(1, 'hour').format('YYYY-MM-DD HH:mm')).toBe('2026-03-08 03:30');
  });

  it('updates the offset when adding time across the fall-back day', () => {
    useZones('America/Los_Angeles', 'America/Los_Angeles');

    // 01:30 PDT is the first occurrence of the repeated hour.
    const date = newDayjs('2026-11-01T08:30:00.000Z');
    const added = date.add(1, 'hour');

    expect(added.toISOString()).toBe('2026-11-01T09:30:00.000Z');
    expect(added.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-11-01T01:30 -08:00');
  });

  it('updates the offset when adding time across the spring-forward day', () => {
    useZones('America/Los_Angeles', 'America/Los_Angeles');

    // 01:30 PST is followed by 03:30 PDT.
    const date = newDayjs('2026-03-08T09:30:00.000Z');
    const added = date.add(1, 'hour');

    expect(added.toISOString()).toBe('2026-03-08T10:30:00.000Z');
    expect(added.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-03-08T03:30 -07:00');
  });

  it('keeps chained and cloned adds in the calendar zone', () => {
    useZones('America/Los_Angeles', 'Europe/Berlin');

    // Berlin springs forward at 02:00 local on 29 March.
    const date = newDayjs('2026-03-29T00:30:00.000Z');
    const added = date.clone().add(1, 'hour');

    expect(added.toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(added.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-03-29T03:30 +02:00');

    const next = added.add(1, 'hour');
    expect(next.toISOString()).toBe('2026-03-29T02:30:00.000Z');
    expect(next.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-03-29T04:30 +02:00');

    const back = added.subtract(1, 'hour');
    expect(back.toISOString()).toBe('2026-03-29T00:30:00.000Z');
    expect(back.format('YYYY-MM-DDTHH:mm Z')).toBe('2026-03-29T01:30 +01:00');
  });

  it('leaves calendar-month arithmetic to dayjs', () => {
    useZones('UTC', 'UTC');

    const date = newDayjs('2026-01-15T12:00:00.000Z');

    expect(date.add(1, 'M').format('YYYY-MM-DDTHH:mm')).toBe('2026-02-15T12:00');
  });

  it('still parses a date-only string as calendar midnight', () => {
    useZones('UTC', 'America/Los_Angeles');

    const date = newDayjs('2026-03-08');

    expect(date.toISOString()).toBe('2026-03-08T08:00:00.000Z');
    expect(date.format('YYYY-MM-DD')).toBe('2026-03-08');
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
