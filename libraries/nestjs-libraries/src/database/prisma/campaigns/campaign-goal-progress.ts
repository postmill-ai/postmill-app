import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

export interface CampaignGoalProgress {
  metric: string;
  target: number;
  current: number;
  pct: number;
}

export interface CampaignGoalEngagement {
  totalViews: number;
  totalLikes: number;
  totalComments: number;
}

export interface CampaignGoalAnalytics {
  kpis: { metric: string; total: number }[];
  byChannel: { kpis: { metric: string; total: number }[] }[];
  derived?: { engagementRate: number | null };
}

export function resolveCampaignGoalWindow(
  startDate?: Date | null,
  endDate?: Date | null,
  now: dayjs.Dayjs = dayjs.utc()
): { from: Date; to: Date } {
  // Snapshot dates are UTC calendar dates, so the window uses UTC days.
  const today = now.utc().endOf('day');
  const requestedEnd = endDate ? dayjs.utc(endDate).endOf('day') : today;
  const to = requestedEnd.isAfter(today) ? today : requestedEnd;
  const requestedStart = startDate
    ? dayjs.utc(startDate).startOf('day')
    : to.subtract(90, 'day').startOf('day');
  const from = requestedStart.isAfter(to) ? to.startOf('day') : requestedStart;
  return { from: from.toDate(), to: to.toDate() };
}

function kpiTotal(analytics: CampaignGoalAnalytics | undefined, metric: string): number {
  return analytics?.kpis.find((kpi) => kpi.metric === metric)?.total || 0;
}

function viewTotal(analytics: CampaignGoalAnalytics | undefined): number {
  if (!analytics) return 0;
  if (analytics.byChannel.length === 0) return kpiTotal(analytics, 'impressions');
  return analytics.byChannel.reduce((total, channel) => {
    const metric = ['views', 'impressions', 'video_views', 'post_impressions']
      .find((candidate) => channel.kpis.some((kpi) => kpi.metric === candidate));
    return total + (metric
      ? channel.kpis.find((kpi) => kpi.metric === metric)?.total || 0
      : 0);
  }, 0);
}

function goalCurrent(
  metric: string,
  engagement: CampaignGoalEngagement,
  postCounts: Record<string, number>,
  clickTotal: number,
  followerGrowth: number,
  analytics: CampaignGoalAnalytics | undefined,
  publishedPostCount: number | undefined
): number {
  switch (metric) {
    case 'impressions':
      return analytics ? viewTotal(analytics) : engagement.totalViews;
    case 'reach':
    case 'shares':
    case 'saves':
    case 'video_views':
      return kpiTotal(analytics, metric);
    case 'likes':
      return analytics ? kpiTotal(analytics, 'likes') : engagement.totalLikes;
    case 'comments':
      return analytics ? kpiTotal(analytics, 'comments') : engagement.totalComments;
    case 'clicks':
      return clickTotal;
    case 'followers':
      return followerGrowth;
    case 'engagement_rate':
      return (analytics?.derived?.engagementRate || 0) * 100;
    case 'posts':
      return publishedPostCount ??
        (postCounts.PUBLISHED || 0) + (postCounts.QUEUE || 0) + (postCounts.DRAFT || 0);
    default:
      return 0;
  }
}

export function computeGoalProgress(
  goals: any,
  engagement: CampaignGoalEngagement,
  postCounts: Record<string, number>,
  clickTotal: number,
  followerGrowth = 0,
  analytics?: CampaignGoalAnalytics,
  publishedPostCount?: number
): CampaignGoalProgress[] {
  if (!Array.isArray(goals)) return [];
  return goals.map((g: any) => {
    const current = goalCurrent(
      g.metric,
      engagement,
      postCounts,
      clickTotal,
      followerGrowth,
      analytics,
      publishedPostCount,
    );
    const target = Number(g.target) || 0;
    return {
      metric: g.metric,
      target,
      current,
      pct: target ? Math.min(100, Math.round((current / target) * 100)) : 0,
    };
  });
}
