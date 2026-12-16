import { describe, expect, it, vi } from 'vitest';
import { metricLabelT } from './metric-labels';

const t = (key: string, fallback: string) => fallback;

describe('metricLabelT', () => {
  it('uses the translated campaign goal label for goal-only metrics', () => {
    const translate = vi.fn((key: string, fallback: string) => `${key}:${fallback}`);

    expect(metricLabelT('engagement_rate', translate)).toBe('goal_engagement_rate:Engagement rate');
    expect(translate).toHaveBeenCalledWith('goal_engagement_rate', 'Engagement rate');
  });

  it('keeps the existing labels for goal metrics that already have one', () => {
    expect(metricLabelT('impressions', t)).toBe('Impressions');
    expect(metricLabelT('followers', t)).toBe('Followers');
    expect(metricLabelT('comments', t)).toBe('Replies');
    expect(metricLabelT('posts', t)).toBe('Posts');
  });

  it('keeps unknown metrics as the raw key', () => {
    expect(metricLabelT('not_a_metric', t)).toBe('not_a_metric');
  });
});
