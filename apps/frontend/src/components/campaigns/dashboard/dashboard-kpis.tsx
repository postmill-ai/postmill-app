'use client';

import { FC, useMemo } from 'react';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { StatTile } from '@postmill-ai/frontend/components/analytics/kit/stat-tile';
import { CHART_PALETTE } from '@postmill-ai/frontend/components/analytics/kit/palette';
import { KPI } from '@postmill-ai/frontend/components/analytics/utils';
import { metricLabelT } from '@postmill-ai/frontend/components/campaigns/metric-labels';
import { formatGoalValue } from '@postmill-ai/frontend/components/campaigns/goal-metrics';
import {
  useCampaignAnalytics,
  resolveCampaignAnalyticsRange,
  CampaignAnalytics,
} from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { CampaignPostFilter } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-dashboard-navigation';

interface DashboardKpisProps {
  dashboard: {
    engagement?: {
      totalViews?: number;
      totalLikes?: number;
      totalComments?: number;
      avgViews?: number;
      avgLikes?: number;
      avgComments?: number;
      clickTotal?: number;
    };
    stateCounts?: Record<string, number>;
    clickTotal?: number;
    goals?: Array<{ metric: string; target: number; current: number; pct: number }>;
    campaign?: {
      id?: string;
      startDate?: string | null;
      endDate?: string | null;
      goals?: Array<{ metric: string; target: number }>;
    };
  };
  onSelectPosts?: (filter: CampaignPostFilter) => void;
}

const TILE_METRICS: Record<string, string[]> = {
  views: ['views', 'impressions', 'video_views', 'post_impressions'],
  likes: ['likes', 'reactions', 'favorites', 'total_likes'],
  replies: ['comments', 'replies'],
  clicks: ['clicks', 'outbound_clicks', 'website_clicks'],
};

const GOAL_TILE_KEYS: Record<string, string> = {
  impressions: 'views',
  likes: 'likes',
  comments: 'replies',
  clicks: 'clicks',
};

