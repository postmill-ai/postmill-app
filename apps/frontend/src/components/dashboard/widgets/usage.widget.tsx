'use client';

import { FC } from 'react';
import { useUsage } from '../hooks/useUsage';
import { useAiUsage } from '../hooks/useAiUsage';
import { EmptyState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  AiSpendByProvider,
  AiSpendTotals,
  PlanUsageSection,
  hasPlanUsage,
} from './usage.sections';

// The card summary. The full picture — including spend by scope — is the Usage
// tab in /analytics, which this card's "View all" opens.
export const UsageWidget: FC = () => {
  const t = useT();
  const { data: usage, error: usageError, isLoading: usageLoading } = useUsage();
  const { data: aiUsage, error: aiError, isLoading: aiLoading } = useAiUsage();

  if (usageLoading) return <TabSkeleton variant="list" />;

  // On first load, wait for the AI request only when the plan has nothing to
  // show yet. With plan usage the bars render immediately; the AI section's
  // inline pulse covers its own revalidation once data exists.
  const hasPlan = hasPlanUsage(usage);
  if (!hasPlan && aiLoading && !aiUsage) return <TabSkeleton variant="list" />;

  const hasAi = !aiError && aiUsage;

  // With neither half available, a failed fetch is not "no data":
  // /dashboard/usage is gated on billing:read, so the empty state points at
  // the missing access. It reuses the analytics Usage tab's copy key so the
  // two surfaces cannot drift.
  if (!hasPlan && !hasAi) {
    return (
      <EmptyState
        title={t('usage_data_unavailable_title', 'Usage data unavailable')}
        description={
          usageError || aiError
            ? t(
                'usage_tab_forbidden_description',
                'Plan usage and AI spend need billing access. Ask an admin for it.'
              )
            : t(
                'usage_data_unavailable_description',
                'Plan usage and AI budget will appear here.'
              )
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-[16px]">
      {hasPlan && (
        <div className="flex flex-col gap-[10px]">
          <h4 className="text-[12px] font-medium text-newTableText uppercase tracking-wide">
            {t('plan_label', 'Plan')}
          </h4>
          <PlanUsageSection usage={usage!} />
        </div>
      )}

      {hasAi && (
        <div className="flex flex-col gap-[10px]">
          <h4 className="text-[12px] font-medium text-newTableText uppercase tracking-wide">
            {t('ai_spend_label', 'AI spend')}
          </h4>
          <AiSpendTotals usage={aiUsage} />
          {!!aiUsage.byProvider?.length && (
            <div className="flex flex-col gap-[8px] mt-[4px]">
              <div>
                <h5 className="text-[11px] font-medium text-newTableText uppercase tracking-wide">
                  {t('spend_by_provider', 'Spend by Provider')}
                </h5>
                <div className="text-[11px] text-newTableText">
                  {t('month_to_date_and_today', 'Month to date and today (UTC)')}
                </div>
              </div>
              <AiSpendByProvider usage={aiUsage} />
            </div>
          )}
          {aiLoading && (
            <div className="h-[40px] bg-newTableHeader rounded-[8px] animate-pulse" />
          )}
        </div>
      )}
    </div>
  );
};
