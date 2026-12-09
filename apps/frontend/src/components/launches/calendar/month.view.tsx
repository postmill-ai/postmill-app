'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useCalendar } from './context';
import { CalendarColumn } from './grid';
import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import i18next from 'i18next';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const MonthView = () => {
  const { startDate, timezone } = useCalendar();
  const t = useT();

  // Re-render (and recompute localized day names) when the UI language changes —
  // the memo below reads `i18next.resolvedLanguage`, which is otherwise non-reactive.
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

    const days = [];
    for (let i = 1; i <= 7; i++) {
      days.push(newDayjs(undefined, timezone).day(i).format('dddd'));
    }
    return days;
  }, [resolvedLanguage, timezone]);

  const calendarDays = useMemo(() => {
    const monthStart = newDayjs(startDate, timezone);
    const currentMonth = monthStart.month();
    const currentYear = monthStart.year();

    // Step through calendar dates in UTC (no DST there), then turn each date
    // into midnight in the selected calendar timezone. Adding days to a zoned
    // dayjs keeps the old UTC offset, so across a DST change a day repeats or
    // goes missing.
    const startOfMonth = dayjs.utc(
      `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}-01`
    );
    const calendarStartDate = startOfMonth.subtract(
      startOfMonth.isoWeekday() - 1,
      'day'
    );

    const calendarDays = [];
    for (let i = 0; i < 42; i++) {
      const date = calendarStartDate.add(i, 'day');
      let label = 'current-month';
      if (date.month() < currentMonth) label = 'previous-month';
      if (date.month() > currentMonth) label = 'next-month';
      calendarDays.push({
        day: newDayjs(date.format('YYYY-MM-DD'), timezone),
        label,
      });
    }
    return calendarDays;
  }, [startDate, timezone]);

  return (
    <div className="flex flex-col text-textColor flex-1">
      <div className="flex-1 flex relative">
        <div className="grid grid-cols-7 grid-rows-[62px_auto] gap-[4px] rounded-[10px] absolute start-0 top-0 overflow-auto w-full h-full scrollbar scrollbar-thumb-tableBorder scrollbar-track-secondary">
          {localizedDays.map((day) => (
            <div
              key={day}
              className="z-20 p-2 bg-newTableHeader flex justify-center items-center flex-col h-[62px] rounded-[8px] sticky top-0"
            >
              <div>{day}</div>
            </div>
          ))}
          {calendarDays.map((date, index) => (
            <div
              key={index}
              className="text-center items-center justify-center flex"
            >
              <CalendarColumn
                getDate={date.day.endOf('day')}
                randomHour={true}
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
