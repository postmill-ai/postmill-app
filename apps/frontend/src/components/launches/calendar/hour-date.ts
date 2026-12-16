import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezonePlugin from 'dayjs/plugin/timezone';
import {
  getTimezone,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

// Read an instant's calendar wall clock and zone offset with Intl. dayjs's tz
// plugin re-derives both by formatting and parsing a locale string, which picks
// the runtime offset when the runtime zone matches the calendar zone, so it
// cannot be trusted to compare repeated or skipped wall times.
const wallFormatters = new Map<string, Intl.DateTimeFormat>();

const zonedParts = (instant: number, timezone: string) => {
  let formatter = wallFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    wallFormatters.set(timezone, formatter);
  }

  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') {
      values[part.type] = part.value;
    }
  }

  // Some ICU locales report midnight as hour 24.
  const hour = values.hour === '24' ? '00' : values.hour;
  const wall = `${values.year}-${values.month}-${values.day}T${hour}:${values.minute}`;
  const offset =
    Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(hour),
      Number(values.minute),
      Number(values.second)
    ) -
    Math.floor(instant / 1000) * 1000;

  return { wall, offset };
};

// The calendar's wall date for a row, shifted by whole days. Built on UTC so
// adding a day never lands on a DST-shortened/lengthened local day.
const wallDate = (date: dayjs.Dayjs, dayOffset: number) =>
  dayjs
    .utc(date.format('YYYY-MM-DD'))
    .add(dayOffset, 'day')
    .format('YYYY-MM-DD');

const pad = (value: number) => String(value).padStart(2, '0');

// `dayjs.tz` resolves a wall time repeated by a fall-back transition to its
// later occurrence. A row labelled 01:00 must start when 01:00 first occurs:
// otherwise the 00:00 row stays several wall hours wide and the first
// occurrence's posts render under the 12:00 AM label. A fall-back can shift the
// clock by more than an hour — two hours in Antarctica/Troll, three in
// Antarctica/Casey — so try every offset the zone uses around the wall time and
// keep the earliest instant that reads back as that wall time. Sampling a day
// and a half either side brackets any single transition. A wall time no offset
// reads back was skipped by a spring-forward transition; that row is empty and
// starts at the transition (see `skippedWallStart`).
const OFFSET_SAMPLE_HOURS = [-36, 0, 36];

// A wall time inside a spring-forward gap has no instant, so its row is empty:
// it must start where the clock jumps over the gap, which is the transition
// instant. dayjs's guess for a skipped wall time keeps the pre-transition offset
// instead, which lands later than the transition once a zone skips more than an
// hour (Antarctica/Troll skips two hours, Antarctica/Casey skipped three). The
// 02:00 guess would then sit after the 03:00 row and cover 01:00-03:00 twice.
// The zone's offsets bracket the instant the offset changes, and between them
// the wall clock only moves forward, so bisect for the first instant at or past
// the skipped wall time. Returns null when the sampled offsets cannot bracket
// the transition, leaving the caller's dayjs guess in place.
const skippedWallStart = (
  wallInstant: number,
  wallTime: string,
  timezone: string,
  offsets: number[]
) => {
  let before = wallInstant - Math.max(...offsets);
  let after = wallInstant - Math.min(...offsets);

  if (
    zonedParts(before, timezone).wall >= wallTime ||
    zonedParts(after, timezone).wall < wallTime
  ) {
    return null;
  }

  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (zonedParts(middle, timezone).wall >= wallTime) {
      after = middle;
    } else {
      before = middle;
    }
  }

  return after;
};

const firstWallOccurrence = (
  resolved: dayjs.Dayjs,
  wallTime: string,
  timezone: string
) => {
  const wallInstant = Date.parse(`${wallTime}:00Z`);
  const offsets = new Set<number>();
  for (const hours of OFFSET_SAMPLE_HOURS) {
    offsets.add(
      zonedParts(wallInstant + hours * 60 * 60 * 1000, timezone).offset
    );
  }

  let earliest: number | null = null;
  for (const offset of offsets) {
    const candidate = wallInstant - offset;
    if (
      zonedParts(candidate, timezone).wall === wallTime &&
      (earliest === null || candidate < earliest)
    ) {
      earliest = candidate;
    }
  }

  if (earliest !== null) {
    return newDayjs(earliest, timezone);
  }

  const skipped = skippedWallStart(wallInstant, wallTime, timezone, [
    ...offsets,
  ]);
  return skipped === null ? resolved : newDayjs(skipped, timezone);
};

