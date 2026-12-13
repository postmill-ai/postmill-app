'use client';

import React, { useMemo, useState } from 'react';
import rawTimezonesList from 'timezones-list';
import { useClickOutside } from '@mantine/hooks';
import { Select } from '@postmill-ai/react/form/select';
import { Button } from '@postmill-ai/react/form/button';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useCalendar } from './context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import {
  getTimezoneAbbr,
  getTimezonePlace,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import {
  DelayIcon,
  DropdownArrowIcon,
} from '@postmill-ai/frontend/components/ui/icons';

const timezonesList =
  (rawTimezonesList as any).default || (rawTimezonesList as any);

const getTimezones = (): { name: string; tzCode: string; label: string }[] => {
  if (Array.isArray(timezonesList)) return timezonesList;
  const zones = (Intl as any).supportedValuesOf?.('timeZone') || [];
  return zones.map((zone: string) => ({
    name: zone,
    tzCode: zone,
    label: zone.replace(/_/g, ' '),
  }));
};

export const CalendarTimezoneSelect = () => {
  const t = useT();
  const toaster = useToaster();
  const permissions = usePermissions();
  const {
    brands,
    activeBrandId,
    setActiveBrandId,
    userTimezone,
    timezone,
    timezoneSaving,
    setTimezone,
  } = useCalendar();
  const [open, setOpen] = useState(false);
  const ref = useClickOutside(() => setOpen(false));
  const activeBrand = brands?.find((brand) => brand.id === activeBrandId);
  const canEdit =
    !permissions.isResolved || permissions.hasPermission('brands', 'update');
  const timezones = useMemo(() => getTimezones(), []);

  if (!brands?.length) return null;

  const place = getTimezonePlace(timezone);
  const abbreviation = getTimezoneAbbr(newDayjs(undefined, timezone), timezone);
  const owner =
    timezone === userTimezone
      ? t('calendar_zone_owner_you', 'you')
      : t('calendar_zone_owner_client', 'client');

  const saveTimezone = async (value: string) => {
    const saved = await setTimezone(value || null);
    if (!saved) {
      toaster.show(
        t('failed_to_save_calendar_timezone', 'Failed to save calendar time zone'),
        'warning'
      );
      return;
    }
    setOpen(false);
  };

  return (
    <div className="relative shrink-0" ref={ref}>
      <Button
        secondary
        aria-label={t('calendar_time', 'Calendar time')}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="h-[42px] px-[10px] text-[12px]"
        innerClassName="flex items-center gap-[6px] min-w-0"
      >
        <DelayIcon size={16} className="shrink-0 text-btnPrimaryAccent" />
        <span className="max-w-[110px] truncate md:max-w-none">{`${place} (${owner}) · ${abbreviation}`}</span>
        <DropdownArrowIcon rotated={open} />
      </Button>
      {open && (
        <div className="absolute end-0 top-full z-300 mt-[8px] flex w-[300px] max-w-[calc(100vw-24px)] flex-col gap-[12px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] shadow-menu">
          <div className="text-[14px] font-[600] text-textColor">
            {t('calendar_time', 'Calendar time')}
          </div>
          <Select
            name="calendar-brand"
            label={t('brand', 'Brand')}
            disableForm
            value={activeBrandId || ''}
            disabled={timezoneSaving}
            onChange={(event) => setActiveBrandId(event.target.value)}
          >
            {brands.map((brand) => (
              <option key={brand.id} value={brand.id}>
                {brand.name}
              </option>
            ))}
          </Select>
          <Select
            name="calendar-timezone"
            label={t('time_zone', 'Time zone')}
            disableForm
            value={activeBrand?.timezone || ''}
            disabled={!canEdit || timezoneSaving}
            onChange={(event) => void saveTimezone(event.target.value)}
          >
            <option value="">
              {t('use_my_time_zone', 'Use my time zone ({{zone}})', {
                zone: getTimezonePlace(userTimezone),
              })}
            </option>
            {timezones.map((zone) => (
              <option key={zone.name} value={zone.tzCode}>
                {zone.label}
              </option>
            ))}
          </Select>
          {timezoneSaving && (
            <div className="text-[12px] text-newTableText" role="status">
              {t('saving', 'Saving...')}
            </div>
          )}
          {!canEdit && (
            <div className="text-[12px] text-newTableText">
              {t(
                'calendar_timezone_read_only',
                'You can view client time zones, but only brand editors can change them.'
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
