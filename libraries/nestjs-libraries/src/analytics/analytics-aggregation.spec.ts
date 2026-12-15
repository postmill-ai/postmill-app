import { describe, it, expect } from 'vitest';
import {
  aggregatePostSnapshotTotal,
  aggregateSnapshots,
  buildFilledDayMap,
  buildPostPercentDayLevels,
  buildPostSnapshotSeries,
  buildSeries,
  buildSparkline,
  computeStockGrowth,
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

describe('buildPostPercentDayLevels (percent day drill)', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

  it('(a) two-post example: day 2 drills into the chart point 0.7', () => {
    // Post A has 0.9 on day 1 only; post B has 0.5 on day 2 only. The chart
    // carries A at 0.9 on day 2, so the drill must average 0.9 and 0.5.
    const rows: PostSnapshotLike[] = [
      ...rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9]),
      ...rowsFor('p2', 'upvote_ratio', '2026-01-02', [0.5]),
    ];
    const levels = buildPostPercentDayLevels(
      rows,
      new Map(),
      'upvote_ratio',
      day('2026-01-02')
    );
    const avg = levels.reduce((a, b) => a + b.value, 0) / levels.length;
    expect(avg).toBeCloseTo(0.7, 10);
  });

  it('(b) a day with no rows equals the carried mean', () => {
    const rows = [
      ...rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9]),
      ...rowsFor('p2', 'upvote_ratio', '2026-01-01', [0.5]),
    ];
    const levels = buildPostPercentDayLevels(
      rows,
      new Map(),
      'upvote_ratio',
      day('2026-01-02')
    );
    expect(levels).toHaveLength(2);
    expect(levels.reduce((a, b) => a + b.value, 0) / levels.length).toBeCloseTo(
      0.7,
      10
    );
  });

  it('(c) first-window day after the baseline fix equals the carried pre-window value', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-02', [0.95]);
    const levels = buildPostPercentDayLevels(
      rows,
      new Map([['p1', 0.9]]),
      'upvote_ratio',
      day('2026-01-01')
    );
    expect(levels).toEqual([
      { postId: 'p1', integrationId: 'int1', value: 0.9 },
    ]);
  });

  it('(d) omits a post with neither an on-or-before-day row nor a baseline', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-02', [0.95]);
    expect(
      buildPostPercentDayLevels(rows, new Map(), 'upvote_ratio', day('2026-01-01'))
    ).toEqual([]);
  });

  it('(e) preserves each post’s integration for the per-channel drill', () => {
    const rows = [
      ...rowsFor('p1', 'upvote_ratio', '2026-01-01', [0.9], 'int1'),
      ...rowsFor('p2', 'upvote_ratio', '2026-01-01', [0.5], 'int2'),
    ];
    const levels = buildPostPercentDayLevels(
      rows,
      new Map(),
      'upvote_ratio',
      day('2026-01-01')
    );
    expect(levels).toEqual([
      { postId: 'p1', integrationId: 'int1', value: 0.9 },
      { postId: 'p2', integrationId: 'int2', value: 0.5 },
    ]);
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

describe('buildFilledDayMap (percent semantics)', () => {
  const row = (
    integrationId: string,
    metric: string,
    value: number,
    date: string
  ) => ({ integrationId, metric, value, date: new Date(date) });

  // buildFilledDayMap keys days in local time. Use local wall-clock dates so
  // these cases pass in every timezone, not just UTC.
  const jan1 = new Date(2026, 0, 1);
  const jan2 = new Date(2026, 0, 2);
  const jan1Noon = '2026-01-01T12:00:00';
  const jan2Noon = '2026-01-02T12:00:00';

  it('averages flow percentages per day instead of summing them', () => {
    const rows = [
      row('i1', 'avg_view_percentage', 50, jan1Noon),
      row('i2', 'avg_view_percentage', 70, jan1Noon),
    ];
    const dayMap = buildFilledDayMap(
      rows,
      'avg_view_percentage',
      jan1,
      jan1,
      'flow',
      0
    );
    expect(dayMap['2026-01-01']).toBe(60);
  });

  it('keeps flow count metrics additive', () => {
    const rows = [
      row('i1', 'impressions', 50, jan1Noon),
      row('i2', 'impressions', 70, jan1Noon),
    ];
    const dayMap = buildFilledDayMap(
      rows,
      'impressions',
      jan1,
      jan1,
      'flow',
      0
    );
    expect(dayMap['2026-01-01']).toBe(120);
  });

  it('averages the carried levels of stock percentages per day', () => {
    const rows = [
      row('i1', 'upvote_ratio', 0.8, jan1Noon),
      row('i2', 'upvote_ratio', 0.6, jan1Noon),
      row('i1', 'upvote_ratio', 0.9, jan2Noon),
    ];
    const dayMap = buildFilledDayMap(
      rows,
      'upvote_ratio',
      jan1,
      jan2,
      'stock',
      0
    );
    // day 1: avg(0.8, 0.6) ; day 2: avg(0.9, 0.6 carried for i2)
    expect(dayMap['2026-01-01']).toBeCloseTo(0.7, 10);
    expect(dayMap['2026-01-02']).toBeCloseTo(0.75, 10);
  });

  it('keeps stock count metrics additive across channels', () => {
    const rows = [
      row('i1', 'followers', 1000, jan1Noon),
      row('i2', 'followers', 500, jan1Noon),
    ];
    const dayMap = buildFilledDayMap(
      rows,
      'followers',
      jan1,
      jan1,
      'stock',
      0
    );
    expect(dayMap['2026-01-01']).toBe(1500);
  });

  it('feeds the averaging into sparklines and series', () => {
    const rows = [
      row('i1', 'avg_view_percentage', 50, jan1Noon),
      row('i2', 'avg_view_percentage', 70, jan1Noon),
    ];
    expect(buildSparkline(rows, 'avg_view_percentage', jan1, jan1)).toEqual([
      { date: '2026-01-01', value: 60 },
    ]);
    expect(buildSeries(rows, jan1, jan1).avg_view_percentage).toEqual([
      { date: '2026-01-01', value: 60 },
    ]);
  });

  it('matches the KPI total for the multi-channel percent example', () => {
    const rows = [
      row('i1', 'avg_view_percentage', 50, jan1Noon),
      row('i2', 'avg_view_percentage', 70, jan1Noon),
    ];
    expect(aggregateSnapshots(rows, 'avg_view_percentage')).toBe(60);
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

  it('(d2) seeds percent levels from the pre-window baseline on gap days', () => {
    // Pre-window upvote_ratio 0.90, no first-day row, 0.95 on day two — the
    // series must carry 0.90 instead of reporting a false 0.
    const rows: PostSnapshotLike[] = [
      {
        postId: 'p1',
        integrationId: 'int1',
        metric: 'upvote_ratio',
        value: 0.95,
        date: new Date('2026-01-02T00:00:00.000Z'),
      },
    ];
    const series = buildPostSnapshotSeries(
      rows,
      new Map([['p1', 0.9]]),
      'upvote_ratio',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    expect(toArr(series)).toEqual([0.9, 0.95]);
  });

  it('(d3) averages baseline-seeded and in-window levels per day', () => {
    const rows: PostSnapshotLike[] = [
      // p1 has no first-day row, so day one is its 0.90 baseline.
      {
        postId: 'p1',
        integrationId: 'int1',
        metric: 'upvote_ratio',
        value: 0.95,
        date: new Date('2026-01-02T00:00:00.000Z'),
      },
      ...rowsFor('p2', 'upvote_ratio', '2026-01-01', [0.8, 0.7]),
    ];
    const series = buildPostSnapshotSeries(
      rows,
      new Map([
        ['p1', 0.9],
        ['p2', 0.75],
      ]),
      'upvote_ratio',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    // day1: avg(0.90 seeded, 0.80 in-window) ; day2: avg(0.95, 0.70)
    expect(toArr(series)[0]).toBeCloseTo(0.85, 10);
    expect(toArr(series)[1]).toBeCloseTo(0.825, 10);
  });

  it('(d4) leaves posts without a baseline out until their first snapshot', () => {
    const rows: PostSnapshotLike[] = [
      {
        postId: 'p1',
        integrationId: 'int1',
        metric: 'upvote_ratio',
        value: 0.95,
        date: new Date('2026-01-02T00:00:00.000Z'),
      },
      // p2 has no pre-window snapshot, so it must not fabricate a level.
      {
        postId: 'p2',
        integrationId: 'int1',
        metric: 'upvote_ratio',
        value: 0.7,
        date: new Date('2026-01-02T00:00:00.000Z'),
      },
    ];
    const series = buildPostSnapshotSeries(
      rows,
      new Map([['p1', 0.9]]),
      'upvote_ratio',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    // day1: only p1's baseline ; day2: avg(0.95, 0.70)
    expect(toArr(series)[0]).toBeCloseTo(0.9, 10);
    expect(toArr(series)[1]).toBeCloseTo(0.825, 10);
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
