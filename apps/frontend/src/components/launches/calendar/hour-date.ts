import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezonePlugin from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

// The calendar's wall date for a row, shifted by whole days. Built on UTC so
// adding a day never lands on a DST-shortened/lengthened local day.
const wallDate = (date: dayjs.Dayjs, dayOffset: number) =>
  dayjs
    .utc(date.format('YYYY-MM-DD'))
    .add(dayOffset, 'day')
    .format('YYYY-MM-DD');

const pad = (value: number) => String(value).padStart(2, '0');

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

const zonedFormatter = (timezone: string) => {
  let formatter = zonedFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    zonedFormatters.set(timezone, formatter);
  }
  return formatter;
};

// The wall clock and real offset of an instant in the calendar zone. Reads
// Intl parts instead of dayjs's tz(), which re-applies the runtime offset in
// the repeated hour when both zones match.
const zonedParts = (instant: number, timezone: string) => {
  const parts: Record<string, string> = {};
  for (const part of zonedFormatter(timezone).formatToParts(
    new Date(instant)
  )) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  // Some ICU locales report midnight as hour 24.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const wall = `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}`;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(hour),
    Number(parts.minute)
  );

  return {
    wall,
    offsetMinutes: Math.round((asUtc - instant) / 60_000),
  };
};

const zonedInstant = (instant: number, timezone: string) => {
  const { offsetMinutes } = zonedParts(instant, timezone);
  return dayjs(instant).utcOffset(offsetMinutes);
};

// dayjs.tz seeds its offset guess from the current instant, so an ambiguous
// wall time (the repeated fall-back hour) resolves to the first occurrence when
// the zone is in daylight time and the second when it is in standard time.
// A row labelled 01:00 must start when 01:00 first occurs: otherwise the 00:00
// row stays two wall hours wide and the first occurrence's posts render under
// the 12:00 AM label. Probe the whole- and half-hour DST shifts backwards and
// keep the earliest instant that still reads as the same wall time.
const firstOccurrence = (
  date: dayjs.Dayjs,
  wall: string,
  timezone: string
) => {
  for (const minutes of [60, 30]) {
    const candidate = date.valueOf() - minutes * 60_000;
    if (zonedParts(candidate, timezone).wall === wall) {
      return zonedInstant(candidate, timezone);
    }
  }
  return date;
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

  // Return the zoned object as-is: re-wrapping an already-zoned dayjs through
  // newDayjs re-applies the offset and lands an hour late for the repeated hour
  // when the runtime zone matches the calendar zone.
  return firstOccurrence(dayjs.tz(wall, timezone), wall, timezone);
};

// Build the instant for an hour row in the calendar's zone. `hour` may roll
// past 23 so a row can address the next day's midnight as its end.
export const hourDate = (
  date: dayjs.Dayjs,
  hour: number,
  timezone: string
) => wallTimeDate(date, hour * 60, timezone);

// Half-open [start, end) range covered by one hour row. On a fall-back day the
// repeated wall hour makes the row two instants wide; on a spring-forward day
// the skipped hour makes one row empty. Either way every instant of the local
// day falls in exactly one row — no gap and no double coverage.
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
