'use client';

import { FC, useEffect, useState } from 'react';
import type dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export const getNowLinePercentage = (now: dayjs.Dayjs) =>
  (now.minute() / 60) * 100;

export const useCurrentMinute = () => {
  const [now, setNow] = useState(() => newDayjs());

  useEffect(() => {
    const interval = setInterval(() => setNow(newDayjs()), 60_000);
    return () => clearInterval(interval);
  }, []);

  return now;
};

export const NowLine: FC<{ now: dayjs.Dayjs }> = ({ now }) => (
  <div
    aria-hidden="true"
    data-testid="now-line"
    className="absolute start-0 end-0 z-30 h-[2px] bg-dangerText pointer-events-none"
    style={{ top: `${getNowLinePercentage(now)}%` }}
  />
);
