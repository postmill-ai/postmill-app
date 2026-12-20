// Canonical metric → display-label lookup for the Campaign Hub, kills the two
// diverging inline maps that used to live in dashboard-kpis.tsx and
// campaign-report-view.tsx (F11). Built from analytics's single source of
// truth (`CANONICAL_METRICS`) plus the few campaign-only goal metrics that the
// analytics catalog doesn't carry (e.g. `posts`).
import { CANONICAL_METRICS } from '@postmill-ai/frontend/components/analytics/utils';
import { campaignGoalLabel } from '@postmill-ai/frontend/components/campaigns/goal-metrics';

const LABELS: Record<string, string> = {
  ...Object.fromEntries(CANONICAL_METRICS.map((m) => [m.key, m.label])),
  // Campaign goal-only metrics not present in the analytics catalog.
  posts: 'Posts',
  // Campaign KPI copy: the comments tile/goal reads as "Replies" in the hub.
  comments: 'Replies',
};

export const metricLabel = (metric: string): string => LABELS[metric] || metric;

// Translated variant for the two campaign-only overrides above (module-scope
// literals can't call hooks — callers pass their own `t`). Metrics sourced
// from CANONICAL_METRICS fall back to the plain English label (translated at
// the analytics layer, out of scope here). Reuses the existing `posts` /
// `replies` keys (same English text used for the campaign dashboard tabs).
// A campaign goal metric without an analytics label (e.g. `engagement_rate`)
// takes its translated label from the goal catalog instead of exposing the raw
// key; metrics that already have a label are never renamed here.
export const metricLabelT = (
  metric: string,
  t: (key: string, defaultValue: string) => string
): string => {
  if (metric === 'posts') return t('posts', 'Posts');
  if (metric === 'comments') return t('replies', 'Replies');
  const label = metricLabel(metric);
  if (label !== metric) return label;
  return campaignGoalLabel(metric, t);
};
