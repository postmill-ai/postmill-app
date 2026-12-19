'use client';
import { providerErrorToastText } from '@postmill-ai/frontend/components/ai/provider-error';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useDailyBrief } from '../hooks/useDailyBrief';
import { useDashboardPrefs } from '../hooks/useDashboardPrefs';
import { useAiActive, AI_SETUP_HREF } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import { ErrorState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

const MAX_TEASER_LENGTH = 80;

const teaser = (text: string) => {
  if (text.length <= MAX_TEASER_LENGTH) return text;
  return text.slice(0, MAX_TEASER_LENGTH).replace(/\s+\S*$/, '') + '…';
};

const SparkleIcon: FC<{ className?: string }> = ({ className }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .962 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.582a.5.5 0 0 1 0 .962L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.962 0z" />
  </svg>
);

interface DailyBriefProps {
  open?: boolean;
  /**
   * Required whenever `open` is passed. Without it a controlled `DailyBrief` is
   * inert: the card can never be expanded from its own header, and because
   * expanding is what triggers generation, a workspace with no cached brief can
   * never produce one.
   */
  onOpenChange?: (open: boolean) => void;
}

export const DailyBrief: FC<DailyBriefProps> = ({ open, onOpenChange }) => {
  const router = useRouter();
  const aiActive = useAiActive();
  const { data, error, isLoading, mutate, generate } = useDailyBrief();
  const toaster = useToaster();
  const t = useT();
  const { hidden } = useDashboardPrefs();
  const [internalExpanded, setInternalExpanded] = useState(false);
  const [generating, setGenerating] = useState(false);
  const generatingRef = useRef(false);
  const openedInternallyRef = useRef(false);
  const expanded = open ?? internalExpanded;
  const briefVisible = aiActive !== false && !hidden.includes('brief');
  const previousExpandedRef = useRef(expanded);

  const cached = data && 'brief' in data ? data : undefined;
  const empty = data && 'cached' in data ? data : undefined;
  const statusError = error as any;

  const setExpanded = (next: boolean) => {
    if (open === undefined) setInternalExpanded(next);
    else onOpenChange?.(next);
  };

  const handleGenerateError = useCallback(
    (err: any, fallbackKey: string, fallback: string) => {
      if (err?.status === 503) {
        toaster.show(
          t(
            'ai_not_configured_redirect',
            'AI is not configured. Redirecting to AI settings...'
          ),
          'warning'
        );
        router.push(AI_SETUP_HREF);
        return;
      }

      if (err?.status === 429) {
        const budgetExceeded =
          err.message === 'org_budget_exceeded' ||
          err.message === 'provider_budget_exceeded';
        toaster.show(
          budgetExceeded
            ? t('ai_budget_exceeded_upgrade', 'AI budget exceeded. Upgrade or wait for reset.')
            : t(fallbackKey, fallback),
          'warning'
        );
        return;
      }

      if (err?.providerError) {
        // The org's own AI provider said no — name it, don't imply Postmill broke.
        toaster.show(providerErrorToastText(t, err.providerError), 'warning');
        return;
      }

      toaster.show(
        err?.messageKey ? t(err.messageKey, err.message) : err?.message || t(fallbackKey, fallback),
        'warning'
      );
    },
    [router, t, toaster]
  );

  const generateBrief = useCallback(
    async (fallbackKey: string, fallback: string) => {
      if (generatingRef.current) return;
      generatingRef.current = true;
      setGenerating(true);
      try {
        await generate();
      } catch (err: any) {
        handleGenerateError(err, fallbackKey, fallback);
      } finally {
        generatingRef.current = false;
        setGenerating(false);
      }
    },
    [generate, handleGenerateError]
  );

  // The DashboardHeader button controls `open` from outside this component, so
  // honour closed-to-open transitions from the controlled prop as well as the
  // card's own header button. Both paths share generateBrief's in-flight guard.
  useEffect(() => {
    const wasExpanded = previousExpandedRef.current;
    previousExpandedRef.current = expanded;

    if (!expanded) {
      openedInternallyRef.current = false;
      return;
    }
    if (wasExpanded) return;
    if (openedInternallyRef.current) {
      openedInternallyRef.current = false;
      return;
    }
    if (!briefVisible) return;
    if (!cached) {
      void generateBrief('could_not_generate_brief', 'Could not generate brief');
    }
  }, [briefVisible, cached, expanded, generateBrief]);

  if (aiActive === false) return null;
  // The Customize popover lists a "brief" section; this widget renders outside a
  // SectionCard, so it has to honour the pref itself.
  if (hidden.includes('brief')) return null;

  const openBrief = () => {
    openedInternallyRef.current = true;
    setExpanded(true);
    if (cached) return;
    void generateBrief('could_not_generate_brief', 'Could not generate brief');
  };

  const handleExpand = () => {
    // Collapse when already open — this used to only ever set true, so the card
    // could be opened but never closed.
    if (expanded) {
      setExpanded(false);
      return;
    }
    openBrief();
  };

  return (
    <div className="bg-newBgColorInner border border-newTableBorder rounded-[12px] overflow-hidden">
      <button
        type="button"
        onClick={handleExpand}
        className="w-full flex items-center justify-between gap-[12px] px-[16px] py-[12px] text-start hover:bg-newTableHeader transition-colors"
      >
        <div className="flex items-center gap-[10px] min-w-0">
          <SparkleIcon className="text-amber-500 shrink-0" />
          <div className="min-w-0">
            <h2 className="text-[13px] font-medium text-textColor truncate">
              {t('daily_brief', 'Daily Brief')}
            </h2>
            {cached ? (
              <p className="text-[12px] text-newTableText truncate">
                {teaser(cached.brief)}
              </p>
            ) : (
              <p className="text-[12px] text-newTableText truncate">
                {statusError && !data
                  ? t('brief_fetch_failed', 'Failed to load brief')
                  : empty
                    ? t('generate_daily_ai_summary', 'Generate your daily AI summary')
                    : t('loading_ellipsis', 'Loading…')}
              </p>
            )}
          </div>
        </div>
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`text-newTableText shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {expanded && (
        <div className="px-[16px] pb-[16px] pt-[4px]">
          {isLoading || generating ? (
            <TabSkeleton variant="list" />
          ) : cached ? (
            <div className="flex flex-col gap-[10px]">
              <p data-testid="daily-brief-body" className="text-[13px] text-textColor leading-relaxed whitespace-pre-line">
                {cached.brief}
              </p>
              <div className="flex items-center justify-between gap-[12px]">
                <span className="text-[11px] text-newTableText">
                  {t('generated_by_ai', 'Generated by AI')}
                </span>
                <Button
                  secondary
                  onClick={() =>
                    generateBrief(
                      'could_not_regenerate_brief',
                      'Could not regenerate brief'
                    )
                  }
                  className="px-[10px] py-[4px] text-[11px]"
                >
                  {t('regenerate', 'Regenerate')}
                </Button>
              </div>
            </div>
          ) : statusError && !data ? (
            <ErrorState
              title={t('brief_fetch_failed', 'Failed to load brief')}
              onRetry={() => mutate()}
            />
          ) : (
            <div className="flex flex-col gap-[10px]">
              <p className="text-[13px] text-textColor">
                {t('no_brief_yet_today', 'No brief yet for today. Click above to generate one.')}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
