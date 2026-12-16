'use client';

import { FC, KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useBestTime, BestTimeEntry } from '../hooks/useBestTime';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { heatmapColor } from '../kit/palette';
import { TabSkeleton, EmptyState, ErrorState } from '../kit/states';
import {
  formatBestTimeSample,
  formatBestTimeSlot,
  formatBestTimeZone,
  hasEnoughBestTimeSample,
} from '../utils';
import {
  formatBestTimeCompactHour,
  hasEnoughBestTimeData,
} from '../best-time.utils';
import { getTimezoneLabel } from '@postmill-ai/frontend/components/layout/set.timezone';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { ChartDataTable, ChartTableRow } from '../charts/chart-data-table';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { formatChannelCompactLabel } from '@postmill-ai/frontend/components/shared/channel-identity';
import { InsightsContentStatus } from './insights.types';

interface BestTimeTabProps {
  integrations?: string[];
  onContentStatus?: (status: InsightsContentStatus) => void;
}

// A cell is low-confidence when the backend says so, or (fallback) when its
// sample is thin — such cells render muted so they don't imply false precision.
function isLowConfidence(entry: BestTimeEntry): boolean {
  if (entry.confidence) return entry.confidence === 'low' || entry.confidence === 'none';
  return entry.postCount < 3;
}

