import { IsIn, IsNumber } from 'class-validator';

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

export class CampaignGoalDto {
  @IsIn(CAMPAIGN_GOAL_METRICS)
  metric!: CampaignGoalMetric;

  @IsNumber()
  target!: number;
}
