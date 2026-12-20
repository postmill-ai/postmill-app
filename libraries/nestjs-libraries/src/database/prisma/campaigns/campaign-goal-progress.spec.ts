import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';
import {
  computeGoalProgress,
  resolveCampaignGoalWindow,
} from './campaign-goal-progress';

const engagement = { totalViews: 100, totalLikes: 20, totalComments: 5 };

describe('computeGoalProgress followers', () => {
  it('reports follower growth and percentage progress', () => {
    expect(
      computeGoalProgress(
        [{ metric: 'followers', target: 50 }],
        engagement,
        {},
        0,
        25,
      ),
    ).toEqual([
      { metric: 'followers', target: 50, current: 25, pct: 50 },
    ]);
  });

  it('keeps zero-target progress at zero', () => {
    expect(
      computeGoalProgress(
        [{ metric: 'followers', target: 0 }],
        engagement,
        {},
        0,
        25,
      )[0].pct,
    ).toBe(0);
  });
});

describe('computeGoalProgress analytics metrics', () => {
  it('resolves every supported metric from real campaign sources', () => {
    const goals = [
      'impressions', 'reach', 'likes', 'comments', 'shares', 'saves',
      'clicks', 'followers', 'engagement_rate', 'video_views', 'posts',
    ].map((metric) => ({ metric, target: 100 }));
    const analytics = {
      kpis: [
        { metric: 'reach', total: 300 },
        { metric: 'likes', total: 100 },
        { metric: 'comments', total: 20 },
        { metric: 'shares', total: 10 },
        { metric: 'saves', total: 5 },
        { metric: 'video_views', total: 50 },
      ],
      byChannel: [
        { kpis: [{ metric: 'views', total: 400 }] },
        { kpis: [{ metric: 'impressions', total: 600 }] },
      ],
      derived: { engagementRate: 0.125 },
    };

    const progress = computeGoalProgress(
      goals,
      engagement,
      { PUBLISHED: 100, QUEUE: 100, DRAFT: 100 },
      42,
      8,
      analytics,
      7,
    );

    expect(Object.fromEntries(progress.map((goal) => [goal.metric, goal.current]))).toEqual({
      impressions: 1000,
      reach: 300,
      likes: 100,
      comments: 20,
      shares: 10,
      saves: 5,
      clicks: 42,
      followers: 8,
      engagement_rate: 12.5,
      video_views: 50,
      posts: 7,
    });
    expect(progress.find((goal) => goal.metric === 'engagement_rate')?.pct).toBe(13);
  });

  it('uses the first available view metric independently per channel', () => {
    const analytics = {
      kpis: [],
      byChannel: [
        { kpis: [{ metric: 'video_views', total: 20 }] },
        { kpis: [{ metric: 'post_impressions', total: 30 }] },
        { kpis: [{ metric: 'likes', total: 99 }] },
      ],
      derived: { engagementRate: null },
    };
    const [goal] = computeGoalProgress(
      [{ metric: 'impressions', target: 100 }],
      engagement,
      {},
      0,
      0,
      analytics,
    );
    expect(goal.current).toBe(50);
  });

  it('zeroes every metric before the campaign starts', () => {
    const goals = [
      'impressions', 'reach', 'likes', 'comments', 'shares', 'saves',
      'clicks', 'followers', 'engagement_rate', 'video_views', 'posts',
    ].map((metric) => ({ metric, target: 100 }));
    const analytics = {
      kpis: [{ metric: 'reach', total: 300 }],
      byChannel: [{ kpis: [{ metric: 'views', total: 400 }] }],
      derived: { engagementRate: 0.125 },
    };

    expect(computeGoalProgress(
      goals,
      engagement,
      { PUBLISHED: 100 },
      42,
      8,
      analytics,
      7,
      false,
    )).toEqual(goals.map((goal) => ({ ...goal, current: 0, pct: 0 })));
  });
});

describe('resolveCampaignGoalWindow', () => {
  const now = dayjs('2026-06-15T12:00:00.000Z');

  it('uses the complete campaign dates', () => {
    const { from, to } = resolveCampaignGoalWindow(
      new Date('2026-06-01T00:00:00.000Z'),
      new Date('2026-06-10T00:00:00.000Z'),
      now,
    );
    expect(from.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-06-10T23:59:59.999Z');
  });

  it('caps progress at today and supplies the 90-day fallback', () => {
    const { from, to } = resolveCampaignGoalWindow(
      null,
      new Date('2026-12-31T00:00:00.000Z'),
      now,
    );
    expect(from.toISOString()).toBe('2026-03-17T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-06-15T23:59:59.999Z');
  });

  it('keeps the full campaign span for goal counts', () => {
    // Click, published-post and follower goals are single aggregates, not
    // per-day work, so the window must stay the whole campaign. Only the
    // per-day overview aggregation is bounded (in AnalyticsOverviewService).
    const { from, to } = resolveCampaignGoalWindow(
      new Date('1900-01-01T00:00:00.000Z'),
      null,
      now,
    );
    expect(to.toISOString()).toBe('2026-06-15T23:59:59.999Z');
    expect(from.toISOString()).toBe('1900-01-01T00:00:00.000Z');
  });

  it.each([
    new Date('2026-07-31T00:00:00.000Z'),
    null,
  ])('returns no window before a future campaign starts (end: %s)', (endDate) => {
    expect(resolveCampaignGoalWindow(
      new Date('2026-07-01T00:00:00.000Z'),
      endDate,
      now,
    )).toBeNull();
  });
});
