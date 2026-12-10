'use client';

import { FC, useEffect, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { useClickOutside } from '@mantine/hooks';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  useBestTime,
  BestTimeSlot,
} from '@postmill-ai/frontend/components/analytics/hooks/useBestTime';
import {
  formatBestTimeSample,
  formatBestTimeSlot,
  hasEnoughBestTimeData,
  nextBestTimeDate,
} from '@postmill-ai/frontend/components/analytics/best-time.utils';
import { getTimezoneLabel, newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';

export const BestTimePicker: FC<{
  integrationIds: string[];
  onSelect: (date: dayjs.Dayjs) => void;
  disabled?: boolean;
  timezone?: string;
}> = ({ integrationIds, onSelect, disabled, timezone }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { data, error, isLoading, mutate } = useBestTime(
    integrationIds,
    undefined,
    open && integrationIds.length > 0,
    timezone,
  );
  const ref = useClickOutside<HTMLDivElement>(() => setOpen(false));
  const slots = useMemo(
    () =>
      (data?.bestSlots || [])
        .filter((slot) => hasEnoughBestTimeData(slot))
        .slice(0, 5),
    [data?.bestSlots],
  );
  const totalPosts = useMemo(
    () =>
      (data?.heatmap || []).reduce(
        (total, entry) => total + (entry.postCount || 0),
        0,
      ),
    [data?.heatmap],
  );

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [open]);

  const select = (slot: BestTimeSlot) => {
    onSelect(nextBestTimeDate(slot, newDayjs(undefined, timezone)));
    setOpen(false);
  };

  return (
    <div className="relative" ref={ref}>
      <Button
        secondary
        disabled={disabled || integrationIds.length === 0}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((current) => !current)}
        className="h-[36px] lg:h-[44px] px-[12px] lg:px-[16px] text-[13px] lg:text-[15px] whitespace-nowrap"
      >
        {t('best_time_picker', 'Best time')}
      </Button>
      {open && (
        <div
          role="dialog"
          aria-label={t('best_time_to_post', 'Best Time to Post')}
          className="absolute bottom-full end-0 mb-[8px] w-[320px] max-w-[calc(100vw-32px)] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px] shadow-menu z-300"
        >
          <div className="text-[14px] font-[600] text-textColor mb-[8px]">
            {t('best_time_to_post', 'Best Time to Post')}
          </div>
          {isLoading && (
            <div
              className="py-[16px] text-[13px] text-newTableText"
              role="status"
            >
              {t('best_time_loading', 'Finding the best times…')}
            </div>
          )}
          {error && (
            <div className="flex flex-col gap-[8px] text-[13px] text-newTableText">
              <span>
                {t('best_time_load_error', 'Failed to load best time data')}
              </span>
              <Button secondary onClick={() => void mutate()}>
                {t('retry', 'Retry')}
              </Button>
            </div>
          )}
          {!isLoading && !error && !slots.length && (
            <div className="flex flex-col gap-[4px] py-[8px]">
              <span className="text-[13px] font-[500] text-textColor">
                {t('best_time_not_enough_data', 'Not enough data yet')}
              </span>
              <span className="text-[12px] text-newTableText">
                {formatBestTimeSample(totalPosts, t)}
              </span>
            </div>
          )}
          {!!slots.length && (
            <div className="flex flex-col gap-[6px]">
              <div className="text-[12px] text-newTableText mb-[2px]">
                {formatBestTimeSample(totalPosts, t)}
              </div>
              {slots.map((slot) => {
                const nextDate = nextBestTimeDate(
                  slot,
                  newDayjs(undefined, timezone)
                );
                return (
                  <Button
                    key={`${slot.day}-${slot.hour}`}
                    secondary
                    onClick={() => select(slot)}
                    className="w-full h-auto min-h-[64px] px-[12px] py-[8px]"
                    innerClassName="flex-col! items-start! gap-[2px]"
                  >
                    <span className="text-[13px] font-[600] text-textColor">
                      {formatBestTimeSlot(slot, t)}
                    </span>
                    <span className="text-[12px] font-[400] text-newTableText">
                      {formatDateForLanguage(nextDate, 'MMM D')} · {getTimezoneLabel(nextDate, timezone)}{' '}
                      · {formatBestTimeSample(slot.postCount || 0, t)}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
