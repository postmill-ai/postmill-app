import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  AnalyticsMetricGroup,
  AnalyticsMetricGroupChannel,
  MetricSeries,
  SnapshotLike,
} from './analytics.types';
import { computePercentageChange } from './analytics-aggregation';

dayjs.extend(utc);

export interface PublishedPostActivity {
  integrationId: string;
  publishDate: Date;
}

interface GroupSource {
  metric: string;
  weight?: number;
}

interface GroupDefinition {
  id: string;
  label: string;
  definition: string;
  primary: boolean;
  sources: GroupSource[];
  special?: 'followers-gained' | 'posts-published';
}

const GROUPS: GroupDefinition[] = [
  {
    id: 'followers_gained',
    label: 'Followers gained',
    definition: 'Net follower growth across the selected channels.',
    primary: true,
    special: 'followers-gained',
    sources: [
      { metric: 'followers' },
      { metric: 'subscribers_gained' },
      { metric: 'organic_followers' },
      { metric: 'paid_followers' },
      { metric: 'subscribers_lost', weight: -1 },
    ],
  },
  {
    id: 'views',
    label: 'Views',
    definition: 'Video and content views reported by the selected channels.',
    primary: true,
    sources: [{ metric: 'views' }, { metric: 'video_views' }],
  },
  {
    id: 'reach',
    label: 'Reach',
    definition: 'Unique accounts reached, where the platform reports it.',
    primary: true,
    sources: [{ metric: 'reach' }, { metric: 'unique_impressions' }],
  },
  {
    id: 'engagement',
    label: 'Engagement',
    definition: 'Engagements reported directly by the selected platforms.',
    primary: true,
    sources: [{ metric: 'engagement' }],
  },
  {
    id: 'link_clicks',
    label: 'Link clicks',
    definition: 'Clicks on links reported by the selected platforms.',
    primary: true,
    sources: [
      { metric: 'clicks' },
      { metric: 'website_clicks' },
      { metric: 'outbound_clicks' },
      { metric: 'pin_clicks' },
    ],
  },
  {
    id: 'posts_published',
    label: 'Posts published',
    definition: 'Posts published during the selected period.',
    primary: true,
    special: 'posts-published',
    sources: [],
  },
  {
    id: 'comments',
    label: 'Comments',
    definition: 'Comments and replies across the selected platforms.',
    primary: false,
    sources: [{ metric: 'comments' }, { metric: 'replies' }],
  },
  {
    id: 'shares',
    label: 'Shares',
    definition: 'Shares, reposts, and retweets across the selected platforms.',
    primary: false,
    sources: [{ metric: 'shares' }, { metric: 'reposts' }, { metric: 'retweets' }],
  },
  {
    id: 'likes',
    label: 'Likes',
    definition: 'Likes, reactions, and favorites across the selected platforms.',
    primary: false,
    sources: [{ metric: 'likes' }, { metric: 'reactions' }, { metric: 'favorites' }],
  },
  {
    id: 'saves',
    label: 'Saves',
    definition: 'Saves and bookmarks across the selected platforms.',
    primary: false,
    sources: [{ metric: 'saves' }, { metric: 'bookmarks' }],
  },
  {
    id: 'impressions',
    label: 'Impressions',
    definition: 'Content impressions reported by the selected platforms.',
    primary: false,
    sources: [{ metric: 'impressions' }, { metric: 'post_impressions' }],
  },
];

export const metricGroupId = (id: string) => `group:${id}`;
export const isMetricGroup = (metric: unknown): metric is string =>
  typeof metric === 'string' &&
  metric.startsWith('group:') &&
  GROUPS.some((g) => g.id === metric.slice(6));

const dateKey = (date: Date) => dayjs(date).format('YYYY-MM-DD');
const utcDateKey = (date: Date) => dayjs.utc(date).format('YYYY-MM-DD');

function dateKeys(from: Date, to: Date, useUtcDays = false) {
  const keys: string[] = [];
  let cursor = useUtcDays ? dayjs.utc(from) : dayjs(from);
  const end = useUtcDays ? dayjs.utc(to) : dayjs(to);
  while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
    keys.push(cursor.format('YYYY-MM-DD'));
    cursor = cursor.add(1, 'day');
  }
  return keys;
}

function latestFollower(rows: SnapshotLike[], integrationId: string) {
  return rows
    .filter((row) => row.integrationId === integrationId && row.metric === 'followers')
    .sort((a, b) => a.date.getTime() - b.date.getTime())
    .at(-1)?.value;
}

function earliestFollower(rows: SnapshotLike[], integrationId: string) {
  return rows
    .filter((row) => row.integrationId === integrationId && row.metric === 'followers')
    .sort((a, b) => a.date.getTime() - b.date.getTime())
    .at(0)?.value;
}

function followerDeltaSeries(
  rows: SnapshotLike[],
  integrationId: string,
  baseline: number | undefined,
  keys: string[],
  useUtcDays = false,
) {
  const values = Object.fromEntries(keys.map((key) => [key, 0]));
  if (baseline === undefined) return values;
  const keyOf = useUtcDays ? utcDateKey : dateKey;
  const stock = new Map(
    rows
      .filter((row) => row.integrationId === integrationId && row.metric === 'followers')
      .map((row) => [keyOf(row.date), row.value])
  );
  let previous = baseline;
  for (const key of keys) {
    const current = stock.get(key);
    if (current === undefined) continue;
    values[key] = current - previous;
    previous = current;
  }
  return values;
}

