import { MIN_BEST_TIME_POSTS } from '@postmill-ai/nestjs-libraries/analytics/analytics-constants';
import { formatBestTimeHour } from './best-time.utils';

export interface KPI {
  metric: string;
  label: string;
  format: 'number' | 'count' | 'percent' | 'currency' | 'time';
  total: number;
  previousTotal: number | null;
  percentageChange: number | null;
  sparkline: { date: string; value: number }[];
}

export interface SeriesPoint {
  date: string;
  value: number;
  previousValue?: number;
}

// Derived (computed, never stored) secondary metrics (6.2). Either value is
// null when its denominator is zero/missing — the UI hides the tile in that
// case rather than rendering a misleading 0.
export interface DerivedMetrics {
  engagementRate: number | null;
  reachPerFollower: number | null;
}

export interface ChannelKPI {
  integrationId: string;
  name: string;
  identifier: string;
  providerName?: string;
  picture: string;
  kpis: { metric: string; label: string; format: string; total: number; previousTotal: number; percentageChange: number | null }[];
  value?: number;
  // Per-channel derived metrics (6.2). Present only when the backend can compute
  // at least one; each field may still be null when its denominator is 0.
  derived?: DerivedMetrics;
}

export interface ByPlatform {
  identifier: string;
  providerName?: string;
  value: number;
}

export interface OverviewMetricGroup {
  metric: string;
  label: string;
  definition: string;
  format: KPI['format'];
  primary: boolean;
  sources: string[];
  total: number;
  previousTotal: number | null;
  percentageChange: number | null;
  series: SeriesPoint[];
  byChannel: {
    integrationId: string;
    name: string;
    identifier: string;
    providerName?: string;
    picture: string | null;
    value: number;
    previousValue: number | null;
    percentageChange: number | null;
    reported: boolean;
    series: SeriesPoint[];
  }[];
}

export interface OverviewResponse {
  range: { from: string; to: string };
  kpis: KPI[];
  series: Record<string, SeriesPoint[]>;
  groups?: OverviewMetricGroup[];
  byChannel: ChannelKPI[];
  breakdown: { byPlatform: ByPlatform[] };
  // Org-wide derived metrics (6.2) — engagement rate + reach-per-follower.
  derived?: DerivedMetrics;
  // Present only under a campaign filter (1.3/1.6): metrics derive from post
  // snapshots only, so the UI labels them "post metrics only".
  scope?: 'campaign-posts';
  refresh?: {
    fallbackUsed: boolean;
    failed: boolean;
  };
}

export interface ChannelDetailResponse {
  kpis: KPI[];
  series: Record<string, SeriesPoint[]>;
  topPosts: Post[];
}

export interface Post {
  postId: string;
  content: string;
  integration: { id: string; name: string; identifier: string; providerName?: string; picture: string };
  publishedAt: string;
  publishedEarlier?: boolean;
  metrics: Record<string, number>;
}

export interface PostsResponse {
  posts: Post[];
  total: number;
}

export interface PostDetail {
  postId: string;
  content: string;
  integration: { id: string; name: string; identifier: string; providerName?: string; picture: string };
  publishedAt: string;
  metrics: Record<string, number>;
  series: Record<string, SeriesPoint[]>;
}

const isSeriesPoint = (value: unknown): value is SeriesPoint =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as SeriesPoint).date === 'string' &&
  Number.isFinite((value as SeriesPoint).value);

/**
 * The post-detail endpoint returns metrics grouped by metric as time series:
 * `{ metrics: { impressions: [{ date, value }] } }`. The drawer wants the
 * latest value per metric for its stat grid and the full points for its charts,
 * as `{ metrics: { impressions: 123 }, series: { impressions: [...] } }`.
 *
 * Normalize here (and tolerate the already-normalized shape) so a post with no
 * snapshots can't hand `undefined` to `PostDetailChart` and crash the drawer.
 */
export const normalizePostDetailResponse = (raw: any): PostDetail => {
  const metrics: Record<string, number> = {};
  const series: Record<string, SeriesPoint[]> = {};

  const rawMetrics =
    raw?.metrics && typeof raw.metrics === 'object' ? raw.metrics : {};
  for (const [metric, value] of Object.entries(rawMetrics)) {
    if (Array.isArray(value)) {
      const points = value.filter(isSeriesPoint);
      series[metric] = points;
      const latest = points[points.length - 1];
      if (latest) metrics[metric] = latest.value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      metrics[metric] = value;
    }
  }

  const rawSeries =
    raw?.series && typeof raw.series === 'object' ? raw.series : {};
  for (const [metric, points] of Object.entries(rawSeries)) {
    if (Array.isArray(points)) series[metric] = points.filter(isSeriesPoint);
  }

  return { ...raw, metrics, series };
};

export interface MetricDrillPost {
  postId: string;
  content: string;
  integrationId: string;
  integration?: {
    id: string;
    name: string;
    identifier: string;
    providerName?: string;
    picture?: string;
  };
  publishedAt: string;
  value: number;
}

