'use client';
import dayjs, { ConfigType } from 'dayjs';
import { FC, useEffect } from 'react';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';
import relativeTime from 'dayjs/plugin/relativeTime';
dayjs.extend(timezone);
dayjs.extend(utc);
dayjs.extend(relativeTime);

const { utc: originalUtc } = dayjs;

// Browsers with storage disabled (Chrome "block all cookies", Safari private
// mode, some embeds) throw on storage access. Storage is a nicety here — fall
// back to the runtime timezone instead of crashing. getTimezone runs at module
// scope via the composer store import chain, so an unguarded read would keep
// the whole composer chunk from loading.
const storageGet = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

const getZonedFormatter = (timezoneName: string) => {
  let formatter = zonedFormatters.get(timezoneName);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezoneName,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zonedFormatters.set(timezoneName, formatter);
  }
  return formatter;
};

// The calendar wall clock and the real offset for an instant. Reads the parts in
// the calendar zone instead of re-parsing a wall-clock string in the runtime zone,
// which is what dayjs's tz() plugin does and where the repeated-hour bug lives.
const getZonedParts = (instant: Date, timezoneName: string) => {
  const parts: Record<string, string> = {};
  for (const part of getZonedFormatter(timezoneName).formatToParts(instant)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  // Some ICU locales report midnight as hour 24; normalise it so Date.UTC below
  // lands on the right calendar date.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const wallAsUtc = Date.UTC(year, month - 1, day, Number(hour), minute, second);

  return {
    year,
    month,
    day,
    hour: Number(hour),
    minute,
    second,
    offset: Math.round((wallAsUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000),
  };
};

const zonedFromInstant = (plain: dayjs.Dayjs, timezoneName: string) => {
  const instant = plain.toDate();
  const parts = getZonedParts(instant, timezoneName);

  // A zero-offset calendar zone (UTC, or London in winter) has the UTC wall clock,
  // so a plain UTC value already shows the correct wall time and offset while
  // keeping clone()/add() reading the same instant. Building such a value from
  // utcOffset(0) or by shifting `$d` fails because dayjs treats a zero cached
  // offset as "use the runtime offset".
  if (parts.offset === 0) {
    const u = dayjs.utc(instant);
    (u as any).$x = { ...((u as any).$x ?? {}), $timezone: timezoneName };
    return u;
  }

  const millisecond = plain.millisecond();
  const wall = new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    millisecond
  );

  // Build the calendar wall clock in the runtime zone and attach the calendar
  // offset. dayjs formats from the cached local parts, and the offset keeps
  // valueOf()/toISOString() on the original instant. Shifting `plain` with
  // utcOffset() instead would show the runtime wall clock, not the calendar's.
  const wallMatches =
    wall.getFullYear() === parts.year &&
    wall.getMonth() === parts.month - 1 &&
    wall.getDate() === parts.day &&
    wall.getHours() === parts.hour &&
    wall.getMinutes() === parts.minute &&
    wall.getSeconds() === parts.second;

  if (wallMatches) {
    const d = dayjs(wall).utcOffset(parts.offset, true);
    (d as any).$x = { ...((d as any).$x ?? {}), $timezone: timezoneName };
    return d;
  }

  // The runtime zone can skip the calendar wall time during its own spring-forward
  // transition, in which case `new Date` normalises it. Build the display value
  // from the calendar parts directly so formatting still shows the wall clock.
  const d = dayjs.utc(
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, millisecond)
  );
  const instantMs = instant.getTime();
  (d as any).$u = false;
  (d as any).$offset = parts.offset;
  (d as any).$d = new Date(instantMs);
  (d as any).$x = { ...((d as any).$x ?? {}), $timezone: timezoneName, $localOffset: -parts.offset };
  return d;
};

export const getTimezone = () => {
  if (typeof window === 'undefined') {
    return dayjs.tz.guess();
  }
  return storageGet('timezone') || dayjs.tz.guess();
};

export const newDayjs = (config?: ConfigType) => {
  const timezoneName = getTimezone();

  // Zone-less ISO strings (a date, or a date and time with "T" or a space) are
  // wall times in the user's timezone, so parse them there; reading them in the
  // browser's timezone shifts the time (and the day) when the two differ.
  // Strings with "Z" or an offset are instants and keep their meaning.
  const isWallTime =
    typeof config === 'string' &&
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(config);

  if (isWallTime) {
    const d = dayjs.tz(config, timezoneName);
    (d as any).local = () => d;
    return d;
  }

  const plain = dayjs(config);
  if (!plain.isValid()) {
    (plain as any).local = () => plain;
    return plain;
  }

  // dayjs's tz() re-derives the offset by formatting a locale string and parsing
  // it back in the runtime zone. When the runtime zone changes clocks, that parse
  // can pick the runtime offset instead of the calendar offset even though the
  // instant is preserved, so the displayed wall clock and offset are wrong. Build
  // every value from the calendar parts instead of trusting tz().
  const d = zonedFromInstant(plain, timezoneName);
  (d as any).local = () => d;
  return d;
};

// Short, common timezone abbreviation (PST/PDT/EST/…) for the active timezone.
// Uses native Intl so it stays DST-aware without the dayjs advancedFormat plugin;
// non-US zones fall back to a short GMT±N form.
export const getTimezoneAbbr = (d?: dayjs.Dayjs) => {
  const tz = getTimezone();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    timeZoneName: 'short',
  }).formatToParts((d ?? newDayjs()).toDate());
  return parts.find((p) => p.type === 'timeZoneName')?.value || tz;
};

export const getTimezoneLabel = (d?: dayjs.Dayjs) => {
  const timezoneName = getTimezone();
  const place = timezoneName.split('/').pop()?.replaceAll('_', ' ') || timezoneName;
  const abbreviation = getTimezoneAbbr(d);
  return abbreviation === place ? abbreviation : `${abbreviation} ${place}`;
};

const SetTimezone: FC = () => {
  useEffect(() => {
    dayjs.utc = (config?: ConfigType, format?: string, strict?: boolean) => {
      const result = originalUtc(config, format, strict);

      // Attach `.local()` method to the returned Dayjs object
      result.local = function () {
        return result.tz(getTimezone());
      };

      return result;
    };
    if (storageGet('timezone')) {
      dayjs.tz.setDefault(getTimezone());
    }
  }, []);
  return null;
};

export default SetTimezone;