interface BuildGroupsInput {
  snapshots: SnapshotLike[];
  previousSnapshots: SnapshotLike[];
  integrations: {
    id: string;
    name: string;
    providerIdentifier: string;
    picture: string | null;
  }[];
  compare: boolean;
  fromDate: Date;
  toDate: Date;
  previousFromDate: Date;
  previousToDate: Date;
  followerBaselines: Record<string, number>;
  previousFollowerBaselines: Record<string, number>;
  publishedPosts: PublishedPostActivity[];
  previousPublishedPosts: PublishedPostActivity[];
  useUtcDays?: boolean;
  totalOf: (rows: SnapshotLike[], metric: string, previous: boolean) => number;
  seriesOf: (rows: SnapshotLike[], metric: string, previous: boolean) => MetricSeries[];
}

export function buildMetricGroups(input: BuildGroupsInput): AnalyticsMetricGroup[] {
  const useUtcDays = input.useUtcDays ?? false;
  const activityKey = useUtcDays ? utcDateKey : dateKey;
  const keys = dateKeys(input.fromDate, input.toDate, useUtcDays);
  const previousKeys = dateKeys(
    input.previousFromDate,
    input.previousToDate,
    useUtcDays
  );

  return GROUPS.filter(
    (group) =>
      group.primary ||
      input.snapshots.some((row) => group.sources.some((source) => source.metric === row.metric))
  ).map((group) => {
    const byChannel: AnalyticsMetricGroupChannel[] = input.integrations.map((integration) => {
      const rows = input.snapshots.filter((row) => row.integrationId === integration.id);
      const previousRows = input.previousSnapshots.filter(
        (row) => row.integrationId === integration.id
      );
      const currentDay = Object.fromEntries(keys.map((key) => [key, 0]));
      const previousDay = Object.fromEntries(keys.map((key) => [key, 0]));
      let value = 0;
      let previousValue = 0;
      let reported = false;

      if (group.special === 'posts-published') {
        reported = true;
        for (const post of input.publishedPosts.filter((p) => p.integrationId === integration.id)) {
          value += 1;
          const key = activityKey(post.publishDate);
          if (key in currentDay) currentDay[key] += 1;
        }
        for (const post of input.previousPublishedPosts.filter(
          (p) => p.integrationId === integration.id
        )) {
          previousValue += 1;
          const previousIndex = previousKeys.indexOf(activityKey(post.publishDate));
          if (previousIndex >= 0 && keys[previousIndex]) previousDay[keys[previousIndex]] += 1;
        }
      } else {
        const flowSources = group.special === 'followers-gained'
          ? group.sources.filter((source) => source.metric !== 'followers')
          : group.sources;

        for (const source of flowSources) {
          const weight = source.weight ?? 1;
          const sourceRows = rows.filter((row) => row.metric === source.metric);
          if (sourceRows.length > 0) reported = true;
          value += weight * input.totalOf(rows, source.metric, false);
          previousValue += weight * input.totalOf(previousRows, source.metric, true);
          for (const point of input.seriesOf(rows, source.metric, false)) {
            if (point.date in currentDay) currentDay[point.date] += weight * point.value;
          }
          for (const point of input.seriesOf(previousRows, source.metric, true)) {
            if (point.date in previousDay) previousDay[point.date] += weight * point.value;
          }
        }

        if (group.special === 'followers-gained') {
          const baseline =
            input.followerBaselines[integration.id] ?? earliestFollower(rows, integration.id);
          const previousBaseline =
            input.previousFollowerBaselines[integration.id] ??
            earliestFollower(previousRows, integration.id);
          const latest = latestFollower(rows, integration.id);
          const previousLatest = latestFollower(previousRows, integration.id);
          if (baseline !== undefined && latest !== undefined) {
            value += latest - baseline;
            reported = true;
          }
          if (previousBaseline !== undefined && previousLatest !== undefined) {
            previousValue += previousLatest - previousBaseline;
          }
          const stockCurrent = followerDeltaSeries(
            rows,
            integration.id,
            baseline,
            keys,
            useUtcDays
          );
          const stockPrevious = followerDeltaSeries(
            previousRows,
            integration.id,
            previousBaseline,
            previousKeys,
            useUtcDays
          );
          keys.forEach((key) => { currentDay[key] += stockCurrent[key]; });
          previousKeys.forEach((key, index) => {
            if (keys[index]) previousDay[keys[index]] += stockPrevious[key];
          });
        }
      }

      const series: MetricSeries[] = keys.map((key) => ({
        date: key,
        value: currentDay[key],
        ...(input.compare ? { previousValue: previousDay[key] || 0 } : {}),
      }));

      return {
        integrationId: integration.id,
        name: integration.name,
        identifier: integration.providerIdentifier,
        picture: integration.picture,
        value,
        previousValue: input.compare ? previousValue : null,
        percentageChange: input.compare
          ? computePercentageChange(value, previousValue, 'count')
          : null,
        reported,
        series,
      };
    });

    const series: MetricSeries[] = keys.map((key) => ({
      date: key,
      value: byChannel.reduce(
        (sum, channel) => sum + (channel.series.find((point) => point.date === key)?.value || 0),
        0
      ),
      ...(input.compare
        ? {
            previousValue: byChannel.reduce(
              (sum, channel) =>
                sum + (channel.series.find((point) => point.date === key)?.previousValue || 0),
              0
            ),
          }
        : {}),
    }));
    const total = byChannel.reduce((sum, channel) => sum + channel.value, 0);
    const previousTotal = input.compare
      ? byChannel.reduce((sum, channel) => sum + (channel.previousValue || 0), 0)
      : null;

    return {
      metric: metricGroupId(group.id),
      label: group.label,
      definition: group.definition,
      format: 'count',
      primary: group.primary,
      sources: group.sources.map((source) => source.metric),
      total,
      previousTotal,
      percentageChange: input.compare
        ? computePercentageChange(total, previousTotal, 'count')
        : null,
      series,
      byChannel,
    };
  });
}
