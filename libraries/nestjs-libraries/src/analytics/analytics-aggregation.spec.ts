import { describe, it, expect, afterEach } from 'vitest';
import dayjs from 'dayjs';
import {
  aggregatePostSnapshotTotal,
  buildPostSnapshotSeries,
  computeStockGrowth,
  getRetentionDays,
  tagSeriesGranularity,
  PostSnapshotLike,
} from './analytics-aggregation';
import type { SnapshotLike } from './analytics.types';

// Helper: build ascending daily post-snapshot rows for one post/metric from a
// start date, one level per day.
function rowsFor(
  postId: string,
  metric: string,
  start: string,
  levels: number[],
  integrationId = 'int1'
): PostSnapshotLike[] {
  const base = new Date(`${start}T00:00:00.000Z`).getTime();
  return levels.map((value, i) => ({
    postId,
    integrationId,
    metric,
    value,
    date: new Date(base + i * 86400000),
  }));
}

describe('aggregatePostSnapshotTotal (level semantics)', () => {
  it('(a) one post, cumulative levels minus baseline', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 150, 150, 220]);
    const baselines = new Map([['p1', 90]]);
    expect(aggregatePostSnapshotTotal(rows, baselines, 'likes')).toBe(130);
  });

  it('(b) two posts summed', () => {
    const rows = [
      ...rowsFor('p1', 'likes', '2026-01-01', [100, 150, 220]),
      ...rowsFor('p2', 'likes', '2026-01-01', [50, 60, 90]),
    ];
    const baselines = new Map([
      ['p1', 90],
      ['p2', 50],
    ]);
    // p1: 220-90=130 ; p2: 90-50=40 ; total 170
    expect(aggregatePostSnapshotTotal(rows, baselines, 'likes')).toBe(170);
  });

  it('(c) no baseline row ⇒ baseline 0 ⇒ total = last level', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 150, 220]);
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'likes')).toBe(220);
  });

  it('(d) percent metric ⇒ average of per-post last levels, never summed', () => {
    const rows = [
      ...rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9, 0.97]),
      ...rowsFor('p2', 'upvote_ratio', '2026-01-01', [0.8, 0.83]),
    ];
    // average of lasts (0.97, 0.83) = 0.90 — never 1.80
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'upvote_ratio')).toBeCloseTo(
      0.9,
      10
    );
  });

  it('(d2) single-post percent ⇒ last level', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9, 0.97]);
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'upvote_ratio')).toBe(0.97);
  });

  it('(e) dipping level ⇒ total = last − baseline (clamped ≥ 0)', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 80]);
    // last 80 − baseline 0 = 80 (not the 100 peak)
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'likes')).toBe(80);
  });

  it('(e2) baseline above last level clamps the total to 0', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 80]);
    const baselines = new Map([['p1', 200]]);
    expect(aggregatePostSnapshotTotal(rows, baselines, 'likes')).toBe(0);
  });
});

describe('computeStockGrowth', () => {
  const followerRow = (
    integrationId: string,
    date: string,
    value: number,
  ): SnapshotLike => ({
    integrationId,
    metric: 'followers',
    value,
    date: new Date(`${date}T00:00:00.000Z`),
  });

  it('subtracts pre-window baselines and sums multiple channels', () => {
    const rows = [
      followerRow('i1', '2026-01-02', 110),
      followerRow('i1', '2026-01-05', 150),
      followerRow('i2', '2026-01-03', 45),
      followerRow('i2', '2026-01-06', 65),
    ];
    const baselines = new Map([
      ['i1', 100],
      ['i2', 40],
    ]);
    expect(computeStockGrowth(rows, baselines, ['i1', 'i2'])).toBe(75);
  });

  it('uses the first observed in-window level when no baseline exists', () => {
    const rows = [
      followerRow('i1', '2026-01-02', 110),
      followerRow('i1', '2026-01-05', 150),
    ];
    expect(computeStockGrowth(rows, new Map(), ['i1'])).toBe(40);
  });

  it('clamps aggregate losses and ignores channels without observations', () => {
    const rows = [followerRow('i1', '2026-01-02', 90)];
    const baselines = new Map([
      ['i1', 100],
      ['i2', 50],
    ]);
    expect(computeStockGrowth(rows, baselines, ['i1', 'i2'])).toBe(0);
    expect(computeStockGrowth([], new Map(), ['i1'])).toBe(0);
  });
});