export const BestTimeTab: FC<BestTimeTabProps> = ({
  integrations,
  onContentStatus,
}) => {
  const t = useT();
  const [channel, setChannel] = useState('');
  const activeChannel =
    channel && (!integrations?.length || integrations.includes(channel))
      ? channel
      : undefined;
  const [activeCell, setActiveCell] = useState({ day: 0, hour: 0 });
  const gridRef = useRef<HTMLDivElement>(null);
  const { data, error, isLoading, mutate, DAY_LABELS, HOUR_LABELS } = useBestTime(
    integrations,
    activeChannel
  );

  const { data: integrationsData } = useIntegrationList();
  const channelOptions = useMemo(() => {
    const all = (integrationsData || []) as Integrations[];
    // Restrict the select to the currently active dashboard filter, if any.
    if (integrations?.length) {
      return all.filter((i) => integrations.includes(i.id));
    }
    return all;
  }, [integrationsData, integrations]);

  const totalPosts = useMemo(
    () => (data?.heatmap || []).reduce((sum, e) => sum + (e.postCount || 0), 0),
    [data]
  );
  const supportedSlots = useMemo(
    () => (data?.bestSlots || []).filter(hasEnoughBestTimeData),
    [data?.bestSlots]
  );
  const hasContent = !!data?.heatmap?.length;

  useEffect(() => {
    if (isLoading) return;
    onContentStatus?.(error ? 'error' : hasContent ? 'content' : 'empty');
  }, [error, hasContent, isLoading, onContentStatus]);

  if (isLoading) {
    return <TabSkeleton variant="chart" />;
  }

  if (error) {
    return (
      <ErrorState
        title={t('best_time_load_error', 'Failed to load best time data')}
        onRetry={() => mutate()}
      />
    );
  }

  if (
    !data?.heatmap?.length ||
    !data.heatmap.some((entry) => entry.avgEngagement > 0)
  ) {
    return (
      <EmptyState
        title={totalPosts > 0
          ? t('best_time_no_engagement_title', 'No engagement data yet')
          : t('best_time_empty_title', 'No data available yet')}
        description={totalPosts > 0
          ? t(
              'best_time_no_engagement_desc',
              '{{sample}}. Engagement metrics are needed to identify the best posting time.',
              { sample: formatBestTimeSample(t, totalPosts) },
            )
          : t(
              'best_time_empty_desc',
              'Publish posts to see best time insights.'
            )}
      />
    );
  }

  const maxAvg = Math.max(...data.heatmap.map((e) => e.avgEngagement), 1);
  const usTime = isUSCitizen();
  // Every displayed cell — not only the Top Posting Slots that pass the
  // minimum-sample gate — is also available as text, so the heatmap does not
  // depend on colour perception or a hover tooltip.
  const heatmapRows: ChartTableRow[] = [...data.heatmap]
    .sort((a, b) => a.day - b.day || a.hour - b.hour)
    .map((entry) => ({
      label: formatBestTimeSlot(t, entry),
      values: [
        String(entry.avgEngagement),
        formatBestTimeSample(t, entry.postCount),
      ],
    }));

  const activeCellKey = data.heatmap.some(
    (entry) => entry.day === activeCell.day && entry.hour === activeCell.hour
  )
    ? activeCell
    : { day: data.heatmap[0].day, hour: data.heatmap[0].hour };

  const focusCell = (day: number, hour: number) => {
    const nextDay = (day + 7) % 7;
    const nextHour = (hour + 24) % 24;
    const target = gridRef.current?.querySelector<HTMLElement>(
      `[data-heatmap-day="${nextDay}"][data-heatmap-hour="${nextHour}"]`
    );
    if (!target) return;
    setActiveCell({ day: nextDay, hour: nextHour });
    target.focus();
  };

  const onCellKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    day: number,
    hour: number
  ) => {
    let nextDay = day;
    let nextHour = hour;
    switch (event.key) {
      case 'ArrowRight':
        nextHour = hour + 1;
        break;
      case 'ArrowLeft':
        nextHour = hour - 1;
        break;
      case 'ArrowDown':
        nextDay = day + 1;
        break;
      case 'ArrowUp':
        nextDay = day - 1;
        break;
      case 'Home':
        nextHour = 0;
        break;
      case 'End':
        nextHour = 23;
        break;
      default:
        return;
    }
    event.preventDefault();
    focusCell(nextDay, nextHour);
  };

  return (
    <div className="p-[24px] mobile:p-[16px]">
      <div className="flex items-center justify-between gap-[12px] flex-wrap mb-[8px]">
        <div className="flex items-baseline gap-[8px] flex-wrap">
          <h2 className="text-[18px] font-semibold">
            {t('best_time_to_post', 'Best Time to Post')}
          </h2>
          <span className="text-[12px] text-newTableText">
            {getTimezoneLabel()}
          </span>
        </div>
        {channelOptions.length > 1 && (
          <select
            value={activeChannel || ''}
            onChange={(e) => setChannel(e.target.value)}
            aria-label={t('best_time_channel', 'Channel')}
            className="px-[10px] py-[7px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[13px] outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
          >
            <option value="">{t('best_time_all_channels', 'All channels')}</option>
            {channelOptions.map((i) => (
              <option key={i.id} value={i.id}>
                {formatChannelCompactLabel({
                  providerName: i.providerName,
                  accountName: i.name,
                })}
              </option>
            ))}
          </select>
        )}
      </div>

      <p className="text-[12px] text-newTableText mb-[16px]">
        {formatBestTimeSample(t, totalPosts)}
      </p>

      <div className="overflow-x-auto">
        <div
          ref={gridRef}
          role="grid"
          aria-label={t('best_time_heatmap_grid', 'Best time heatmap')}
          className="grid grid-cols-[40px_repeat(24,1fr)] md:grid-cols-[60px_repeat(24,1fr)] gap-[2px] min-w-[560px] md:min-w-[800px]"
        >
          <div role="row" className="contents">
            <div
              role="columnheader"
              aria-hidden="true"
              className="text-[11px] text-newTableText font-medium"
            />
            {HOUR_LABELS.map((label, hour) => (
              <div
                key={label.key}
                role="columnheader"
                className="text-[9px] md:text-[10px] text-newTableText text-center font-medium whitespace-nowrap"
              >
                {usTime
                  ? t(label.key, label.fallback)
                  : formatBestTimeCompactHour(hour)}
              </div>
            ))}
          </div>

          {data.heatmap.map((entry) => {
            if (entry.hour === 0) {
              const dayEntries = data.heatmap.filter((e) => e.day === entry.day);
              return (
                <div
                  key={`row-${entry.day}`}
                  role="row"
                  className="contents"
                >
                  <div
                    role="rowheader"
                    className="text-[10px] md:text-[11px] text-newTableText font-medium flex items-center"
                  >
                    {t(
                      DAY_LABELS[entry.day].key,
                      DAY_LABELS[entry.day].fallback,
                    )}
                  </div>
                  {dayEntries.map((de) => {
                    const ratio = maxAvg === 0 ? 0 : de.avgEngagement / maxAvg;
                    const lowConfidence = isLowConfidence(de);
                    const cellLabel = t(
                      'heatmap_cell_tooltip',
                      '{{slot}} · {{avg}} avg engagement · {{sample}}',
                      {
                        slot: formatBestTimeSlot(t, de),
                        avg: de.avgEngagement,
                        sample: formatBestTimeSample(t, de.postCount),
                      }
                    );
                    const isActive =
                      de.day === activeCellKey.day &&
                      de.hour === activeCellKey.hour;
                    return (
                      <div
                        key={`${de.day}-${de.hour}`}
                        role="gridcell"
                        tabIndex={isActive ? 0 : -1}
                        aria-label={cellLabel}
                        data-heatmap-day={de.day}
                        data-heatmap-hour={de.hour}
                        onKeyDown={(event) => onCellKeyDown(event, de.day, de.hour)}
                        className={`h-[20px] md:h-[28px] rounded-[2px] bg-newTableHeader focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 ${
                          lowConfidence ? 'opacity-40' : ''
                        }`}
                        style={ratio > 0 ? { backgroundColor: heatmapColor(ratio) } : undefined}
                        data-tooltip-id="tooltip"
                        data-tooltip-content={cellLabel}
                      />
                    );
                  })}
                </div>
              );
            }
            return null;
          })}
        </div>
      </div>

      <ChartDataTable
        caption={t(
          'best_time_heatmap_caption',
          'Best time heatmap: average engagement by day and hour'
        )}
        labelHeader={t('best_time_heatmap_slot', 'Day and hour')}
        columns={[
          t('best_time_heatmap_avg', 'Average engagement'),
          t('best_time_heatmap_sample', 'Sample'),
        ]}
        rows={heatmapRows}
        toggleLabels={{
          show: t('chart_data_table_show', 'View data table'),
          hide: t('chart_data_table_hide', 'Hide data table'),
        }}
      />

      {supportedSlots.length > 0 && (
        <div className="mt-[24px]">
          <h3 className="text-[14px] font-medium mb-[8px]">
            {t('top_slots', 'Top Posting Slots')}
          </h3>
          <div className="flex flex-wrap gap-[8px]">
            {supportedSlots.map((slot) => {
              const sampleSize = slot.postCount ?? 0;
              const enoughData = hasEnoughBestTimeSample(sampleSize);
              const low = slot.confidence
                ? slot.confidence === 'low' || slot.confidence === 'none'
                : sampleSize < 3;
              return (
                <div
                  key={`${slot.day}-${slot.hour}`}
                  className={`bg-newBgColorInner border border-newTableBorder rounded-[8px] px-[12px] py-[8px] text-[13px] ${
                    // a11y: was `opacity-60`, which dimmed the text below AA; mute
                    // low-confidence slots via the table-text token instead (>=6:1).
                    low ? 'text-newTableText' : ''
                  }`}
                >
                  <span className="font-medium">
                    {enoughData
                      ? formatBestTimeSlot(t, slot)
                      : t('best_time_not_enough', 'Not enough data yet')}
                  </span>
                  {data.tz && (
                    <span className="text-newTableText ms-[4px]">
                      · {formatBestTimeZone(t, data.tz)}
                    </span>
                  )}
                  <span className="text-newTableText ms-[4px]">
                    {t('slot_avg_engagement', '({{avg}} avg)', {
                      avg: slot.avgEngagement,
                    })}
                  </span>
                  {slot.postCount != null && (
                    <span className="text-newTableText ms-[4px]">
                      · {formatBestTimeSample(t, slot.postCount)}
                    </span>
                  )}
                  {low && enoughData && (
                    <span className="text-amber-600 ms-[4px]">
                      {t('best_time_low_confidence', '· low confidence')}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {supportedSlots.length === 0 && (
        <p className="mt-[16px] text-[13px] text-newTableText">
          {t('best_time_not_enough_data', 'Not enough data yet')}
        </p>
      )}
    </div>
  );
};
