import { describe, expect, it } from 'vitest';
import { metricLabelT } from './metric-labels';

const t = (key: string, fallback: string) => fallback;

describe('metricLabelT', () => {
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
