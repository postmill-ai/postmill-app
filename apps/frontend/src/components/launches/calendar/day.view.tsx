'use client';

import React, { Fragment, useMemo } from 'react';
import { useCalendar, CalendarContext } from './context';
import { CalendarColumn } from './grid';
import dayjs from 'dayjs';
import { groupBy, sortBy } from 'lodash';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import i18next from 'i18next';
import { TimeAxisLabel } from './time-axis';
import { NowLine, useCurrentMinute } from './now-line';

// The axis label is a wall time in the calendar zone, while a slot's `time` is
// the elapsed distance from the day's first instant (the day view groups and
// places rows by instant). On a DST day those differ, so convert the slot's
// actual date back to wall minutes before handing it to TimeAxisLabel.
const wallMinutesFrom = (date: dayjs.Dayjs, day: dayjs.Dayjs) => {
  const dayOffset = dayjs
    .utc(date.format('YYYY-MM-DD'))
    .diff(dayjs.utc(day.format('YYYY-MM-DD')), 'day');
  return dayOffset * 24 * 60 + date.hour() * 60 + date.minute();
};

export const DayView = () => {
  const calendar = useCalendar();
  const { integrations, posts, startDate, timezone } = calendar;
  const now = useCurrentMinute(timezone);

  const currentLanguage = i18next.resolvedLanguage || 'en';
  dayjs.locale(currentLanguage);

  const currentDay = useMemo(
    () => newDayjs(startDate, timezone).startOf('day'),
    [startDate, timezone]
  );

  // Slots are minutes from the calendar day's start, so both the "today" check
  // and the now line use that same reference to land in the right row.
  const isToday = newDayjs(startDate, timezone).isSame(now, 'day');
  const currentHourStart = now.startOf('hour').diff(currentDay, 'minute');

  const options = useMemo(() => {
    const createdPosts = posts.map((post) => {
      const date = newDayjs(post.publishDate, timezone);
      return {
        integration: [
          integrations.find((i) => i.id === post.integration?.id),
        ].filter(Boolean),
        image: post?.integration?.picture || '',
        identifier: post?.integration?.providerIdentifier || '',
        id: post?.integration?.id || '',
        name: post?.integration?.name || '',
        date,
        time: date.diff(currentDay, 'minute'),
      };
    });
    const slots: any[] = [
      ...createdPosts,
      ...integrations.flatMap((integration) =>
        integration.time.flatMap((slot) => {
          // A posting slot is a daily time stored as minutes after UTC midnight.
          // Read its wall time in the calendar zone and put it on the day being
          // shown: as an instant it could land on the previous day (west of UTC),
          // which labelled the row "-6:00 AM" and sorted it above earlier rows.
          const wallTime = newDayjs(
            dayjs.utc(startDate).startOf('day').add(slot.time, 'minute'),
            timezone
          ).format('HH:mm');
          const date = newDayjs(
            `${currentDay.format('YYYY-MM-DD')} ${wallTime}`,
            timezone
          );
          return {
            integration,
            identifier: integration?.identifier,
            name: integration?.name,
            id: integration?.id,
            image: integration?.picture,
            date,
            time: date.diff(currentDay, 'minute'),
          };
        })
      ),
    ];
    if (isToday && !slots.some((slot) => slot.time === currentHourStart)) {
      // The now row has no post to borrow a date from, so build its instant from
      // the calendar day's start plus the elapsed minutes. Wrapping it through
      // newDayjs keeps the row's wall time in the calendar zone; a plain dayjs
      // value would read the runtime zone's hour (and label the row wrongly when
      // the viewer's zone differs from the calendar's).
      slots.push({
        integration: integrations,
        date: newDayjs(
          currentDay.valueOf() + currentHourStart * 60_000,
          timezone
        ),
        time: currentHourStart,
      });
    }
    return sortBy(
      Object.values(groupBy(slots, (entry: any) => entry.time)),
      (entry) => entry[0].time
    );
  }, [
    integrations,
    posts,
    isToday,
    currentHourStart,
    currentDay,
    startDate,
    timezone,
  ]);
  return (
    <div className="flex flex-col gap-[10px] flex-1 relative">
      <div className="absolute start-0 top-0 w-full h-full flex flex-col overflow-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor">
        {options.map((option) => {
          // Day rows are grouped by elapsed minutes, so the same wall minute can
          // occur twice on a fall-back day. Keep the row's actual instant for
          // the secondary "your time" label instead of re-deriving it from the
          // wall clock (which always resolves to one occurrence).
          const rowDate =
            option[0].date ??
            newDayjs(currentDay.valueOf() + option[0].time * 60_000, timezone);
          return (
            <Fragment key={option[0].time}>
              {/* shrink-0: in this scrolling column a row must keep its
                  content's height; shrinking let post cards cover the label. */}
              <div className="text-center text-[14px] min-h-[21px] shrink-0">
                <TimeAxisLabel
                  dates={[currentDay]}
                  minutes={wallMinutesFrom(rowDate, currentDay)}
                  instants={[rowDate]}
                />
              </div>
              <div
                key={option[0].time}
                className="relative min-h-[60px] shrink-0 rounded-[10px] flex justify-center items-center gap-[10px] mb-[20px]"
              >
                {isToday && option[0].time === currentHourStart && (
                  <NowLine now={now} />
                )}
                <CalendarContext.Provider
                  value={{
                    ...calendar,
                    integrations: option.flatMap((entry) => entry.integration),
                  }}
                >
                  <CalendarColumn getDate={rowDate} />
                </CalendarContext.Provider>
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
};
