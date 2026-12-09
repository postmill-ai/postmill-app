import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { Campaign } from './campaign-types';
import { formatDisplayDate } from '@postmill-ai/frontend/components/launches/helpers/date.display';

dayjs.extend(utc);

export const CAMPAIGN_GOAL_METRICS = [
  'impressions',
  'reach',
  'likes',
  'comments',
  'shares',
  'saves',
  'clicks',
  'followers',
  'engagement_rate',
  'video_views',
  'posts',
] as const;

export type CampaignGoalMetric = (typeof CAMPAIGN_GOAL_METRICS)[number];
export type Translate = (key: string, fallback: string, params?: Record<string, string>) => string;

const DEFINITIONS: Record<CampaignGoalMetric, { key: string; label: string; descriptionKey: string; description: string }> = {
  impressions: {
    key: 'goal_views', label: 'Views',
    descriptionKey: 'goal_views_hint', description: 'Views recorded on campaign posts, using each channel’s available view metric.',
  },
  reach: {
    key: 'goal_reach', label: 'Reach',
    descriptionKey: 'goal_reach_hint', description: 'Unique accounts reached by campaign posts.',
  },
  likes: {
    key: 'goal_likes', label: 'Likes',
    descriptionKey: 'goal_likes_hint', description: 'Likes recorded on campaign posts.',
  },
  comments: {
    key: 'goal_comments', label: 'Comments',
    descriptionKey: 'goal_comments_hint', description: 'Comments recorded on campaign posts.',
  },
  shares: {
    key: 'goal_shares', label: 'Shares',
    descriptionKey: 'goal_shares_hint', description: 'Shares recorded on campaign posts.',
  },
  saves: {
    key: 'goal_saves', label: 'Saves',
    descriptionKey: 'goal_saves_hint', description: 'Saves recorded on campaign posts.',
  },
  clicks: {
    key: 'goal_link_clicks', label: 'Link clicks',
    descriptionKey: 'goal_link_clicks_hint', description: 'Clicks on tracked short links in campaign posts.',
  },
  followers: {
    key: 'goal_new_followers', label: 'New followers',
    descriptionKey: 'goal_new_followers_hint', description: 'Net follower growth across campaign channels.',
  },
  engagement_rate: {
    key: 'goal_engagement_rate', label: 'Engagement rate',
    descriptionKey: 'goal_engagement_rate_hint', description: '(Likes + comments + shares) divided by impressions × 100.',
  },
  video_views: {
    key: 'goal_video_views', label: 'Video views',
    descriptionKey: 'goal_video_views_hint', description: 'Video views recorded on campaign posts.',
  },
  posts: {
    key: 'goal_posts_published', label: 'Posts published',
    descriptionKey: 'goal_posts_published_hint', description: 'Published campaign posts; drafts and scheduled posts are excluded.',
  },
};

export const campaignGoalLabel = (metric: string, t: Translate): string => {
  const definition = DEFINITIONS[metric as CampaignGoalMetric];
  return definition ? t(definition.key, definition.label) : metric;
};

export const campaignGoalDescription = (metric: string, t: Translate): string => {
  const definition = DEFINITIONS[metric as CampaignGoalMetric];
  return definition ? t(definition.descriptionKey, definition.description) : '';
};

export const campaignGoalWindowLabel = (
  campaign: Pick<Campaign, 'startDate' | 'endDate'>,
  t: Translate,
): string => {
  // Campaign dates are UTC calendar dates, so the window renders in UTC days.
  const start = campaign.startDate ? formatDisplayDate(dayjs.utc(campaign.startDate)) : '';
  const end = campaign.endDate ? formatDisplayDate(dayjs.utc(campaign.endDate)) : '';
  if (start && end) {
    return t('goal_window_between', 'From {{start}} through {{end}}.', { start, end });
  }
  if (start) return t('goal_window_from', 'From {{start}} through today.', { start });
  if (end) return t('goal_window_before', 'During the 90 days before {{end}}.', { end });
  return t('goal_window_default', 'For the last 90 days, through today.');
};

export const isPercentageGoal = (metric: string): boolean => metric === 'engagement_rate';

export const formatGoalValue = (metric: string, value: number): string =>
  isPercentageGoal(metric)
    ? `${Number(value.toFixed(2)).toLocaleString()}%`
    : Math.round(value).toLocaleString();
