import { describe, expect, it } from 'vitest';
import dayjs from 'dayjs';
import { buildMetricGroups, isMetricGroup } from './analytics-groups';
import { aggregateSnapshots, buildFilledDayMap } from './analytics-aggregation';
import { SnapshotLike } from './analytics.types';

const fromDate = dayjs('2026-01-02').startOf('day').toDate();
const toDate = dayjs('2026-01-03').endOf('day').toDate();
const previousFromDate = dayjs('2025-12-31').startOf('day').toDate();
const previousToDate = dayjs('2026-01-01').endOf('day').toDate();
const d = (value: string) => dayjs(value).toDate();
// Snapshot rows are `@db.Date` — Prisma returns UTC midnight, and the writers
// stamp provider dates as UTC days — so fixture snapshot dates must be UTC
// midnights. `d` stays for real instants such as post `publishDate`.
const snapDay = (value: string) => new Date(`${value}T00:00:00.000Z`);
const integrations = [
  { id: 'i1', name: 'Instagram', providerIdentifier: 'instagram', picture: null },
  { id: 'i2', name: 'X', providerIdentifier: 'x', picture: null },
];

function build(overrides: Partial<Parameters<typeof buildMetricGroups>[0]> = {}) {
  const snapshots = overrides.snapshots || [];
  const previousSnapshots = overrides.previousSnapshots || [];
  const compare = overrides.compare ?? false;
  return buildMetricGroups({
    snapshots,
    previousSnapshots,
    integrations,
    compare,
    fromDate,
    toDate,
    previousFromDate,
    previousToDate,
    followerBaselines: {},
    previousFollowerBaselines: {},
    publishedPosts: [],
    previousPublishedPosts: [],
    totalOf: (rows, metric) => aggregateSnapshots(rows, metric),
    seriesOf: (rows, metric, previous) => {
      const start = previous ? previousFromDate : fromDate;
      const end = previous ? previousToDate : toDate;
      return Object.entries(
        buildFilledDayMap(rows, metric, start, end, 'flow', previous ? 2 : 0)
      ).map(([date, value]) => ({ date, value }));
    },
    ...overrides,
  });
}

