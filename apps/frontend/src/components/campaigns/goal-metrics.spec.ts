import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_GOAL_METRICS,
  campaignGoalDescription,
  campaignGoalLabel,
  campaignGoalWindowLabel,
  formatGoalValue,
} from './goal-metrics';

const t = (_key: string, fallback: string, params?: Record<string, string>) =>
  fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => params?.[name] || '');

describe('campaign goal metadata', () => {
  it('has a label and explanation for every dropdown metric', () => {
    expect(CAMPAIGN_GOAL_METRICS).toHaveLength(11);
    for (const metric of CAMPAIGN_GOAL_METRICS) {
      expect(campaignGoalLabel(metric, t)).not.toBe(metric);
      expect(campaignGoalDescription(metric, t).length).toBeGreaterThan(20);
    }
  });

  it('formats engagement rates without rounding counts into percentages', () => {
    expect(formatGoalValue('engagement_rate', 5.25)).toBe('5.25%');
    expect(formatGoalValue('engagement_rate', 5)).toBe('5%');
    expect(formatGoalValue('likes', 1250)).toBe('1,250');
  });

  it('explains the campaign date window', () => {
    expect(campaignGoalWindowLabel({
      startDate: '2026-11-20T00:00:00.000Z',
      endDate: '2026-11-27T00:00:00.000Z',
    }, t)).toBe('From Nov 20, 2026 through Nov 27, 2026.');
    expect(campaignGoalWindowLabel({ startDate: null, endDate: null }, t))
      .toBe('For the last 90 days, through today.');
  });
});
