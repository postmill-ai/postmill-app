'use client';

import { FC } from 'react';
import { useRouter } from 'next/navigation';
import {
  useRecommendations,
  RecommendationItem,
} from '@postmill-ai/frontend/components/analytics/hooks/useRecommendations';
import { ErrorState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { ChartIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  formatBestTimeSample,
  formatBestTimeSlot,
  formatBestTimeZone,
  hasBestTimeSlot,
  hasEnoughBestTimeSample,
} from '@postmill-ai/frontend/components/analytics/utils';

const priorityClass = (priority: number) => {
  const base = 'text-[10px] font-semibold px-[6px] py-[2px] rounded-full border';
  if (priority === 1) return `${base} text-(--negative,#f97066) border-(--negative,#f97066)`;
  if (priority === 2) return `${base} text-amber-700 dark:text-amber-400 border-amber-500`;
  return `${base} text-(--chart-3,#1d9bf0) border-(--chart-3,#1d9bf0)`;
};

export const RecommendationsStrip: FC = () => {
  const router = useRouter();
  const t = useT();
  const { data, error, isLoading, mutate } = useRecommendations();

  if (isLoading) return <TabSkeleton variant="list" />;
  if (error && !data) {
    return (
      <ErrorState
        title={t('recommendations_fetch_failed', 'Failed to fetch recommendations')}
        onRetry={() => mutate()}
      />
    );
  }

  const items: RecommendationItem[] = data?.recommendations?.slice(0, 4) ?? [];

  if (!items.length) {
    return (
      <OnboardingEmptyState
        panel
        icon={<ChartIcon />}
        title={t('home_recommendations_empty_title', 'No recommendations yet')}
        description={t(
          'home_recommendations_empty_description',
          'Connect channels and publish posts to get tailored next steps here.'
        )}
        topic="recommendations"
      />
    );
  }

  return (
    <div className="flex flex-col gap-[10px]">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-[12px]">
        {items.map((item, index) => {
          const bestTime = item.bestTime;
          const namedSlot = bestTime
            ? hasBestTimeSlot(bestTime) &&
              hasEnoughBestTimeSample(bestTime.sampleSize)
            : false;
          return (
            <div
              key={`${item.type}-${item.title}-${index}`}
              className="bg-newTableHeader border border-newTableBorder rounded-[10px] p-[14px] flex flex-col gap-[8px]"
            >
              <div className="flex items-center gap-[8px]">
                <span className={priorityClass(item.priority)}>
                  {item.priority === 1
                    ? t('priority_high', 'High')
                    : item.priority === 2
                      ? t('priority_medium', 'Medium')
                      : t('priority_low', 'Low')}
                </span>
                <span className="inline-block text-[11px] text-newTableText first-letter:uppercase">
                  {t(`recommendation_type_${item.type}`, item.type.replace(/_/g, ' '))}
                </span>
              </div>
              <h3 className="text-[13px] font-semibold text-textColor line-clamp-2">
                {bestTime ? t('best_time_to_post', 'Best time to post') : item.title}
              </h3>
              {bestTime && (
                <p className="text-[12px] font-medium text-textColor">
                  {namedSlot
                    ? formatBestTimeSlot(t, bestTime)
                    : t('best_time_not_enough', 'Not enough data yet')}
                </p>
              )}
              <p className="text-[11px] text-newTableText leading-relaxed line-clamp-2">
                {bestTime
                  ? `${formatBestTimeZone(t, bestTime.tz)} · ${formatBestTimeSample(t, bestTime.sampleSize)}`
                  : item.description}
              </p>
              <button
                type="button"
                onClick={() => router.push(item.link)}
                className="self-start mt-auto inline-flex items-center justify-center min-h-[40px] px-[12px] py-[8px] bg-btnPrimary text-white text-[12px] font-medium rounded-[6px] hover:bg-btnPrimary/90 transition-colors"
              >
                {bestTime ? t('schedule_a_post', 'Schedule a post') : item.action}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