// A week column asks for the same 25 boundaries (hour 0..24) from 48 call sites,
// and the grid re-renders on the minute ticker, so building them per row repeats
// the zoned work on every render. Cache one day column's boundaries, keyed by
// wall day and zone so a date or timezone change cannot reuse stale rows.
const MAX_CACHED_DAYS = 256;
const dayStarts = new Map<string, dayjs.Dayjs[]>();

const buildDayStarts = (wallDay: string, timezone: string) => {
  const midnight = Date.parse(`${wallDay}T00:00:00Z`);

  // Sample the zone's offsets across the surrounding day and a half. When they
  // all agree, no transition touches this column and each row is one arithmetic
  // step from midnight. Only transition columns need per-row resolution.
  const sampled = OFFSET_SAMPLE_HOURS.map(
    (hours) => zonedParts(midnight + hours * 60 * 60 * 1000, timezone).offset
  );
  const stableOffset = sampled.every((offset) => offset === sampled[0])
    ? sampled[0]
    : null;

  return Array.from({ length: 25 }, (_, hour) => {
    const wallInstant = midnight + hour * 60 * 60 * 1000;
    if (stableOffset !== null) {
      return newDayjs(wallInstant - stableOffset, timezone);
    }
    const wallTime = new Date(wallInstant).toISOString().slice(0, 16);
    return firstWallOccurrence(
      dayjs.tz(wallTime, timezone),
      wallTime,
      timezone
    );
  });
};

const dayStartsFor = (wallDay: string, timezone: string) => {
  const key = `${timezone}|${wallDay}`;
  const cached = dayStarts.get(key);
  if (cached) {
    return cached;
  }

  const starts = buildDayStarts(wallDay, timezone);
  dayStarts.set(key, starts);
  if (dayStarts.size > MAX_CACHED_DAYS) {
    const oldest = dayStarts.keys().next().value;
    if (oldest !== undefined) {
      dayStarts.delete(oldest);
    }
  }
  return starts;
};

// Build the instant for a wall time in the calendar's zone. Adding minutes to
// midnight is instant arithmetic and keeps midnight's offset, so after a DST
// change every later minute is an hour off. Rebuilding the wall time also lets
// the offset roll past 23:59 to address the next day's midnight.
export const wallTimeDate = (
  date: dayjs.Dayjs,
  minutes: number,
  timezone: string
) => {
  const dayOffset = Math.floor(minutes / (24 * 60));
  const minuteOfDay = ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);
  const hourOfDay = Math.floor(minuteOfDay / 60);
  const minuteOfHour = minuteOfDay % 60;
  const wall = `${wallDate(date, dayOffset)}T${pad(hourOfDay)}:${pad(
    minuteOfHour
  )}`;

  return firstWallOccurrence(dayjs.tz(wall, timezone), wall, timezone);
};

// Build the instant for an hour row in the calendar's zone. Adding hours to
// midnight is instant arithmetic and keeps midnight's offset, so after a DST
// change every later hour is an hour off. Rebuilding the wall time also lets
// `hour` roll past 23 to address the next day's midnight as a row's end.
export const hourDate = (
  date: dayjs.Dayjs,
  hour: number,
  timezone: string = getTimezone()
) => {
  const dayOffset = Math.floor(hour / 24);
  const hourOfDay = ((hour % 24) + 24) % 24;
  return dayStartsFor(wallDate(date, dayOffset), timezone)[hourOfDay];
};

// Half-open [start, end) range covered by one hour row. On a fall-back day the
// repeated wall hours make the affected rows wider; on a spring-forward day the
// skipped hours make their rows empty, except that a sub-hour skip
// (Australia/Lord_Howe's 30 minutes) leaves the start of the first skipped row.
// Either way every instant of the local day falls in exactly one row — no gap
// and no double coverage.
export const hourRange = (
  date: dayjs.Dayjs,
  hour: number,
  timezone: string
) => ({
  start: hourDate(date, hour, timezone),
  end: hourDate(date, hour + 1, timezone),
});

// The matching CalendarColumn uses: half-open, so a post on a row boundary
// belongs to the later row only. Compares instants numerically because dayjs's
// zoned `startOf`/`endOf` (and the comparisons built on them) read the runtime
// zone's fields, which is wrong whenever the calendar zone differs from it.
export const isInHourRange = (
  publishDate: dayjs.ConfigType,
  range: { start: dayjs.Dayjs; end: dayjs.Dayjs }
) => {
  // Only the instant matters here, so do not resolve the zone: dayjs's tz
  // conversion mis-handles instants in the repeated hour when the runtime zone
  // matches the calendar zone.
  const at = dayjs(publishDate).valueOf();
  return at >= range.start.valueOf() && at < range.end.valueOf();
};
