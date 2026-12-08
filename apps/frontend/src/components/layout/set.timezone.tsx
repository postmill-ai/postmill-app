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

export const getTimezone = () => {
  if (typeof window === 'undefined') {
    return dayjs.tz.guess();
  }
  return localStorage.getItem('timezone') || dayjs.tz.guess();
};

export const newDayjs = (
  config?: ConfigType,
  timezoneName: string = getTimezone()
) => {
  const isWallTime =
    typeof config === 'string' &&
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(
      config
    );
  // dayjs.tz(string, zone) gets the instant right but can leave the wrong date
  // fields when the runtime's own zone changes clocks that day, so re-read the
  // instant in the zone.
  const d = isWallTime
    ? dayjs(dayjs.tz(config, timezoneName)).tz(timezoneName)
    : dayjs(config).tz(timezoneName);
  (d as any).local = () => d;
  return d;
};

// Short, common timezone abbreviation (PST/PDT/EST/…) for the active timezone.
// Uses native Intl so it stays DST-aware without the dayjs advancedFormat plugin;
// non-US zones fall back to a short GMT±N form.
export const getTimezoneAbbr = (
  d?: dayjs.Dayjs,
  timezoneName: string = getTimezone()
) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezoneName,
    timeZoneName: 'short',
  }).formatToParts((d ?? newDayjs(undefined, timezoneName)).toDate());
  return parts.find((p) => p.type === 'timeZoneName')?.value || timezoneName;
};

export const getTimezonePlace = (timezoneName: string) =>
  timezoneName.split('/').pop()?.replaceAll('_', ' ') || timezoneName;

export const getTimezoneLabel = (
  d?: dayjs.Dayjs,
  timezoneName: string = getTimezone()
) => {
  const place = getTimezonePlace(timezoneName);
  const abbreviation = getTimezoneAbbr(d, timezoneName);
  return abbreviation === place ? abbreviation : `${abbreviation} ${place}`;
};

export const isValidTimezone = (timezoneName: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezoneName }).format();
    return true;
  } catch {
    return false;
  }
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
    if (localStorage.getItem('timezone')) {
      dayjs.tz.setDefault(getTimezone());
    }
  }, []);
  return null;
};

export default SetTimezone;