export const DashboardKpis: FC<DashboardKpisProps> = ({ dashboard, onSelectPosts }) => {
  const t = useT();
  const campaignId = dashboard?.campaign?.id;
  const { from, to } = useMemo(
    () => resolveCampaignAnalyticsRange(
      dashboard?.campaign?.startDate,
      dashboard?.campaign?.endDate
    ),
    [dashboard?.campaign?.startDate, dashboard?.campaign?.endDate]
  );
  const { data: analytics } = useCampaignAnalytics(campaignId, from, to);

  const goals = useMemo(() => {
    if (dashboard?.goals) return dashboard.goals;
    const engagement = dashboard?.engagement || {};
    const stateCounts = dashboard?.stateCounts || {};
    const clickTotal = dashboard?.clickTotal ?? engagement?.clickTotal ?? 0;
    return (dashboard?.campaign?.goals || []).map((g) => {
      let current = 0;
      switch (g.metric) {
        case 'impressions': current = engagement.totalViews || 0; break;
        case 'likes': current = engagement.totalLikes || 0; break;
        case 'comments': current = engagement.totalComments || 0; break;
        case 'clicks': current = clickTotal; break;
        case 'posts':
          current = (stateCounts.DRAFT || 0) + (stateCounts.QUEUE || 0) + (stateCounts.PUBLISHED || 0);
          break;
      }
      const target = Number(g.target) || 0;
      const pct = target ? Math.min(100, Math.round((current / target) * 100)) : 0;
      return { metric: g.metric, target, current, pct };
    });
  }, [dashboard]);

  const engagement = dashboard?.engagement || {};
  const stateCounts = dashboard?.stateCounts || {};
  const clickTotal = dashboard?.clickTotal ?? engagement?.clickTotal ?? 0;
  const tiles = useMemo(() => {
    const defs = [
      { key: 'views', label: t('views', 'Views'), total: engagement.totalViews || 0 },
      { key: 'likes', label: t('likes', 'Likes'), total: engagement.totalLikes || 0 },
      { key: 'replies', label: t('replies', 'Replies'), total: engagement.totalComments || 0 },
      { key: 'clicks', label: t('clicks', 'Clicks'), total: clickTotal || 0 },
    ];
    return defs.map((def) => ({ ...def, rich: buildRichKpi(def.key, def.label, def.total, analytics) }));
  }, [analytics, engagement.totalViews, engagement.totalLikes, engagement.totalComments, clickTotal, t]);

  const asOf = useMemo(() => {
    let latest = '';
    for (const points of Object.values(analytics?.series || {})) {
      for (const p of points) {
        if (p.date > latest) latest = p.date;
      }
    }
    return latest || analytics?.window?.to || '';
  }, [analytics]);
  const asOfLabel = asOf ? formatDateForLanguage(asOf, t('campaign_kpis_asof_format', 'MMM D')) : '';

  const states: {
    key: string;
    filter: CampaignPostFilter;
    label: string;
    color: string;
  }[] = [
    { key: 'DRAFT', filter: 'draft', label: t('draft', 'Draft'), color: 'bg-newTableText/20 text-newTableText' },
    { key: 'QUEUE', filter: 'scheduled', label: t('scheduled', 'Scheduled'), color: 'bg-designerAccent/10 text-btnPrimaryAccent' },
    { key: 'PUBLISHED', filter: 'published', label: t('published', 'Published'), color: 'bg-green-500/10 text-green-800 dark:text-green-400' },
  ];
  const coveredTiles = new Set(goals.map((goal) => GOAL_TILE_KEYS[goal.metric]).filter(Boolean));
  const remainingTiles = tiles.filter((tile) => !coveredTiles.has(tile.key));

  return (
    <div className="flex flex-col gap-[16px]">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-[16px]">
        {goals.map((goal, index) => {
          const label = metricLabelT(goal.metric, t);
          const tileKey = GOAL_TILE_KEYS[goal.metric];
          const rich = tileKey ? buildRichKpi(tileKey, label, goal.current, analytics) : null;
          const footer = (
            <div className="flex flex-col gap-[6px] pt-[8px]" data-goal-metric={goal.metric}>
              <div className="flex items-center justify-between gap-[8px] text-[12px] text-newTableText">
                <span>
                  {t('goal_current_of_target', '{{current}} of {{target}}', {
                    current: formatGoalValue(goal.metric, goal.current),
                    target: formatGoalValue(goal.metric, goal.target),
                  })}
                </span>
                <span>{goal.pct}%</span>
              </div>
              <div
                role="progressbar"
                aria-label={t('goal_progress_label', '{{metric}} goal progress', { metric: label })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={goal.pct}
                className="h-[8px] bg-newTableBorder/30 rounded-full overflow-hidden"
              >
                <div className="h-full bg-btnPrimary rounded-full" style={{ width: `${goal.pct}%` }} />
              </div>
              {asOfLabel && (
                <span className="text-[11px] text-newTableText">
                  {t('as_of', 'as of')} {asOfLabel}
                </span>
              )}
            </div>
          );
          return (
            <StatTile
              key={`${goal.metric}-${goal.target}-${index}`}
              kpi={rich || undefined}
              label={label}
              value={formatGoalValue(goal.metric, goal.current)}
              accent={CHART_PALETTE[index % CHART_PALETTE.length]}
              footer={footer}
            />
          );
        })}
        {remainingTiles.map((tile, index) => (
          <StatTile
            key={tile.key}
            kpi={tile.rich || undefined}
            label={tile.label}
            value={Math.round(tile.total).toLocaleString()}
            accent={CHART_PALETTE[(goals.length + index) % CHART_PALETTE.length]}
          />
        ))}
      </div>

      <div className="flex flex-wrap gap-[12px]">
        {states.map((state) => {
          const content = (
            <>
              <span className="font-semibold">{stateCounts[state.key] || 0}</span>
              <span>{state.label}</span>
            </>
          );
          const className = `flex items-center gap-[8px] px-[12px] py-[6px] rounded-[8px] text-[13px] ${state.color}`;
          return onSelectPosts ? (
            <button
              key={state.key}
              type="button"
              onClick={() => onSelectPosts(state.filter)}
              className={`${className} hover:opacity-80 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60`}
            >
              {content}
            </button>
          ) : (
            <div key={state.key} className={className}>{content}</div>
          );
        })}
      </div>
    </div>
  );
};

function buildRichKpi(
  tileKey: string,
  label: string,
  total: number,
  analytics?: CampaignAnalytics
): KPI | null {
  if (!analytics) return null;
  const candidates = TILE_METRICS[tileKey] || [];
  const metricKey = candidates.find((m) => (analytics.series?.[m]?.length ?? 0) > 0);
  if (!metricKey) return null;
  const series = analytics.series[metricKey] || [];
  const akpi = analytics.kpis?.find((k) => k.metric === metricKey);
  return {
    metric: metricKey,
    label,
    format: 'number',
    total,
    previousTotal: akpi?.previousTotal ?? 0,
    percentageChange: akpi?.percentageChange ?? 0,
    sparkline: series.map((p) => ({ date: p.date, value: p.value })),
  };
}
