'use client';

import React from 'react';
import dayjs from 'dayjs';
import { useCalendar } from './context';
import { convertTimeFormatBasedOnLocality } from './helpers';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

const formatTime = (date: dayjs.Dayjs) =>
  date.format(isUSCitizen() ? 'hh:mm A' : 'HH:mm');

export const TimeAxisLabel = ({
  dates,
  minutes,
}: {
  dates: dayjs.Dayjs[];
  minutes: number;
}) => {
  const t = useT();
  const { timezone, userTimezone } = useCalendar();
  const primaryDate = dates[0].startOf('day').add(minutes, 'minute');
  const primary =
    minutes % 60 === 0
      ? convertTimeFormatBasedOnLocality(minutes / 60)
      : formatTime(primaryDate);

  if (timezone === userTimezone) {
    return <span>{primary}</span>;
  }

  const secondary = dates.map((date) => {
    const clientTime = date.startOf('day').add(minutes, 'minute');
    const userTime = clientTime.tz(userTimezone);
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
