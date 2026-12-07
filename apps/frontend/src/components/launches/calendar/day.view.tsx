'use client';

import React, { Fragment, useMemo } from 'react';
import { useCalendar, CalendarContext } from './context';
import { CalendarColumn } from './grid';
import dayjs from 'dayjs';
import { groupBy, sortBy } from 'lodash';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import i18next from 'i18next';
import { TimeAxisLabel } from './time-axis';

export const DayView = () => {
  const calendar = useCalendar();
  const { integrations, posts, startDate, timezone } = calendar;

  const currentLanguage = i18next.resolvedLanguage || 'en';
  dayjs.locale(currentLanguage);

  const currentDay = useMemo(
    () => newDayjs(startDate, timezone).startOf('day'),
    [startDate, timezone]
  );

  const options = useMemo(() => {
    const createdPosts = posts.map((post) => {
      const date = newDayjs(post.publishDate, timezone);
      return {
        integration: [
          integrations.find((i) => i.id === post.integration.id),
        ].filter(Boolean),
        image: post?.integration?.picture || '',
        identifier: post?.integration?.providerIdentifier || '',
        id: post?.integration?.id || '',
        name: post?.integration?.name || '',
        date,
        time: date.diff(currentDay, 'minute'),
      };
    });
    return sortBy(
      Object.values(
        groupBy(
          [
            ...createdPosts,
            ...integrations.flatMap((integration) =>
              integration.time.flatMap((slot) => {
                const date = newDayjs(
                  dayjs.utc(startDate).startOf('day').add(slot.time, 'minute'),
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
          ],
          (entry: any) => entry.time
        )
      ),
      (entry) => entry[0].time
    );
  }, [integrations, posts, currentDay, startDate, timezone]);

  return (
    <div className="flex flex-col gap-[10px] flex-1 relative">
      <div className="absolute start-0 top-0 w-full h-full flex flex-col overflow-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor">
        {options.map((option) => (
          <Fragment key={option[0].time}>
            <div className="text-center text-[14px] min-h-[21px]">
              <TimeAxisLabel dates={[currentDay]} minutes={option[0].time} />
            </div>
            <div
              key={option[0].time}
              className="min-h-[60px] rounded-[10px] flex justify-center items-center gap-[10px] mb-[20px]"
            >
              <CalendarContext.Provider
                value={{
                  ...calendar,
                  integrations: option.flatMap((entry) => entry.integration),
                }}
              >
                <CalendarColumn getDate={option[0].date} />
              </CalendarContext.Provider>
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
};
