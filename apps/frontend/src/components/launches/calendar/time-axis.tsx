'use client';

import React from 'react';
import dayjs from 'dayjs';
import { useCalendar } from './context';
import { convertTimeFormatBasedOnLocality } from './helpers';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { wallTimeDate } from './hour-date';

// Match the whole-hour labels ("6:00 PM"), so a 3:40 row doesn't read "03:40 AM".
const formatTime = (date: dayjs.Dayjs) =>
  date.format(isUSCitizen() ? 'h:mm A' : 'HH:mm');

export const TimeAxisLabel = ({
  dates,
  minutes,
  instants,
}: {
  dates: dayjs.Dayjs[];
  minutes: number;
  // The exact instant each date column's row represents. A wall time is
  // ambiguous in the repeated fall-back hour (and missing in a spring-forward
  // one), so callers pass the row's own instant instead of letting the label
  // re-resolve `minutes` from the clock. Optional for callers that only have a
  // date, in which case the wall time is resolved here.
  instants?: dayjs.ConfigType[];
}) => {
  const t = useT();
  const { timezone, userTimezone } = useCalendar();
  // The axis label is a wall time in the calendar zone. Adding minutes to
  // midnight is instant arithmetic, so on a DST transition day every later
  // label would be an hour off (and the repeated hour would show the wrong
  // offset). Rebuild the wall time in the calendar zone instead.
  const primaryDate = wallTimeDate(dates[0], minutes, timezone);
  const primary =
    minutes % 60 === 0
      ? convertTimeFormatBasedOnLocality(minutes / 60)
      : formatTime(primaryDate);

  if (timezone === userTimezone) {
    return <span>{primary}</span>;
  }

  const secondary = dates.map((date, index) => {
    const rowInstant =
      instants?.[index] ?? wallTimeDate(date, minutes, timezone);
    // Convert the exact row instant through newDayjs rather than dayjs's tz()
    // plugin, which reads/re-applies the runtime offset in the repeated hour.
    const userTime = newDayjs(dayjs(rowInstant).valueOf(), userTimezone);
    return {
      label: formatTime(userTime),
      day: userTime.format('ddd'),
      detail: `${userTime.format('ddd, MMM D')} · ${formatTime(userTime)}`,
    };
  });
  const distinct = secondary.filter(
    (entry, index) =>
      secondary.findIndex((candidate) => candidate.label === entry.label) === index
  );

  return (
    <span className="flex flex-col items-center leading-tight">
      <span>{primary}</span>
      <span className="text-[10px] font-[400] text-newTableText">
        {distinct.length === 1
          ? t('your_time', '{{time}} your time', { time: distinct[0].label })
          : secondary.map((entry) => (
              <span
                key={`${entry.day}-${entry.label}`}
                className="block"
                data-tooltip-id="tooltip"
                data-tooltip-content={entry.detail}
              >
                {t('your_time_on_day', '{{day}}: {{time}}', {
                  day: entry.day,
                  time: entry.label,
                })}
              </span>
            ))}
      </span>
    </span>
  );
};
