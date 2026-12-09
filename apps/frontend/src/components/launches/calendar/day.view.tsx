'use client';

import React, { Fragment, useMemo } from 'react';
import { useCalendar, CalendarContext } from './context';
import { CalendarColumn } from './grid';
import dayjs from 'dayjs';
import { groupBy, sortBy } from 'lodash';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import i18next from 'i18next';
import { NowLine, useCurrentMinute } from './now-line';

export const DayView = () => {
  const calendar = useCalendar();
  const { integrations, posts, startDate } = calendar;
  const now = useCurrentMinute();
  // Day-view slots are minutes from UTC midnight (see `time` below), so the
  // now line must use the same reference to land in the right row.
  const nowUtc = now.utc();
  // `startDate` is the user's local calendar date; compare it with `now` in the
  // stored time zone so the line survives hours where the local and UTC dates
  // differ (for example 21:30 in New York is already the next day in UTC).
  const isToday = newDayjs(startDate).isSame(now, 'day');
  const currentHourStart = nowUtc
    .startOf('hour')
    .diff(nowUtc.startOf('day'), 'minute');

  const currentLanguage = i18next.resolvedLanguage || 'en';
  dayjs.locale(currentLanguage);

  const currentDay = dayjs.utc(startDate);

  const options = useMemo(() => {
    const createdPosts = posts.map((post) => ({
      integration: [
        integrations.find((i) => i.id === post.integration?.id),
      ].filter(Boolean),
      image: post?.integration?.picture || '',
      identifier: post?.integration?.providerIdentifier || '',
      id: post?.integration?.id || '',
      name: post?.integration?.name || '',
      time: dayjs
        .utc(post.publishDate)
        .diff(dayjs.utc(post.publishDate).startOf('day'), 'minute'),
    }));
    const slots: any[] = [
      ...createdPosts,
      ...integrations.flatMap((p) =>
        p.time.flatMap((t) => ({
          integration: p,
          identifier: p?.identifier,
          name: p?.name,
          id: p?.id,
          image: p?.picture,
          time: t?.time,
        }))
      ),
    ];
    if (isToday && !slots.some((slot) => slot.time === currentHourStart)) {
      slots.push({ integration: integrations, time: currentHourStart });
    }
    return sortBy(
      Object.values(groupBy(slots, (p: any) => p.time)),
      (p) => p[0].time
    );
  }, [integrations, posts, isToday, currentHourStart]);

  return (
    <div className="flex flex-col gap-[10px] flex-1 relative">
      <div className="absolute start-0 top-0 w-full h-full flex flex-col overflow-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor">
        {options.map((option) => (
          <Fragment key={option[0].time}>
            <div className="text-center text-[14px] min-h-[21px]">
              {newDayjs()
                .utc()
                .startOf('day')
                .add(option[0].time, 'minute')
                .local()
                .format(isUSCitizen() ? 'hh:mm A' : 'LT')}
            </div>
            <div
              key={option[0].time}
              className="relative min-h-[60px] rounded-[10px] flex justify-center items-center gap-[10px] mb-[20px]"
            >
              {isToday && option[0].time === currentHourStart && (
                <NowLine now={now} />
              )}
              <CalendarContext.Provider
                value={{
                  ...calendar,
                  integrations: option.flatMap((p) => p.integration),
                }}
              >
                <CalendarColumn
                  getDate={currentDay
                    .startOf('day')
                    .add(option[0].time, 'minute')
                    .local()}
                />
              </CalendarContext.Provider>
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
};
