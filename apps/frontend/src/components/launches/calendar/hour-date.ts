import dayjs from 'dayjs';

// The calendar's wall date for a row, shifted by whole days. Built on UTC so
// adding a day never lands on a DST-shortened/lengthened local day.
const wallDate = (date: dayjs.Dayjs, dayOffset: number) =>
  dayjs
    .utc(date.format('YYYY-MM-DD'))
    .add(dayOffset, 'day')
    .format('YYYY-MM-DD');

// `dayjs.tz` resolves a wall time repeated by a fall-back transition to its
// later occurrence. A row labelled 01:00 must start when 01:00 first occurs:
// otherwise the 00:00 row stays several wall hours wide and the first
// occurrence's posts render under the 12:00 AM label. A fall-back can shift the
// clock by more than an hour — two hours in Antarctica/Troll, three in
// Antarctica/Casey — so sample every offset the zone uses within a day either
// side and keep the earliest candidate that reads back as the same wall time.
const OFFSET_SAMPLE_HOURS = [-24, -18, -12, -6, 0, 6, 12, 18, 24];

const firstWallOccurrence = (
  resolved: dayjs.Dayjs,
  wallTime: string,
  timezone: string
) => {
  const wall = dayjs.utc(wallTime);
  const instant = resolved.valueOf();
  const offsets = new Set(
    OFFSET_SAMPLE_HOURS.map((hours) =>
      dayjs(instant + hours * 60 * 60 * 1000)
        .tz(timezone)
        .utcOffset()
    )
  );

  let earliest = resolved;
  for (const offset of offsets) {
    const candidate = wall.subtract(offset, 'minute').tz(timezone);
    if (
      candidate.format('YYYY-MM-DDTHH:mm') === wallTime &&
      candidate.valueOf() < earliest.valueOf()
    ) {
      earliest = candidate;
    }
  }
  return earliest;
};

// Build the instant for an hour row in the calendar's zone. Adding hours to
// midnight is instant arithmetic and keeps midnight's offset, so after a DST
// change every later hour is an hour off. Rebuilding the wall time also lets
// `hour` roll past 23 to address the next day's midnight as a row's end.
export const hourDate = (
  date: dayjs.Dayjs,
  hour: number,
  timezone: string
) => {
  const dayOffset = Math.floor(hour / 24);
  const hourOfDay = ((hour % 24) + 24) % 24;
  const wallTime = `${wallDate(date, dayOffset)}T${String(
    hourOfDay
  ).padStart(2, '0')}:00`;

  // Return the zoned object as-is: re-wrapping an already-zoned dayjs through
  // newDayjs re-applies the offset and lands an hour late for the repeated hour
  // when the runtime zone matches the calendar zone.
  return firstWallOccurrence(
    dayjs.tz(wallTime, timezone),
    wallTime,
    timezone
  );
};

// Half-open [start, end) range covered by one hour row. On a fall-back day the
// repeated wall hours make the affected rows wider; on a spring-forward day the
// skipped hour makes one row empty. Either way every instant of the local day
// falls in exactly one row — no gap and no double coverage.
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
