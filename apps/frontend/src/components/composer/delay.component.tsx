'use client';

import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';
import { DelayIcon } from '@postmill-ai/frontend/components/ui/icons';
import clsx from 'clsx';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useClickOutside } from '@mantine/hooks';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { Select } from '@postmill-ai/react/form/select';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';

const MAX_DELAY_MINUTES = 1440;
const delayOptions = [0, 5, 15, 30, 60, 120];

type CustomUnit = 'minutes' | 'hours';

export const DelayComponent: FC<{
  currentIndex: number;
  currentDelay: number;
}> = ({ currentIndex, currentDelay }) => {
  const t = useT();
  const [isOpen, setIsOpen] = useState(false);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const [customUnit, setCustomUnit] = useState<CustomUnit>('minutes');

  const isCustomDelay =
    currentDelay > 0 && !delayOptions.includes(currentDelay);

  const { current, date, global, internal, setInternalDelay, setGlobalDelay } =
    useLaunchStore(
      useShallow((state) => ({
        current: state.current,
        date: state.date,
        global: state.global,
        internal: state.internal.find(
          (p) => p.integration.id === state.current,
        ),
        setGlobalDelay: state.setGlobalDelay,
        setInternalDelay: state.setInternalDelay,
      })),
    );

  const items = internal?.integrationValue || global;
  const cumulativeDelay = useMemo(
    () =>
      items
        .slice(1, currentIndex + 1)
        .reduce((total, item) => total + Math.max(0, item.delay || 0), 0),
    [items, currentIndex],
  );

  const formatDelayLabel = useCallback(
    (minutes: number) => {
      const hours = Math.floor(minutes / 60);
      const remainingMinutes = minutes % 60;
      return [
        hours > 0
          ? t('delay_hours_value', '{{count}} hr', { count: hours })
          : '',
        remainingMinutes > 0
          ? t('delay_minutes_value', '{{count}} min', {
              count: remainingMinutes,
            })
          : '',
      ]
        .filter(Boolean)
        .join(' ');
    },
    [t],
  );

  const currentDelayLabel = currentDelay
    ? formatDelayLabel(currentDelay)
    : null;
  const tooltip = currentDelayLabel
    ? t('delay_comment_by_label', 'Comment delayed by {{label}}', {
        label: currentDelayLabel,
      })
    : t('delay_comment', 'Delay comment');

  const toggleOpen = useCallback(() => {
    setIsOpen((open) => {
      if (!open) {
        const useHours = isCustomDelay && currentDelay % 60 === 0;
        setCustomValue(
          isCustomDelay
            ? String(useHours ? currentDelay / 60 : currentDelay)
            : '',
        );
        setCustomUnit(useHours ? 'hours' : 'minutes');
        setCustomEditorOpen(isCustomDelay);
      }
      return !open;
    });
  }, [isCustomDelay, currentDelay]);

  const ref = useClickOutside(() => setIsOpen(false));

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [isOpen]);

  const setDelay = useCallback(
    (index: number) => (minutes: number) => {
      if (current !== 'global') {
        return setInternalDelay(current, index, minutes);
      }

      return setGlobalDelay(index, minutes);
    },
    [current, setInternalDelay, setGlobalDelay],
  );

  const handleSelectDelay = useCallback(
    (minutes: number) => {
      setDelay(currentIndex)(minutes);
      setIsOpen(false);
      setCustomEditorOpen(false);
    },
    [currentIndex, setDelay],
  );

  const customAmount = Number(customValue);
  const customMinutes = customAmount * (customUnit === 'hours' ? 60 : 1);
  const isCustomAmountValid =
    customValue.trim() !== '' &&
    Number.isInteger(customAmount) &&
    customAmount > 0;
  const customError =
    !isCustomAmountValid && customValue.trim() !== ''
      ? t('custom_delay_invalid', 'Enter a whole number greater than 0.')
      : customMinutes > MAX_DELAY_MINUTES
        ? t('custom_delay_maximum', 'Maximum delay is 24 hours (1440 minutes).')
        : null;
  const canSetCustomDelay =
    isCustomAmountValid &&
    customMinutes > 0 &&
    customMinutes <= MAX_DELAY_MINUTES;

  const handleSetCustomDelay = useCallback(() => {
    if (canSetCustomDelay) {
      handleSelectDelay(customMinutes);
    }
  }, [canSetCustomDelay, customMinutes, handleSelectDelay]);

  const estimatedTime = date
    .add(cumulativeDelay, 'minute')
    .format(isUSCitizen() ? 'h:mm A' : 'HH:mm');

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={toggleOpen}
        aria-label={tooltip}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        data-tooltip-id="tooltip"
        data-tooltip-content={tooltip}
        className={clsx(
          'cursor-pointer flex items-center justify-center gap-[4px] border-0 bg-transparent focus-visible:ring-2 focus-visible:ring-btnPrimary/40 outline-hidden',
          currentDelay > 0
            ? 'bg-btnPrimary/15 text-btnPrimaryAccent rounded-full px-[8px] py-[4px] text-[11px] font-[600] whitespace-nowrap'
            : 'p-0 rounded-full',
        )}
      >
        <DelayIcon />
        {currentDelayLabel && (
          <span>
            {t('delay_after', '{{label}} after', {
              label: currentDelayLabel,
            })}
          </span>
        )}
      </button>
      {isOpen && (
        <div
          role="dialog"
          aria-label={t('delay_comment', 'Delay comment')}
          className="z-300 absolute end-0 top-full w-[280px] bg-newBgColorInner border border-newTableBorder p-[12px] shadow-menu translate-y-[10px] flex flex-col rounded-[8px]"
        >
          <div className="grid grid-cols-3 gap-[6px]">
            {delayOptions.map((value) => {
              const label = value
                ? formatDelayLabel(value)
                : t('right_after', 'Right after');
              const active = !customEditorOpen && currentDelay === value;
              return (
                <button
                  type="button"
                  onClick={() => handleSelectDelay(value)}
                  key={value}
                  aria-pressed={active}
                  className={clsx(
                    'h-[34px] flex items-center justify-center rounded-[6px] cursor-pointer text-[12px] border px-[4px] focus-visible:ring-2 focus-visible:ring-btnPrimary/40 outline-hidden',
                    active
                      ? 'border-btnPrimary bg-btnPrimary/15 text-btnPrimaryAccent font-[600]'
                      : 'border-newTableBorder text-newTableText hover:border-btnPrimary hover:text-btnPrimaryAccent',
                  )}
                >
                  {label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setCustomEditorOpen(true)}
              aria-pressed={customEditorOpen}
              className={clsx(
                'h-[34px] flex items-center justify-center rounded-[6px] cursor-pointer text-[12px] border px-[4px] focus-visible:ring-2 focus-visible:ring-btnPrimary/40 outline-hidden',
                customEditorOpen
                  ? 'border-btnPrimary bg-btnPrimary/15 text-btnPrimaryAccent font-[600]'
                  : 'border-newTableBorder text-newTableText hover:border-btnPrimary hover:text-btnPrimaryAccent',
              )}
            >
              {t('custom_delay_option', 'Custom…')}
            </button>
          </div>
          {customEditorOpen && (
            <div className="border-t border-newTableBorder mt-[10px] pt-[10px]">
              <div className="grid grid-cols-[minmax(0,1fr)_112px] gap-[8px] items-start">
                <Input
                  disableForm
                  removeError={!customError}
                  error={customError}
                  label={t('custom_delay_label', 'Custom delay')}
                  aria-label={t('custom_delay_label', 'Custom delay')}
                  name="custom-delay"
                  type="number"
                  min={1}
                  max={customUnit === 'hours' ? 24 : MAX_DELAY_MINUTES}
                  step={1}
                  value={customValue}
                  onChange={(event) => setCustomValue(event.target.value)}
                  aria-invalid={!!customError}
                  className="h-[36px] rounded-[6px]"
                />
                <Select
                  disableForm
                  hideErrors
                  label={t('delay_unit', 'Delay unit')}
                  aria-label={t('delay_unit', 'Delay unit')}
                  name="custom-delay-unit"
                  value={customUnit}
                  onChange={(event) =>
                    setCustomUnit(event.target.value as CustomUnit)
                  }
                  className="h-[36px] rounded-[6px] px-[8px] text-[13px]"
                >
                  <option value="minutes">{t('minutes', 'Minutes')}</option>
                  <option value="hours">{t('hours', 'Hours')}</option>
                </Select>
              </div>
              {!customError && (
                <p className="mt-[6px] text-[11px] text-newTableText">
                  {t(
                    'custom_delay_limit_hint',
                    'Up to 24 hours (1440 minutes).',
                  )}
                </p>
              )}
              <Button
                onClick={handleSetCustomDelay}
                disabled={!canSetCustomDelay}
                className="mt-[8px] h-[36px] w-full text-[13px]"
              >
                {t('set_delay', 'Set delay')}
              </Button>
            </div>
          )}
          {currentDelay > 0 && (
            <p
              role="status"
              className="mt-[10px] rounded-[6px] bg-(--positive)/10 px-[8px] py-[6px] text-[12px] leading-[18px] text-(--positive)"
            >
              {t(
                'comment_estimated_post_time',
                'Posts at about {{time}}, {{delay}} after the post',
                {
                  time: estimatedTime,
                  delay: formatDelayLabel(cumulativeDelay),
                },
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
