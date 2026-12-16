'use client';
import { FC, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import dayjs from 'dayjs';
import { DatePicker as MantineDatePicker, TimeInput } from '@mantine/dates';
import { MantineProvider } from '@mantine/core';
import { useClickOutside } from '@mantine/hooks';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  newDayjs,
  getTimezone,
  getTimezoneLabel,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { CalendarIcon } from '@postmill-ai/frontend/components/ui/icons';
import { formatDisplayDate, formatDisplayDateTime } from './date.display';

export const DatePicker: FC<{
  date: dayjs.Dayjs | null;
  onChange: (day: dayjs.Dayjs) => void;
  onClear?: () => void;
  timezone?: string;
  showTime?: boolean;
  allowPast?: boolean;
  showTimezone?: boolean;
  placeholder?: string;
  className?: string;
  secondaryClose?: boolean;
  popoverBelow?: boolean;
  showNoDate?: boolean;
}> = (props) => {
  const {
    date,
    onChange,
    onClear,
    timezone = getTimezone(),
    showTime = true,
    allowPast = false,
    showTimezone = true,
    placeholder,
    className,
    secondaryClose = false,
    popoverBelow = false,
    showNoDate,
  } = props;
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const t = useT();
  const userTimezone = getTimezone();
  // Re-read the instant in each zone instead of trusting `date.tz()`: dayjs's
  // tz() can keep the runtime zone's fields on the day that zone changes clocks.
  const zonedDate = date ? newDayjs(date.valueOf(), timezone) : null;
  const userDate = date ? newDayjs(date.valueOf(), userTimezone) : null;

  const changeShow = useCallback(() => {
    setOpen((prev) => !prev);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    popoverRef.current
      ?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled])')
      ?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const popover = popoverRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    popover?.addEventListener('keydown', onKeyDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      popover?.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);
  const ref = useClickOutside<HTMLDivElement>(() => {
    setOpen(false);
  });
  // Mantine 8+ date components work in 'YYYY-MM-DD' strings; TimeInput is a
  // native input[type=time] and hands back an 'HH:mm' string.
  const changeDate = useCallback(
    (type: 'date' | 'time') => (value: string) => {
      const current = zonedDate || newDayjs(undefined, timezone);
      onChange(
        newDayjs(
          type === 'time'
            ? current.format('YYYY-MM-DD') + ' ' + value
            : value + ' ' + (showTime ? current.format('HH:mm:ss') : '00:00:00'),
          timezone
        )
      );
      if (type === 'date' && !showTime) close();
    },
    [zonedDate, onChange, showTime, timezone, close]
  );
  return (
    <div
      className={clsx(
        'px-[12px] lg:px-[16px] border border-newTextColor/10 rounded-[8px] justify-center flex gap-[8px] items-center relative h-[36px] lg:h-[44px] text-[13px] lg:text-[15px] font-[600] ml-[7px] select-none flex-1',
        className
      )}
      ref={ref}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        onClick={changeShow}
        className={clsx(
          'cursor-pointer flex flex-1 items-center gap-[8px] text-start',
          onClear && date ? 'justify-start' : 'justify-center'
        )}
      >
        <span>
          <CalendarIcon />
        </span>
        <span className="flex items-center gap-[4px] flex-wrap">
          {showNoDate
            ? t('no_date', 'No date')
            : date
              ? showTime
                ? formatDisplayDateTime(zonedDate!)
                : formatDisplayDate(zonedDate!)
              : placeholder || t('pick_date', 'Pick date')}
          {!showNoDate && date && showTimezone && (
            <>
              <span className="text-[12px] text-newTableText font-[500] whitespace-nowrap">
                {getTimezoneLabel(zonedDate!, timezone)}
              </span>
              {timezone !== userTimezone && (
                <span className="text-[11px] text-newTableText font-[400] whitespace-nowrap">
                  {formatDisplayDateTime(userDate!)} {t('your_time_suffix', 'your time')}
                </span>
              )}
            </>
          )}
        </span>
      </button>
      {onClear && date && (
        <Button
          secondary
          className="ms-auto px-[8px] py-[2px] text-[11px]"
          onClick={(event) => {
            event.stopPropagation();
            onClear();
            setOpen(false);
          }}
        >
          {t('clear', 'Clear')}
        </Button>
      )}
      {open && (
        // Mantine 9 components throw outside a MantineProvider, and the app
        // tree has none — scope one to the popover (styles are already global
        // via the (app) layout; the custom classNames keep the design intact).
        // Without this, opening the composer/calendar date editor crashed the
        // whole page ("MantineProvider was not found in component tree").
        <MantineProvider>
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={t('pick_date', 'Pick date')}
            className={clsx(
              'animate-fadeIn absolute bg-newBgColorInner border border-newTableBorder text-textColor rounded-[16px] z-300 p-[16px] flex flex-col',
              popoverBelow
                ? 'top-full mt-[8px] inset-s-0 max-w-[calc(100vw-80px)] overflow-auto'
                : 'bottom-full mb-[16px] inset-s-[50%] translate-x-[-50%]'
            )}
          >
            <MantineDatePicker
              onChange={(day) => day && changeDate('date')(day)}
              value={zonedDate?.format('YYYY-MM-DD') || null}
              minDate={
                allowPast
                  ? undefined
                  : newDayjs(undefined, timezone)
                      .startOf('day')
                      .format('YYYY-MM-DD')
              }
              classNames={{
                day: 'hover:bg-seventh text-text!Color data-[weekend]:text-text!Color data-[outside]:text-gray! data-[selected]:text-text!Color data-[selected]:bg-seventh! data-selected:outline-hidden!',
                calendarHeaderControl: 'text-textColor hover:bg-third',
                calendarHeaderLevel: 'text-textColor hover:bg-third',
              }}
            />
            {showTime && (
              <TimeInput
                onChange={(event) => changeDate('time')(event.currentTarget.value)}
                label={t('label_pick_time', 'Pick time')}
                classNames={{
                  label: 'text-textColor py-[12px]',
                  input:
                    'bg-newBgColorInner h-[40px] border border-newTableBorder text-textColor rounded-[4px] outline-hidden',
                }}
                defaultValue={zonedDate?.format('HH:mm') || '00:00'}
              />
            )}
            <Button secondary={secondaryClose} className="mt-[12px]" onClick={close}>
              {t('close', 'Close')}
            </Button>
          </div>
        </MantineProvider>
      )}
    </div>
  );
};
