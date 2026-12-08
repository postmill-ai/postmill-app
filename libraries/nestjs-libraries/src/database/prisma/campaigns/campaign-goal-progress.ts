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

function goalCurrent(
  metric: string,
  engagement: CampaignGoalEngagement,
  postCounts: Record<string, number>,
  clickTotal: number,
  followerGrowth: number
): number {
  switch (metric) {
    case 'impressions':
      return engagement.totalViews;
    case 'likes':
      return engagement.totalLikes;
    case 'comments':
      return engagement.totalComments;
    case 'clicks':
      return clickTotal;
    case 'followers':
      return followerGrowth;
    case 'posts':
      return (postCounts.PUBLISHED || 0) + (postCounts.QUEUE || 0) + (postCounts.DRAFT || 0);
    default:
      return 0;
  }
}

export function computeGoalProgress(
  goals: any,
  engagement: CampaignGoalEngagement,
  postCounts: Record<string, number>,
  clickTotal: number,
  followerGrowth = 0
): CampaignGoalProgress[] {
  if (!Array.isArray(goals)) return [];
  return goals.map((g: any) => {
    const current = goalCurrent(g.metric, engagement, postCounts, clickTotal, followerGrowth);
    const target = Number(g.target) || 0;
    return {
      metric: g.metric,
      target,
      current,
      pct: target ? Math.min(100, Math.round((current / target) * 100)) : 0,
    };
  });
}