export interface MetricMover {
  integrationId: string;
  name: string;
  identifier?: string;
  providerName?: string;
  percentageChange: number | null;
}

export interface MetricDetailResponse {
  metric: string;
  label: string;
  format: 'number' | 'percent' | 'currency' | 'time';
  total: number;
  previousTotal: number | null;
  percentageChange: number | null;
  series: SeriesPoint[];
  byChannel: ChannelKPI[];
  topPosts: MetricDrillPost[];
  movers: { up: MetricMover[]; down: MetricMover[] };
}

export interface DayDetailResponse {
  date: string;
  metric: string;
  label?: string;
  value: number;
  byChannel: { integrationId: string; name: string; identifier: string; providerName?: string; picture: string; value: number }[];
  posts: Post[];
}

export interface DrillState {
  metric?: string;
  focusIntegration?: string;
  focusDate?: string;
  focusPost?: string;
  tab?: 'overview' | 'channels' | 'posts' | 'insights' | 'best-time' | 'recommendations' | 'watchlist' | 'shortlinks' | 'usage';
}

export interface ChannelMetricResponse {
  metric: string;
  label: string;
  format: 'count' | 'percent' | 'currency';
  total: number;
  previousTotal: number;
  percentageChange: number | null;
  series: SeriesPoint[];
  topPosts: Post[];
  byDay: { date: string; value: number }[];
}

// `label` stays the English display copy (also the i18next default value);
// `labelKey` is the translation key resolved at each render site via
// `t(labelKey, label)`. This module-level array cannot use hooks, so it is
// NOT translated here — see posts.tab.tsx / alert-rules.modal.tsx /
// alerts.section.tsx for the render-site translation.
export const CANONICAL_METRICS: { key: string; labelKey: string; label: string }[] = [
  { key: 'impressions', labelKey: 'metric_impressions', label: 'Impressions' },
  { key: 'unique_impressions', labelKey: 'metric_unique_impressions', label: 'Unique Impressions' },
  { key: 'reach', labelKey: 'metric_reach', label: 'Reach' },
  { key: 'engagement', labelKey: 'metric_engagement', label: 'Engagement' },
  { key: 'likes', labelKey: 'metric_likes', label: 'Likes' },
  { key: 'comments', labelKey: 'comments', label: 'Comments' },
  { key: 'shares', labelKey: 'metric_shares', label: 'Shares' },
  { key: 'saves', labelKey: 'metric_saves', label: 'Saves' },
  { key: 'replies', labelKey: 'replies', label: 'Replies' },
  { key: 'retweets', labelKey: 'metric_retweets', label: 'Retweets' },
  { key: 'quotes', labelKey: 'metric_quotes', label: 'Quotes' },
  { key: 'bookmarks', labelKey: 'metric_bookmarks', label: 'Bookmarks' },
  { key: 'views', labelKey: 'metric_views', label: 'Views' },
  { key: 'clicks', labelKey: 'clicks', label: 'Clicks' },
  { key: 'followers', labelKey: 'metric_followers', label: 'Followers' },
  { key: 'page_views', labelKey: 'metric_page_views', label: 'Page Views' },
  { key: 'video_views', labelKey: 'metric_video_views', label: 'Video Views' },
  { key: 'minutes_watched', labelKey: 'metric_minutes_watched', label: 'Estimated Minutes Watched' },
  { key: 'avg_view_duration', labelKey: 'metric_avg_view_duration', label: 'Average View Duration' },
  { key: 'avg_view_percentage', labelKey: 'metric_avg_view_percentage', label: 'Average View Percentage' },
  { key: 'subscribers_gained', labelKey: 'metric_subscribers_gained', label: 'Subscribers Gained' },
  { key: 'subscribers_lost', labelKey: 'metric_subscribers_lost', label: 'Subscribers Lost' },
  { key: 'pin_clicks', labelKey: 'metric_pin_clicks', label: 'Pin Clicks' },
  { key: 'pin_click_rate', labelKey: 'metric_pin_click_rate', label: 'Pin Click Rate' },
  { key: 'website_clicks', labelKey: 'metric_website_clicks', label: 'Website Clicks' },
  { key: 'phone_calls', labelKey: 'metric_phone_calls', label: 'Phone Calls' },
  { key: 'direction_requests', labelKey: 'metric_direction_requests', label: 'Direction Requests' },
  { key: 'desktop_map_views', labelKey: 'metric_desktop_map_views', label: 'Desktop Map Views' },
  { key: 'mobile_map_views', labelKey: 'metric_mobile_map_views', label: 'Mobile Map Views' },
  { key: 'organic_followers', labelKey: 'metric_organic_followers', label: 'Organic Followers' },
  { key: 'paid_followers', labelKey: 'metric_paid_followers', label: 'Paid Followers' },
  { key: 'reposts', labelKey: 'metric_reposts', label: 'Reposts' },
  { key: 'post_impressions', labelKey: 'metric_post_impressions', label: 'Post Impressions' },
  { key: 'total_likes', labelKey: 'metric_total_likes', label: 'Total Likes' },
  { key: 'reactions', labelKey: 'metric_reactions', label: 'Reactions' },
  { key: 'outbound_clicks', labelKey: 'metric_outbound_clicks', label: 'Outbound Clicks' },
  { key: 'favorites', labelKey: 'metric_favorites', label: 'Favorites' },
];

