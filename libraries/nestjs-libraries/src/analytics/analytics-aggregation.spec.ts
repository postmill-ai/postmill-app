import { describe, it, expect, afterEach, vi } from 'vitest';
import dayjs from 'dayjs';
import {
  aggregatePostSnapshotTotal,
  aggregateSnapshots,
  buildFilledDayMap,
  buildPostPercentDayLevels,
  buildPostSnapshotSeries,
  buildSeries,
  buildSparkline,
  computeStockGrowth,
  getRetentionDays,
  tagSeriesGranularity,
  PostSnapshotLike,
  rankPostSnapshotContributions,
} from './analytics-aggregation';
import type { SnapshotLike } from './analytics.types';

// Window boundaries are local calendar days in production (services call
// `dayjs(date).startOf('day')`), while snapshot rows are UTC days (`@db.Date`).
function localDay(day: string) {
  return dayjs(day).startOf('day').toDate();
}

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
      ...rowsFor('p1', 'upvote_ratio', '2026-01-01', [90, 97]),
      ...rowsFor('p2', 'upvote_ratio', '2026-01-01', [80, 83]),
    ];
    // average of lasts (97, 83) = 90 — never 180
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'upvote_ratio')).toBeCloseTo(
      90,
      10
    );
  });

  it('(d2) single-post percent ⇒ last level', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-01', [90, 97]);
    expect(aggregatePostSnapshotTotal(rows, new Map(), 'upvote_ratio')).toBe(97);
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

describe('rankPostSnapshotContributions (weekly top post)', () => {
  it('ranks a new post by in-week growth ahead of an older high-lifetime post', () => {
    // Old post: 1,000 → 1,001 this week (1 contribution). New post: 0 → 500.
    const rows = [
      ...rowsFor('p-old', 'impressions', '2026-01-01', [1000, 1001]),
      ...rowsFor('p-new', 'impressions', '2026-01-01', [0, 500]),
    ];
    const baselines = new Map([['p-old', 1000]]);

    const ranked = rankPostSnapshotContributions(rows, baselines, 'impressions');

    expect(ranked.map((r) => r.postId)).toEqual(['p-new', 'p-old']);
    expect(ranked.map((r) => r.value)).toEqual([500, 1]);
    expect(ranked[0].row.value).toBe(500); // latest row travels with the result
  });

  it('dedups daily snapshots to the post’s latest level in the window', () => {
    const rows = [
      ...rowsFor('p1', 'likes', '2026-01-01', [10, 20, 30]),
      ...rowsFor('p2', 'likes', '2026-01-01', [100, 105]),
    ];
    const ranked = rankPostSnapshotContributions(
      rows,
      new Map([['p1', 5]]),
      'likes'
    );

    expect(ranked).toHaveLength(2);
    expect(ranked.find((r) => r.postId === 'p1')).toMatchObject({ value: 25 });
    expect(ranked.find((r) => r.postId === 'p2')).toMatchObject({ value: 105 });
  });

  it('clamps a dipping level to zero and breaks ties by postId', () => {
    const rows = [
      ...rowsFor('p-b', 'likes', '2026-01-01', [50]),
      ...rowsFor('p-a', 'likes', '2026-01-01', [60]),
    ];
    const ranked = rankPostSnapshotContributions(
      rows,
      new Map([
        ['p-a', 100],
        ['p-b', 50],
      ]),
      'likes'
    );

    expect(ranked.map((r) => [r.postId, r.value])).toEqual([
      ['p-a', 0],
      ['p-b', 0],
    ]);
  });

  it('ranks percent metrics by last level, never by a meaningless delta', () => {
    const rows = [
      ...rowsFor('p1', 'pin_click_rate', '2026-01-01', [0.2, 0.25]),
      ...rowsFor('p2', 'pin_click_rate', '2026-01-01', [0.4, 0.35]),
    ];
    const ranked = rankPostSnapshotContributions(
      rows,
      new Map([
        ['p1', 0.99],
        ['p2', 0.99],
      ]),
      'pin_click_rate'
    );

    expect(ranked.map((r) => [r.postId, r.value])).toEqual([
      ['p2', 0.35],
      ['p1', 0.25],
    ]);
  });
});

describe('buildPostSnapshotSeries (per-day signed deltas of levels)', () => {
  const toArr = (m: Record<string, number>) => Object.values(m);

  it('(a) per-day deltas, first day off the baseline', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 150, 150, 220]);
    const baselines = new Map([['p1', 90]]);
    const series = buildPostSnapshotSeries(
      rows,
      baselines,
      'likes',
      localDay('2026-01-01'),
      localDay('2026-01-04')
    );
    expect(toArr(series)).toEqual([10, 50, 0, 70]);
  });

  it('(e) day-2 delta is negative when the level dips', () => {
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 80]);
    const series = buildPostSnapshotSeries(
      rows,
      new Map(),
      'likes',
      localDay('2026-01-01'),
      localDay('2026-01-02')
    );
    expect(toArr(series)).toEqual([100, -20]);
  });

  it('(f) dip and recovery deltas sum to the net window KPI', () => {
    // Acceptance example: baseline 90, daily levels 100, 80, 100.
    // KPI = 100 − 90 = 10. Signed daily deltas are 10, −20, 20 → sum 10.
    const rows = rowsFor('p1', 'likes', '2026-01-01', [100, 80, 100]);
    const baselines = new Map([['p1', 90]]);
    const series = buildPostSnapshotSeries(
      rows,
      baselines,
      'likes',
      localDay('2026-01-01'),
      localDay('2026-01-03')
    );
    const points = toArr(series);
    expect(points).toEqual([10, -20, 20]);
    expect(points.reduce((a, b) => a + b, 0)).toBe(
      aggregatePostSnapshotTotal(rows, baselines, 'likes')
    );
  });

  it('(d) percent series = per-day average of carried levels', () => {
    const rows = rowsFor('p1', 'upvote_ratio', '2026-01-01', [90, 97]);
    const series = buildPostSnapshotSeries(
      rows,
      new Map(),
      'upvote_ratio',
      localDay('2026-01-01'),
      localDay('2026-01-02')
    );
    expect(toArr(series)).toEqual([90, 97]);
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
      localDay('2026-01-01'),
      localDay('2026-01-02')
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
      localDay('2026-01-01'),
      localDay('2026-01-02')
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
      localDay('2026-01-01'),
      localDay('2026-01-02')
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
      localDay('2026-01-01'),
      localDay('2026-01-02')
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
      localDay('2026-01-01'),
      localDay('2026-01-03')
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

  it('uses a UTC-day cutoff when tagging on a non-UTC host', async () => {
    // 2026-11-01 23:30 America/Los_Angeles (PST, after the fall-back).
    const now = new Date('2026-11-02T07:30:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const cutoffDay = dayjs.utc(now).subtract(90 * 24, 'hour').startOf('day');
      const series = [
        { date: cutoffDay.toISOString(), value: 1 },
        { date: cutoffDay.subtract(1, 'day').toISOString(), value: 2 },
      ];

      expect(
        tagSeriesGranularity(series).map((point) => point.granularity)
      ).toEqual(['daily', 'weekly']);
    } finally {
      vi.useRealTimers();
    }
  });
});
