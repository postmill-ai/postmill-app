'use client';

import { FC } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  getTimezoneAbbr,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';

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
  const exact = lastSyncedAt ? newDayjs(lastSyncedAt) : null;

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
          {lastSyncedAt
            ? t('analytics_updated_relative', 'Updated {{time}}', {
                time: dayjs(lastSyncedAt).fromNow(),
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
