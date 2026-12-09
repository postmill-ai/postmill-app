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

  it('does not return an inverted range', () => {
    const { from, to } = resolveCampaignGoalWindow(
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-06-01T00:00:00.000Z'),
      now,
    );
    expect(from.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-06-01T23:59:59.999Z');
  });
});
