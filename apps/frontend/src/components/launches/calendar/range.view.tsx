'use client';

import React, { Fragment, useEffect, useMemo, useState } from 'react';
import { useCalendar } from './context';
import { CalendarColumn } from './grid';
import dayjs from 'dayjs';
import clsx from 'clsx';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { hours } from './helpers';
import { TimeAxisLabel } from './time-axis';
import { hourDate } from './hour-date';
import i18next from 'i18next';

// Renders an arbitrary custom date range (start..end inclusive) as a week-style
// hourly grid — one column per day in the range. Unlike WeekView (fixed 7 days),
// the number of day columns follows the selected range exactly.
export const RangeView = () => {
  const { startDate, endDate, timezone } = useCalendar();

  // Recompute day names when the UI language changes (i18next is non-reactive).
  const [resolvedLanguage, setResolvedLanguage] = useState(
    i18next.resolvedLanguage
  );
  useEffect(() => {
    const handler = (lng: string) => setResolvedLanguage(lng);
    i18next.on('languageChanged', handler);
    return () => i18next.off('languageChanged', handler);
  }, []);

  const localizedDays = useMemo(() => {
    const currentLanguage = resolvedLanguage || 'en';
    dayjs.locale(currentLanguage);

    // Calendar dates are pure dates, so step them in UTC (no DST there). Adding
    // days to a zoned dayjs keeps the original UTC offset, and dayjs resolves
    // its date/offset fields in the runtime zone, so both the span and the
    // labels go wrong across a DST change whenever the calendar zone differs
    // from the runtime zone. The UTC date also keys each column.
    const utcStart = dayjs.utc(startDate);
    const utcEnd = dayjs.utc(endDate);
    const count = Math.max(1, Math.min(92, utcEnd.diff(utcStart, 'day') + 1));

    const days = [];
    for (let i = 0; i < count; i++) {
      const label = utcStart.add(i, 'day');
      const key = label.format('YYYY-MM-DD');
      days.push({
        name: label.format('dddd'),
        day: label.format('L'),
        key,
        // Rebuild each column from its calendar date, so the hour rows start at
        // midnight with that day's real offset. Adding days to one zoned value
        // keeps the starting offset, which lands an hour off midnight after a
        // DST change.
        date: newDayjs(key, timezone),
      });
    }
    return days;
  }, [resolvedLanguage, startDate, endDate, timezone]);

  return (
    <div className="flex flex-col text-textColor flex-1">
      <div className="flex-1 relative">
        <div
          className="grid gap-[4px] rounded-[10px] absolute h-full start-0 top-0 w-full overflow-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor"
          style={{
            gridTemplateColumns: `136px repeat(${localizedDays.length}, minmax(120px, 1fr))`,
          }}
        >
          <div className="z-10 bg-newTableHeader flex justify-center items-center flex-col h-[62px] rounded-[8px] sticky top-0"></div>
          {localizedDays.map((day) => (
            <div
              key={day.day}
              className="p-2 text-center bg-newTableHeader flex justify-center items-center flex-col h-[62px] rounded-[8px] sticky top-0 z-20"
            >
              <div className="text-[14px] font-[500] text-newTableText">
                {day.name}
              </div>
              <div
                className={clsx(
                  'text-[14px] font-[600] flex items-center justify-center gap-[6px]',
                  day.day === newDayjs(undefined, timezone).format('L') && 'text-newTableTextFocused'
                )}
              >
                {day.day === newDayjs(undefined, timezone).format('L') && (
                  <div className="w-[6px] h-[6px] bg-newTableTextFocused rounded-full" />
                )}
                {day.day}
              </div>
            </div>
          ))}
          {hours.map((hour) => {
            const rowStarts = localizedDays.map((day) =>
              hourDate(day.date, hour, timezone)
            );
            return (
              <Fragment key={hour}>
                <div className="p-2 pe-4 text-center items-center justify-center flex text-[14px] text-newTableText">
                  <TimeAxisLabel
                    dates={localizedDays.map((day) => day.date)}
                    minutes={hour * 60}
                    instants={rowStarts}
                  />
                </div>
                {localizedDays.map((day, indexDay) => (
                  <div
                    key={`${day.key}-${hour}`}
                    className="relative"
                  >
                    <CalendarColumn
                      getDate={rowStarts[indexDay]}
                      getEndDate={hourDate(day.date, hour + 1, timezone)}
                    />
                  </div>
                ))}
              </Fragment>
            );
          })}
        </div>
      </div>
    </div>
  );
};