describe('buildPostSnapshotSeries (per-day deltas of levels)', () => {
  const toArr = (m: Record<string, number>) => Object.values(m);

  it('(a) per-day deltas, first day off the baseline', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 150, 150, 220]);
    const baselines = new Map([['p1', 90]]);
    const series = buildPostSnapshotSeries(
      rows,
      baselines,
      'likes',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-04T00:00:00.000Z')
    );
    expect(toArr(series)).toEqual([10, 50, 0, 70]);
  });

  it('(e) day-2 delta clamps when the level dips', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 80]);
    const series = buildPostSnapshotSeries(
      rows,
      new Map(),
      'likes',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    expect(toArr(series)).toEqual([100, 0]);
  });

  it('(d) percent series = per-day average of carried levels', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9, 0.97]);
    const series = buildPostSnapshotSeries(
      rows,
      new Map(),
      'upvote_ratio',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    expect(toArr(series)).toEqual([0.9, 0.97]);
  });

  it('(b) two posts summed per day', () => {
    const rows = [
      ...rowsFor('p1', 'likes', '2026-01-01', [100, 150]),
      ...rowsFor('p2', 'likes', '2026-01-01', [10, 40]),
    ];
    const baselines = new Map([
      ['p1', 90],
      ['p2', 0],
    ]);
    const series = buildPostSnapshotSeries(
      rows,
      baselines,
      'likes',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    // day1: (100-90)+(10-0)=20 ; day2: (150-100)+(40-10)=80
    expect(toArr(series)).toEqual([20, 80]);
  });

  it('carries the previous level across gap days (delta 0, not a re-drop)', () => {
    // levels on day1 and day3, day2 missing
    const rows: PostSnapshotLike[] = [
      { postId: 'p1', integrationId: 'int1', metric: 'likes', value: 100, date: new Date('2026-01-01T00:00:00.000Z') },
      { postId: 'p1', integrationId: 'int1', metric: 'likes', value: 130, date: new Date('2026-01-03T00:00:00.000Z') },
    ];
    const series = buildPostSnapshotSeries(
      rows,
      new Map(),
      'likes',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-03T00:00:00.000Z')
    );
    // day1: 100-0=100 ; day2: gap → 0 ; day3: 130-100=30
    expect(toArr(series)).toEqual([100, 0, 30]);
  });
});

describe('getRetentionDays', () => {
  afterEach(() => {
    delete process.env.ANALYTICS_POST_RETENTION_DAYS;
  });

  it('preserves fractional days instead of flooring them to zero', () => {
    process.env.ANALYTICS_POST_RETENTION_DAYS = '0.5';
    expect(getRetentionDays('ANALYTICS_POST_RETENTION_DAYS', 90)).toBe(0.5);
  });

  it('preserves fractional days above one day', () => {
    process.env.ANALYTICS_POST_RETENTION_DAYS = '1.5';
    expect(getRetentionDays('ANALYTICS_POST_RETENTION_DAYS', 90)).toBe(1.5);
  });

  it('falls back when a positive value is too small to form a cutoff', () => {
    process.env.ANALYTICS_POST_RETENTION_DAYS = '0.000000001';
    expect(getRetentionDays('ANALYTICS_POST_RETENTION_DAYS', 90)).toBe(90);
  });
});

describe('tagSeriesGranularity', () => {
  afterEach(() => {
    delete process.env.ANALYTICS_POST_RETENTION_DAYS;
  });

  it('labels points inside a fractional retention window as daily', () => {
    process.env.ANALYTICS_POST_RETENTION_DAYS = '0.5';
    const now = dayjs('2026-12-11T09:00:00');
    const series = [
      { date: now.subtract(11, 'hour').toISOString(), value: 1 },
      { date: now.subtract(34, 'hour').toISOString(), value: 2 },
    ];

    expect(
      tagSeriesGranularity(series, now).map((point) => point.granularity)
    ).toEqual(['daily', 'weekly']);
  });
});