// Alert rules are evaluated against channel snapshots only, so metrics that are
// written only to per-post snapshots can never fire a rule. Keep this set in
// lockstep with POST_ONLY_METRICS in
// libraries/nestjs-libraries/src/integrations/social/analytics.metrics.ts.
// `score` and `upvote_ratio` are canonical but not part of CANONICAL_METRICS.
const POST_ONLY_METRIC_KEYS = new Set<string>([
  'score',
  'upvote_ratio',
  'favorites',
  'reactions',
  'outbound_clicks',
  'unique_impressions',
]);

// The subset of CANONICAL_METRICS an alert rule may target. The post tabs still
// use the full canonical list (post snapshots do carry these metrics).
export const ALERT_METRICS = CANONICAL_METRICS.filter(
  (metric) => !POST_ONLY_METRIC_KEYS.has(metric.key)
);

export function isAlertMetric(metric: string): boolean {
  return ALERT_METRICS.some((m) => m.key === metric);
}

// Pattern C helper (fetcher errors, S8) — single source of truth in the shared
// module; re-exported here so analytics/hooks/*.ts can keep importing it from
// '../utils'.
export {
  createFetchError,
  type FetchError,
} from '@postmill-ai/frontend/components/settings/shared/fetch-error';

const COMPACT_TIERS = [
  { limit: 1_000_000_000, suffix: 'B' },
  { limit: 1_000_000, suffix: 'M' },
  { limit: 1_000, suffix: 'K' },
] as const;

/**
 * Compact display number — the point is a value that fits in a narrow tile.
 *
 * Two things this deliberately gets right, because the naive version doesn't:
 * - **Tier promotion.** `999_999 / 1_000` is `999.999`, which `toFixed(1)`
 *   renders as `"1000.0K"` — six glyphs, *wider* than the `"1.0M"` it should be,
 *   which defeats the purpose. Entering a tier at `limit * 0.9995` (the point
 *   where the scaled value rounds to 1.0) promotes instead.
 * - **Negatives.** Compacting on the absolute value means `-1_500_000` is
 *   `-1.5M` rather than a full-width `-1,500,000`.
 */
export function formatCompactNumber(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  for (const { limit, suffix } of COMPACT_TIERS) {
    if (abs < limit * 0.9995) continue;
    return sign + (abs / limit).toFixed(1) + suffix;
  }
  return value.toLocaleString();
}

export function formatPercent(value: number): string {
  return value.toFixed(1) + '%';
}

export interface BestTimeValue {
  day: number | null;
  hour: number | null;
  tz: string;
  sampleSize: number;
}

type AnalyticsTranslate = (
  key: string,
  fallback: string,
  params?: Record<string, unknown>,
) => string;

export const MIN_BEST_TIME_SAMPLE = MIN_BEST_TIME_POSTS;

const FULL_DAY_LABELS = [
  { key: 'sunday', fallback: 'Sunday' },
  { key: 'monday', fallback: 'Monday' },
  { key: 'tuesday', fallback: 'Tuesday' },
  { key: 'wednesday', fallback: 'Wednesday' },
  { key: 'thursday', fallback: 'Thursday' },
  { key: 'friday', fallback: 'Friday' },
  { key: 'saturday', fallback: 'Saturday' },
];

export function formatBestTimeSlot(
  t: AnalyticsTranslate,
  slot: Pick<BestTimeValue, 'day' | 'hour'>,
): string {
  const day = FULL_DAY_LABELS[slot.day ?? 0] || FULL_DAY_LABELS[0];
  return t('best_time_slot', '{{day}} · {{time}}', {
    day: t(day.key, day.fallback),
    // One time style across the date picker, heatmap, slots, recommendations,
    // Home and the composer: 12-hour inside the US rule, 24-hour elsewhere.
    time: formatBestTimeHour(slot.hour ?? 0),
    interpolation: { escapeValue: false },
  });
}

export function hasBestTimeSlot(
  slot: Pick<BestTimeValue, 'day' | 'hour'>,
): slot is { day: number; hour: number } {
  return slot.day !== null && slot.hour !== null;
}

export function formatBestTimeSample(
  t: AnalyticsTranslate,
  count: number,
): string {
  return t('best_time_sample', 'Based on {{count}} posts', { count });
}

export function formatBestTimeZone(
  t: AnalyticsTranslate,
  timezone: string,
): string {
  return t('best_time_zone', '{{tz}} time', {
    tz: timezone,
    interpolation: { escapeValue: false },
  });
}

export function hasEnoughBestTimeSample(sampleSize: number): boolean {
  return sampleSize >= MIN_BEST_TIME_SAMPLE;
}
