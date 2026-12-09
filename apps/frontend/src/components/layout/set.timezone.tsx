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

export const getTimezone = () => {
  if (typeof window === 'undefined') {
    return dayjs.tz.guess();
  }
  return storageGet('timezone') || dayjs.tz.guess();
};

export const newDayjs = (config?: ConfigType) => {
  // Zone-less ISO strings (a date, or a date and time with "T" or a space) are
  // wall times in the user's timezone, so parse them there; reading them in the
  // browser's timezone shifts the time (and the day) when the two differ.
  // Strings with "Z" or an offset are instants and keep their meaning.
  const isWallTime =
    typeof config === 'string' &&
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(
      config
    );
  const d = isWallTime
    ? dayjs.tz(config, getTimezone())
    : dayjs(config).tz(getTimezone());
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
