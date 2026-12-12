/**
 * A `Date` implementation whose local-time methods and multi-argument
 * constructor behave as if the host process ran in `timeZone`.
 *
 * Packages that run Vitest with `pool: 'threads'` execute specs in worker
 * threads, where changing `process.env.TZ` does not change the worker's time
 * zone. Installing this constructor with
 * `vi.stubGlobal('Date', createHostDate('America/Los_Angeles'))` lets a spec
 * exercise host-zone behaviour without depending on (or mutating) the machine
 * zone the test process happened to start with.
 *
 * Only local-time operations are simulated; UTC methods and instants are the
 * real ones. Restore the global with `vi.unstubAllGlobals()`.
 */
const RealDate = Date;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatter = (timeZone: string) => {
  let instance = formatters.get(timeZone);
  if (!instance) {
    instance = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, instance);
  }
  return instance;
};

const zonedParts = (instantMs: number, timeZone: string): ZonedParts => {
  const parts: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(instantMs)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  // Some ICU locales report midnight as hour 24.
  const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
  return {
    year: Number(parts.year),
    month: Number(parts.month) - 1,
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
};

const offsetMinutes = (instantMs: number, timeZone: string) => {
  const parts = zonedParts(instantMs, timeZone);
  const wallAsUtc = RealDate.UTC(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  // Match the engine's offset resolution, which works to whole seconds.
  const wholeSeconds = Math.floor(instantMs / 1000) * 1000;
  return Math.round((wallAsUtc - wholeSeconds) / MINUTE_MS);
};

const sameParts = (left: ZonedParts, right: ZonedParts) =>
  left.year === right.year &&
  left.month === right.month &&
  left.day === right.day &&
  left.hour === right.hour &&
  left.minute === right.minute &&
  left.second === right.second;

// Resolve a wall-clock time in `timeZone` to an instant, following the host
// Date constructor: ambiguous repeated hours pick the earlier instant and a
// skipped hour normalises forward by the gap.
const instantFromWall = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  timeZone: string
) => {
  const utcGuess = RealDate.UTC(
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond
  );
  const before = offsetMinutes(utcGuess - 12 * HOUR_MS, timeZone);
  const after = offsetMinutes(utcGuess + 12 * HOUR_MS, timeZone);
  const target: ZonedParts = { year, month, day, hour, minute, second };

  const candidates = [...new Set([before, after])]
    .map((offset) => utcGuess - offset * MINUTE_MS)
    .filter((instant) => sameParts(zonedParts(instant, timeZone), target));

  if (candidates.length) {
    return Math.min(...candidates);
  }

  // The wall time is skipped: use the pre-transition offset, which moves the
  // instant forward by the gap exactly like `new Date(...)` does.
  return utcGuess - before * MINUTE_MS;
};

// A zone-less date-time string (ISO or not) parses as local time; a date-only
// ISO string and a string with Z, an offset or GMT/UTC name an instant. The real
// engine parses local strings in the real zone, so re-read that wall clock and
// resolve it in the simulated zone. dayjs's tz() relies on this round trip.
const EXPLICIT_ZONE = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC)\b.*)$/i;

const parseInZone = (value: string, timeZone: string) => {
  const real = new RealDate(value);
  const text = value.trim();
  if (
    Number.isNaN(real.getTime()) ||
    /^\d{4}-\d{2}-\d{2}$/.test(text) ||
    EXPLICIT_ZONE.test(text)
  ) {
    return real.getTime();
  }
  return instantFromWall(
    real.getFullYear(),
    real.getMonth(),
    real.getDate(),
    real.getHours(),
    real.getMinutes(),
    real.getSeconds(),
    real.getMilliseconds(),
    timeZone
  );
};

class HostDate extends RealDate {
  static parse(value: string) {
    return parseInZone(String(value), currentTimeZone);
  }

  private parts() {
    return zonedParts(this.getTime(), this.timeZone);
  }

  private setWall(changes: Partial<ZonedParts> & { millisecond?: number }) {
    const parts = { ...this.parts(), ...changes };
    const instant = instantFromWall(
      parts.year,
      parts.month,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      parts.millisecond ?? this.getMilliseconds(),
      this.timeZone
    );
    RealDate.prototype.setTime.call(this, instant);
    return instant;
  }

  getFullYear() {
    return this.parts().year;
  }

  getMonth() {
    return this.parts().month;
  }

  getDate() {
    return this.parts().day;
  }

  getHours() {
    return this.parts().hour;
  }

  getMinutes() {
    return this.parts().minute;
  }

  getSeconds() {
    return this.parts().second;
  }

  getMilliseconds() {
    return new RealDate(this.getTime()).getUTCMilliseconds();
  }

  getDay() {
    const parts = this.parts();
    return new RealDate(
      RealDate.UTC(parts.year, parts.month, parts.day)
    ).getUTCDay();
  }

  getTimezoneOffset() {
    return -offsetMinutes(this.getTime(), this.timeZone);
  }

  setFullYear(year: number, month?: number, date?: number) {
    return this.setWall({
      year,
      ...(month === undefined ? {} : { month }),
      ...(date === undefined ? {} : { day: date }),
    });
  }

  setMonth(month: number, date?: number) {
    return this.setWall({
      month,
      ...(date === undefined ? {} : { day: date }),
    });
  }

  setDate(date: number) {
    return this.setWall({ day: date });
  }

  setHours(hours: number, minutes?: number, seconds?: number, ms?: number) {
    return this.setWall({
      hour: hours,
      ...(minutes === undefined ? {} : { minute: minutes }),
      ...(seconds === undefined ? {} : { second: seconds }),
      ...(ms === undefined ? {} : { millisecond: ms }),
    });
  }

  setMinutes(minutes: number, seconds?: number, ms?: number) {
    return this.setWall({
      minute: minutes,
      ...(seconds === undefined ? {} : { second: seconds }),
      ...(ms === undefined ? {} : { millisecond: ms }),
    });
  }

  setSeconds(seconds: number, ms?: number) {
    return this.setWall({
      second: seconds,
      ...(ms === undefined ? {} : { millisecond: ms }),
    });
  }

  setMilliseconds(ms: number) {
    return this.setWall({ millisecond: ms });
  }

  constructor(...args: unknown[]) {
    const timeZone = currentTimeZone;
    if (args.length === 0) {
      super(RealDate.now());
    } else if (args.length === 1) {
      super(
        typeof args[0] === 'string'
          ? parseInZone(args[0], timeZone)
          : (args[0] as number)
      );
    } else {
      const [year, month, day = 1, hour = 0, minute = 0, second = 0, ms = 0] =
        args as number[];
      super(
        instantFromWall(
          year >= 0 && year <= 99 ? 1900 + year : year,
          month,
          day,
          hour,
          minute,
          second,
          ms,
          timeZone
        )
      );
    }
    this.timeZone = timeZone;
  }

  private timeZone: string;
}

let currentTimeZone = 'UTC';

/**
 * Build a `Date` constructor that runs its local-time API in `timeZone`.
 * Subsequent calls to `createHostDate` update the zone for the shared class,
 * so specs that switch zones between cases do not need to reinstall it.
 */
export const createHostDate = (timeZone: string) => {
  currentTimeZone = timeZone;
  return HostDate as unknown as DateConstructor;
};