describe('analytics metric groups', () => {
  it('keeps all six primary groups and distinguishes a reported zero from unreported', () => {
    const groups = build({
      snapshots: [
        { integrationId: 'i1', metric: 'views', value: 10, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'video_views', value: 5, date: snapDay('2026-01-03') },
        { integrationId: 'i2', metric: 'reach', value: 0, date: snapDay('2026-01-02') },
      ],
    });
    expect(groups.filter((group) => group.primary)).toHaveLength(6);
    const views = groups.find((group) => group.metric === 'group:views')!;
    expect(views.total).toBe(15);
    expect(views.byChannel[0].reported).toBe(true);
    expect(views.byChannel[1].reported).toBe(false);
    const reach = groups.find((group) => group.metric === 'group:reach')!;
    expect(reach.total).toBe(0);
    expect(reach.byChannel[1].reported).toBe(true);
  });

  it('combines general names without changing stored source keys', () => {
    const groups = build({
      snapshots: [
        { integrationId: 'i1', metric: 'comments', value: 2, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'replies', value: 3, date: snapDay('2026-01-02') },
        { integrationId: 'i2', metric: 'shares', value: 4, date: snapDay('2026-01-02') },
        { integrationId: 'i2', metric: 'retweets', value: 5, date: snapDay('2026-01-02') },
        { integrationId: 'i2', metric: 'reposts', value: 6, date: snapDay('2026-01-02') },
      ],
    });
    expect(groups.find((group) => group.metric === 'group:comments')).toMatchObject({
      total: 5,
      sources: ['comments', 'replies'],
    });
    expect(groups.find((group) => group.metric === 'group:shares')!.total).toBe(15);
  });

  it('aligns grouped previous-period daily values to current chart dates', () => {
    const groups = build({
      compare: true,
      snapshots: [
        { integrationId: 'i1', metric: 'views', value: 4, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'views', value: 6, date: snapDay('2026-01-03') },
      ],
      previousSnapshots: [
        { integrationId: 'i1', metric: 'views', value: 2, date: snapDay('2025-12-31') },
        { integrationId: 'i1', metric: 'views', value: 3, date: snapDay('2026-01-01') },
      ],
    });
    const views = groups.find((group) => group.metric === 'group:views')!;
    expect(views.previousTotal).toBe(5);
    expect(views.series.map((point) => point.previousValue)).toEqual([2, 3]);
  });

  it('computes follower stock deltas and signed subscriber flows by day', () => {
    const groups = build({
      snapshots: [
        { integrationId: 'i1', metric: 'followers', value: 110, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'followers', value: 120, date: snapDay('2026-01-03') },
        { integrationId: 'i1', metric: 'subscribers_gained', value: 2, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'subscribers_lost', value: 1, date: snapDay('2026-01-03') },
      ],
      followerBaselines: { i1: 100 },
    });
    const followers = groups.find((group) => group.metric === 'group:followers_gained')!;
    expect(followers.total).toBe(21);
    expect(followers.series.map((point) => point.value)).toEqual([12, 9]);
    expect(followers.byChannel[1].reported).toBe(false);
  });

  it('uses the earliest in-window follower level when no baseline exists', () => {
    const groups = build({
      compare: true,
      snapshots: [
        { integrationId: 'i1', metric: 'followers', value: 100, date: snapDay('2026-01-02') },
        { integrationId: 'i1', metric: 'followers', value: 150, date: snapDay('2026-01-03') },
      ],
      previousSnapshots: [
        { integrationId: 'i1', metric: 'followers', value: 200, date: snapDay('2025-12-31') },
        { integrationId: 'i1', metric: 'followers', value: 220, date: snapDay('2026-01-01') },
      ],
    });
    const followers = groups.find((group) => group.metric === 'group:followers_gained')!;
    expect(followers.total).toBe(50);
    expect(followers.previousTotal).toBe(20);
    expect(followers.series.map((point) => [point.value, point.previousValue])).toEqual([
      [0, 0],
      [50, 20],
    ]);
    expect(followers.byChannel[0].reported).toBe(true);
  });

  it('counts published activity in current and previous periods', () => {
    const groups = build({
      compare: true,
      publishedPosts: [
        { integrationId: 'i1', publishDate: d('2026-01-02T10:00:00Z') },
        { integrationId: 'i1', publishDate: d('2026-01-03T10:00:00Z') },
      ],
      previousPublishedPosts: [
        { integrationId: 'i2', publishDate: d('2025-12-31T10:00:00Z') },
      ],
    });
    const posts = groups.find((group) => group.metric === 'group:posts_published')!;
    expect(posts.total).toBe(2);
    expect(posts.previousTotal).toBe(1);
    expect(posts.percentageChange).toBe(100);
    expect(posts.series.map((point) => [point.value, point.previousValue])).toEqual([
      [1, 1],
      [1, 0],
    ]);
    expect(posts.byChannel.every((channel) => channel.reported)).toBe(true);
  });
});

describe('isMetricGroup', () => {
  it('accepts only registered group ids', () => {
    expect(isMetricGroup('group:views')).toBe(true);
    expect(isMetricGroup('group:followers_gained')).toBe(true);
    expect(isMetricGroup('views')).toBe(false);
    expect(isMetricGroup('group:unknown')).toBe(false);
    expect(isMetricGroup('group:')).toBe(false);
  });

  it('rejects non-string query values such as a repeated ?metric param', () => {
    expect(isMetricGroup(['group:followers', 'group:views'])).toBe(false);
    expect(isMetricGroup(undefined)).toBe(false);
    expect(isMetricGroup(null)).toBe(false);
    expect(isMetricGroup(42)).toBe(false);
  });
});
