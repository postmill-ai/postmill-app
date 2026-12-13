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

  // Return the zoned object as-is: re-wrapping an already-zoned dayjs through
  // newDayjs re-applies the offset and lands an hour late for the repeated hour
  // when the runtime zone matches the calendar zone.
  return dayjs.tz(
    `${wallDate(date, dayOffset)}T${pad(hourOfDay)}:${pad(minuteOfHour)}`,
    timezone
  );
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
