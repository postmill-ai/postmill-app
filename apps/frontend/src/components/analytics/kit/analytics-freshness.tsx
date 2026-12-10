'use client';

import { FC } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import i18next from 'i18next';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  getTimezoneAbbr,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

dayjs.extend(relativeTime);

interface AnalyticsFreshnessProps {
  lastSyncedAt?: string | null;
  showTime?: boolean;
  showNote?: boolean;
  className?: string;
}

export const AnalyticsFreshness: FC<AnalyticsFreshnessProps> = ({
  lastSyncedAt,
  showTime = true,
  showNote = false,
  className,
}) => {
  const t = useT();
  // Format with the selected UI language on the instance itself. Dayjs's global
  // locale is shared with other pages (the calendar sets it), so reading it here
  // would make Analytics render in whatever language was visited last.
  const exact = lastSyncedAt
    ? dayjsForLanguage(newDayjs(lastSyncedAt), i18next.resolvedLanguage)
    : null;

  return (
    <div
      className={`flex flex-wrap items-center gap-x-[8px] gap-y-[2px] text-[12px] text-newTableText ${
        className ?? ''
      }`}
    >
      {showTime && (
        <span
          className="whitespace-nowrap"
          {...(exact
            ? {
                'data-tooltip-id': 'tooltip',
                'data-tooltip-content': `${exact.format('MMM D, YYYY h:mm A')} ${getTimezoneAbbr(exact)}`,
              }
            : {})}
        >
          {lastSyncedAt && exact
            ? t('analytics_updated_relative', 'Updated {{time}}', {
                time: exact.fromNow(),
              })
            : t('analytics_not_collected_yet', 'Not collected yet')}
        </span>
      )}
      {showNote && (
        <span>
          {t(
            'analytics_collection_note',
            'Numbers are collected once a day. Some platforms report results up to 48 hours late.'
          )}
        </span>
      )}
    </div>
  );
};
