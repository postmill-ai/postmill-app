'use client';

import { FC } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  getTimezoneAbbr,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

dayjs.extend(relativeTime);
dayjs.extend(localizedFormat);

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
  const language = i18next.resolvedLanguage;
  const exact = lastSyncedAt
    ? dayjsForLanguage(newDayjs(lastSyncedAt), language)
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
                'data-tooltip-content': `${exact.format('lll')} ${getTimezoneAbbr(exact)}`,
              }
            : {})}
        >
          {lastSyncedAt
            ? t('analytics_updated_relative', 'Updated {{time}}', {
                // Relative time is a zone-free elapsed-time comparison. The
                // zoned `exact` instance would subtract the user's UTC offset
                // from the diff and round 36 hours down to one day.
                time: dayjsForLanguage(lastSyncedAt, language).fromNow(),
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
