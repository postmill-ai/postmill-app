import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnalyticsService } from './analytics.service';
import {
  computeDerivedMetrics,
  computeContentInsights,
  bestTimeConfidence,
} from './analytics-aggregation';
import { METRIC_REGISTRY, isKnownMetric } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository', () => {
  const mkMock = () => {
    const fn = vi.fn();
    // Default to resolving empty arrays so un-mocked calls don't crash
    fn.mockResolvedValue([]);
    return fn;
  };
  return {
    AnalyticsRepository: class MockAnalyticsRepository {
      getSnapshots = mkMock();
      getLatestFollowerBaselines = mkMock();
      getPublishedPostActivity = mkMock();
      getPostSnapshots = mkMock();
      getPostSnapshotsByCampaigns = mkMock();
      getLatestPostSnapshotsBeforeByCampaigns = mkMock();
      getLatestPostSnapshotsBeforeByIntegrations = mkMock();
      getPostsByCampaigns = mkMock();
      countPostsByCampaigns = (() => { const fn = vi.fn(); fn.mockResolvedValue(0); return fn; })();
      getIntegrations = mkMock();
      checkCoverage = mkMock();
      sumFlowMetric = (() => { const fn = vi.fn(); fn.mockResolvedValue({}); return fn; })();
      findPosts = mkMock();
      countPosts = mkMock();
      findPost = mkMock();
      getPostDetailSnapshots = mkMock();
      getMetricDetailTopPosts = mkMock();
      getDayAnalyticsSnapshots = mkMock();
      getDayPostSnapshots = mkMock();
      getChannelAnalyticsSnapshots = mkMock();
      getChannelPostSnapshots = mkMock();
      getBestTimeIntegrations = mkMock();
      getBestTimePosts = mkMock();
      getBestTimeSnapshots = mkMock();
      getLastSnapshotDates = mkMock();
      getLastSyncedDates = mkMock();
      getContentInsightPosts = mkMock();
      upsertChannelSnapshot = mkMock();
      listAnomalies = mkMock();
      countPostSnapshotsBeforeFloor = (() => { const fn = vi.fn(); fn.mockResolvedValue(0); return fn; })();
      findPostSnapshotsBefore = mkMock();
      replaceRolledUpPostSnapshots = mkMock();
      findChannelSnapshotsBefore = mkMock();
      replaceRolledUpSnapshots = mkMock();
    },
  };
});

vi.mock('@postmill-ai/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class MockManager {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: class MockService {
    checkAnalytics = vi.fn();
    getIntegrationsHealth = vi.fn().mockResolvedValue([]);
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class MockService {
    checkPostAnalytics = vi.fn();
  },
}));

// 7.5: insights injects AIModelProvider — mock the heavy module so importing the
// insights service in the spec doesn't drag in the whole AI stack.
vi.mock('@postmill-ai/nestjs-libraries/ai/ai-model.provider', () => ({
  AIModelProvider: class MockAIModelProvider {
    resolveConfigForScope = vi.fn().mockResolvedValue(null);
    generateText = vi.fn().mockResolvedValue('');
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service', () => ({
  OrgShortLinkSettingsService: class MockOrgShortLinkSettingsService {
    getLinksForOrg = vi.fn();
    getAggregatedClicks = vi.fn();
    getLatestClicksBefore = vi.fn().mockResolvedValue([]);
  },
}));

// Mock ioRedis to prevent cache cross-contamination between tests
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    exists: vi.fn().mockResolvedValue(0),
  },
  RedisService: class {
    get = vi.fn().mockResolvedValue(null);
    set = vi.fn().mockResolvedValue('OK');
    del = vi.fn().mockResolvedValue(1);
    exists = vi.fn().mockResolvedValue(0);
    client = {};
  },
}));

import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
// 5.3: the facade delegates to these sibling services. They are constructed
// from the same mocks so every assertion below still exercises the real logic
// through the facade — no behaviour change, only the wiring moved.
import { AnalyticsLiveFallbackService } from './analytics-live-fallback';
import { AnalyticsOverviewService } from './analytics-overview.service';
import { AnalyticsDetailService } from './analytics-detail.service';
import { AnalyticsInsightsService } from './analytics-insights.service';
import { AnalyticsExportService } from './analytics-export.service';

// Helper: create local-midnight dates to avoid timezone offset in dayjs formatting
const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);
// Helper: snapshot rows are `@db.Date` — Prisma returns UTC midnight — so DB
// fixtures for snapshot rows use UTC days while window boundaries stay local.
const du = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));

// Vitest's thread pool inherits the host timezone when the worker is created, so
// assigning process.env.TZ inside a spec cannot reproduce a west-of-UTC host.
// Simulate Pacific (UTC-8) instead: dayjs reads a Date's local fields, so
// shifting them by the offset makes a UTC-midnight Monday look like Sunday.
const RealDate = Date;
const PACIFIC_OFFSET_MS = 8 * 60 * 60 * 1000;
const pacific = (ms: number) => new RealDate(ms - PACIFIC_OFFSET_MS);
class PacificDate extends RealDate {
  getFullYear() { return pacific(this.getTime()).getUTCFullYear(); }
  getMonth() { return pacific(this.getTime()).getUTCMonth(); }
  getDate() { return pacific(this.getTime()).getUTCDate(); }
  getDay() { return pacific(this.getTime()).getUTCDay(); }
  getHours() { return pacific(this.getTime()).getUTCHours(); }
  getMinutes() { return pacific(this.getTime()).getUTCMinutes(); }
  getSeconds() { return pacific(this.getTime()).getUTCSeconds(); }
  getMilliseconds() { return pacific(this.getTime()).getUTCMilliseconds(); }
  getTimezoneOffset() { return 8 * 60; }
}

describe('AnalyticsService', () => {
  let service: AnalyticsService;
  let analyticsRepository: AnalyticsRepository;
  let integrationService: IntegrationService;
  let postsService: PostsService;
  let shortLinkSettingsService: OrgShortLinkSettingsService;
  let aiModelProvider: any;

  const mockOrg = { id: 'org1', name: 'Test Org' } as any;

  const mockIntegration = {
    id: 'i1', name: 'Test Channel', providerIdentifier: 'instagram',
    picture: 'https://example.com/pic.jpg', organizationId: 'org1',
    disabled: false, deletedAt: null, type: 'social', token: 'tok',
    createdAt: new Date(), updatedAt: null,
  };

  const mockIntegration2 = {
    id: 'i2', name: 'Test Channel 2', providerIdentifier: 'tiktok',
    picture: null, organizationId: 'org1',
    disabled: false, deletedAt: null, type: 'social', token: 'tok',
    createdAt: new Date(), updatedAt: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    analyticsRepository = new AnalyticsRepository();
    // 0.6: checkCoverage now excludes no-analytics providers from the denominator
    // via manager.getSocialIntegrationUnchecked(...).analytics. The fixtures use
    // instagram/tiktok integrations, which implement analytics() in production.
    const withAnalytics = [
      'instagram', 'tiktok', 'facebook', 'linkedin', 'linkedin-page',
      'youtube', 'x', 'pinterest', 'threads', 'bluesky', 'mastodon', 'reddit',
    ];
    const manager = {
      getSocialIntegrationUnchecked: vi.fn((identifier: string) =>
        withAnalytics.includes(identifier) ? { analytics: vi.fn() } : {},
      ),
      getSocialProviderName: vi.fn((identifier: string) =>
        ({
          instagram: 'Instagram',
          tiktok: 'TikTok',
          facebook: 'Facebook',
          discord: 'Discord',
          x: 'X',
        })[identifier] || 'Unavailable platform'
      ),
    } as any;
    integrationService = new IntegrationService();
    postsService = new PostsService();
    shortLinkSettingsService = new OrgShortLinkSettingsService();
    const mockRedisService = { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue('OK'), del: vi.fn().mockResolvedValue(1), exists: vi.fn().mockResolvedValue(0), client: {} };
    const liveFallback = new AnalyticsLiveFallbackService(analyticsRepository, manager, integrationService);
    const overview = new AnalyticsOverviewService(analyticsRepository, liveFallback, postsService, mockRedisService as any, integrationService, manager);
    const detail = new AnalyticsDetailService(analyticsRepository, liveFallback, manager);
    // 7.5: insights now injects AIModelProvider (narration) + the overview
    // service (narrate assembles the overview). Stubbed so the existing
    // best-time / recommendations tests keep exercising the real logic.
    aiModelProvider = {
      resolveConfigForScope: vi.fn().mockResolvedValue(null),
      generateText: vi.fn().mockResolvedValue('narrative text'),
    } as any;
    const insights = new AnalyticsInsightsService(analyticsRepository, aiModelProvider, overview);
    const exportSvc = new AnalyticsExportService();
    service = new AnalyticsService(analyticsRepository, shortLinkSettingsService, overview, detail, insights, exportSvc, liveFallback, {} as any, {} as any, manager);
  });

  // ============ EXISTING TESTS (kept exactly) ============

  describe('computePercentageChange', () => {
    it('returns null when previous is 0 and current is non-zero', () => {
      const result = (service as any).computePercentageChange(100, 0, 'count');
      expect(result).toBeNull();
    });

    it('returns 0 when both current and previous are 0', () => {
      const result = (service as any).computePercentageChange(0, 0, 'count');
      expect(result).toBe(0);
    });

    it('returns null when previous is null', () => {
      const result = (service as any).computePercentageChange(100, null, 'count');
      expect(result).toBeNull();
    });

    it('computes percentage change for count metrics', () => {
      const result = (service as any).computePercentageChange(150, 100, 'count');
      expect(result).toBe(50);
    });

    it('computes negative percentage change', () => {
      const result = (service as any).computePercentageChange(50, 100, 'count');
      expect(result).toBe(-50);
    });

    it('returns percentage-point delta for percent metrics', () => {
      const result = (service as any).computePercentageChange(65, 50, 'percent');
      expect(result).toBe(15);
    });

    it('returns negative pp delta for percent metrics', () => {
      const result = (service as any).computePercentageChange(30, 50, 'percent');
      expect(result).toBe(-20);
    });

    it('returns null when current positive and previous 0', () => {
      expect((service as any).computePercentageChange(50, 0, 'count')).toBeNull();
    });
  });

  describe('getMetricDef', () => {
    it('returns known metric definition', () => {
      const def = (service as any).getMetricDef('impressions');
      expect(def.label).toBe('Impressions');
      expect(def.format).toBe('count');
      expect(def.kind).toBe('flow');
    });

    it('returns default definition for unknown metric', () => {
      const def = (service as any).getMetricDef('unknown_metric');
      expect(def.label).toBe('unknown_metric');
      expect(def.format).toBe('count');
      expect(def.kind).toBe('flow');
    });
  });

  describe('aggregateSnapshots', () => {
    const snapshots = [
      { integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1) },
      { integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 2) },
      { integrationId: 'i2', metric: 'impressions', value: 300, date: d(2024, 1, 1) },
    ];

    it('sums flow metrics across all integrations and dates', () => {
      const result = (service as any).aggregateSnapshots(snapshots, 'impressions');
      expect(result).toBe(600);
    });

    it('takes latest value per integration for stock metrics', () => {
      const stockSnapshots = [
        { integrationId: 'i1', metric: 'followers', value: 1000, date: d(2024, 1, 1) },
        { integrationId: 'i1', metric: 'followers', value: 1100, date: d(2024, 1, 2) },
        { integrationId: 'i2', metric: 'followers', value: 500, date: d(2024, 1, 1) },
      ];
      const result = (service as any).aggregateSnapshots(stockSnapshots, 'followers');
      expect(result).toBe(1600);
    });

    it('returns 0 for empty snapshots', () => {
      expect((service as any).aggregateSnapshots([], 'impressions')).toBe(0);
    });

    it('averages percent-flow metrics', () => {
      const s = [
        { integrationId: 'i1', metric: 'avg_view_percentage', value: 50, date: d(2024, 1, 1) },
        { integrationId: 'i1', metric: 'avg_view_percentage', value: 70, date: d(2024, 1, 2) },
      ];
      expect((service as any).aggregateSnapshots(s, 'avg_view_percentage')).toBe(60);
    });

    it('sums latest per integration for stock-count metrics', () => {
      const s = [
        { integrationId: 'i1', metric: 'followers', value: 1000, date: d(2024, 1, 1) },
        { integrationId: 'i1', metric: 'followers', value: 2000, date: d(2024, 1, 2) },
        { integrationId: 'i2', metric: 'followers', value: 3000, date: d(2024, 1, 1) },
      ];
      expect((service as any).aggregateSnapshots(s, 'followers')).toBe(5000);
    });

    it('returns 0 when percent-stock (no data) returns 0', () => {
      expect((service as any).aggregateSnapshots([], 'followers')).toBe(0);
    });

    it('returns 0 when percent-flow has no data', () => {
      expect((service as any).aggregateSnapshots([], 'avg_view_percentage')).toBe(0);
    });
  });

  describe('getOverview (empty)', () => {
    it('returns empty overview when no integrations match', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      const result = await service.getOverview(mockOrg as any, '2024-01-01', '2024-01-07', ['i1'], false);
      expect(result.kpis).toHaveLength(0);
      expect(result.series).toEqual({});
      expect(result.byChannel).toHaveLength(0);
      expect(result.breakdown.byPlatform).toHaveLength(0);
    });

    it('uses every integration resolved for an empty all-channel selection', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      const result = await service.getOverview(mockOrg as any, '2024-01-01', '2024-01-07', [], false);

      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', []);
      expect(result.byChannel.map((channel) => channel.integrationId)).toEqual(['i1', 'i2']);
    });

    it('clamps an excessive window to MAX_RANGE_DAYS before computing', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      const result = await service.getOverview(
        mockOrg as any,
        '2020-01-01',
        '2024-01-01',
        [],
        false,
      );
      expect(result.range).toEqual({ from: '2022-11-27', to: '2024-01-01' });
    });
  });

  describe('getOverview (single-flight, G5)', () => {
    it('collapses two concurrent same-key cache-miss calls into one compute', async () => {
      // Hold the first compute open at its first awaited DB call so the second
      // concurrent call attaches to the in-flight promise instead of recomputing.
      let releaseCompute!: (value: any[]) => void;
      const gate = new Promise<any[]>((resolve) => {
        releaseCompute = resolve;
      });
      (analyticsRepository.getIntegrations as any).mockReturnValue(gate);

      const p1 = service.getOverview(mockOrg as any, '2024-03-01', '2024-03-07', ['i1'], false);
      const p2 = service.getOverview(mockOrg as any, '2024-03-01', '2024-03-07', ['i1'], false);

      // Drain microtasks so both calls pass the Redis miss and reach singleFlight.
      await new Promise((r) => setTimeout(r, 0));
      releaseCompute([]); // no integrations -> deterministic short compute

      const [r1, r2] = await Promise.all([p1, p2]);

      // One compute: getIntegrations invoked once, and both callers share the result.
      expect((analyticsRepository.getIntegrations as any)).toHaveBeenCalledTimes(1);
      expect(r1).toBe(r2);
    });

    it('uses one computation for the same integration ids in different orders', async () => {
      let releaseCompute!: (value: any[]) => void;
      const gate = new Promise<any[]>((resolve) => {
        releaseCompute = resolve;
      });
      (analyticsRepository.getIntegrations as any).mockReturnValue(gate);

      const p1 = service.getOverview(mockOrg as any, '2024-03-01', '2024-03-07', ['i2', 'i1'], false);
      const p2 = service.getOverview(mockOrg as any, '2024-03-01', '2024-03-07', ['i1', 'i2'], false);

      await new Promise((r) => setTimeout(r, 0));
      releaseCompute([]);

      const [r1, r2] = await Promise.all([p1, p2]);

      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', ['i1', 'i2']);
      expect(r1).toBe(r2);
    });
  });

  // ============ NEW PRIVATE METHOD TESTS ============

  describe('escapeCSVField', () => {
    it('returns normal string unchanged', () => {
      expect((service as any).escapeCSVField('hello')).toBe('hello');
    });
    it('quotes field containing comma', () => {
      expect((service as any).escapeCSVField('hello,world')).toBe('"hello,world"');
    });
    it('escapes double quotes', () => {
      expect((service as any).escapeCSVField('say "hi"')).toBe('"say ""hi"""');
    });
    it('quotes field containing newline', () => {
      expect((service as any).escapeCSVField('line1\nline2')).toBe('"line1\nline2"');
    });
    it('quotes field containing carriage return', () => {
      expect((service as any).escapeCSVField('line1\rline2')).toBe('"line1\rline2"');
    });
    it('converts number to string', () => {
      expect((service as any).escapeCSVField(42)).toBe('42');
    });
    it('handles empty string', () => {
      expect((service as any).escapeCSVField('')).toBe('');
    });
  });

  describe('checkCoverage (0.6 — per-integration denominator)', () => {
    const from = d(2024, 1, 1);
    const to = d(2024, 1, 3); // 3-day window
    const ig = (id: string) => ({ id, providerIdentifier: 'instagram' });
    const discord = (id: string) => ({ id, providerIdentifier: 'discord' });
    const pair = (id: string, date: Date) => ({ integrationId: id, date });

    it('returns 1.0 when the single channel is fully covered', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([
        pair('i1', d(2024, 1, 1)), pair('i1', d(2024, 1, 2)), pair('i1', d(2024, 1, 3)),
      ]);
      expect(await (service as any).checkCoverage('org1', [ig('i1')], from, to)).toBe(1);
    });

    it('returns partial coverage for one channel', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([pair('i1', d(2024, 1, 1))]);
      expect(await (service as any).checkCoverage('org1', [ig('i1')], from, to)).toBeCloseTo(1 / 3, 5);
    });

    // Headline 0.6 case: two channels, one fully covered, one empty → 0.5 (was 1.0).
    it('returns 0.5 when one of two channels is entirely missing', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([
        pair('i1', d(2024, 1, 1)), pair('i1', d(2024, 1, 2)), pair('i1', d(2024, 1, 3)),
      ]);
      expect(
        await (service as any).checkCoverage('org1', [ig('i1'), ig('i2')], from, to),
      ).toBeCloseTo(0.5, 5);
    });

    // No-analytics providers must not count toward the denominator.
    it('excludes no-analytics providers from the denominator', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([
        pair('i1', d(2024, 1, 1)), pair('i1', d(2024, 1, 2)), pair('i1', d(2024, 1, 3)),
      ]);
      // i1 instagram (supports analytics) fully covered, i2 discord (no analytics)
      // excluded → denominator is 1 channel × 3 days → 1.0, not 0.5.
      expect(
        await (service as any).checkCoverage('org1', [ig('i1'), discord('i2')], from, to),
      ).toBe(1);
    });

    it('returns 1 (skips fallback) when no channel supports analytics', async () => {
      expect(
        await (service as any).checkCoverage('org1', [discord('i1'), discord('i2')], from, to),
      ).toBe(1);
    });

    it('returns 0 when the covered channel has no pairs', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
      expect(await (service as any).checkCoverage('org1', [ig('i1')], from, to)).toBe(0);
    });

    it('returns 0 when from or to null', async () => {
      expect(await (service as any).checkCoverage('org1', [ig('i1')], null, to)).toBe(0);
    });

    it('returns 0 when totalDays <= 0', async () => {
      (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
      expect(await (service as any).checkCoverage('org1', [ig('i1')], d(2024, 1, 5), d(2024, 1, 1))).toBe(0);
    });
  });

  describe('fetchLiveFallback', () => {
    const from = d(2024, 1, 1);
    const to = d(2024, 1, 3);

    it('returns data per integration', async () => {
      (integrationService.checkAnalytics as any).mockResolvedValue([{ label: 'Likes', data: [{ date: '2024-01-02', total: 100 }] }]);
      const result = await (service as any).fetchLiveFallback(mockOrg as any, ['i1'], from, to);
      expect(result).toEqual({
        providerData: { i1: [{ label: 'Likes', data: [{ date: '2024-01-02', total: 100 }] }] },
        failedIntegrationIds: [],
      });
    });

    it('records errors per integration without empty provider data', async () => {
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('fail'));
      expect(await (service as any).fetchLiveFallback(mockOrg as any, ['i1'], from, to)).toEqual({
        providerData: {},
        failedIntegrationIds: ['i1'],
      });
    });

    it('records non-array data as a failure', async () => {
      (integrationService.checkAnalytics as any).mockResolvedValue({ not: 'array' });
      const result = await (service as any).fetchLiveFallback(mockOrg as any, ['i1'], from, to);
      expect(result).toEqual({
        providerData: {},
        failedIntegrationIds: ['i1'],
      });
    });
  });

  describe('convertLiveToSnapshots', () => {
    const from = d(2024, 1, 1);
    const to = d(2024, 1, 3);
    const integrationMap = { i1: 'instagram' };

    it('converts live data to snapshot rows with normalized metric', () => {
      const pd = { i1: [{ label: 'Likes', data: [{ date: '2024-01-02', total: 100 }] }] };
      const rows = (service as any).convertLiveToSnapshots(pd, 'org1', integrationMap, from, to);
      expect(rows[0]).toMatchObject({ organizationId: 'org1', integrationId: 'i1', metric: 'likes', value: 100 });
    });

    it('falls back to lowercased label when not in metric map', () => {
      const pd = { i1: [{ label: 'Custom Metric', data: [{ date: '2024-01-02', total: 50 }] }] };
      expect((service as any).convertLiveToSnapshots(pd, 'org1', { i1: 'unknown' }, from, to)[0].metric).toBe('custom_metric');
    });

    it('filters data points outside date range', () => {
      const pd = { i1: [{ label: 'Likes', data: [{ date: '2023-12-31', total: 50 }, { date: '2024-01-02', total: 200 }] }] };
      expect((service as any).convertLiveToSnapshots(pd, 'org1', integrationMap, from, to)).toHaveLength(1);
    });

    it('handles null provider data', () => {
      expect((service as any).convertLiveToSnapshots({ i1: null }, 'org1', integrationMap, from, to)).toHaveLength(0);
    });

    it('handles missing providerIdentifier gracefully', () => {
      const pd = { i1: [{ label: 'Likes', data: [{ date: '2024-01-02', total: 100 }] }] };
      expect((service as any).convertLiveToSnapshots(pd, 'org1', {}, from, to)[0].metric).toBe('likes');
    });

    it('handles item with no data array', () => {
      const pd = { i1: [{ label: 'Likes' }] };
      expect((service as any).convertLiveToSnapshots(pd, 'org1', integrationMap, from, to)).toHaveLength(0);
    });
  });

  describe('buildFilledDayMap', () => {
    const snapshots = [
      { date: du(2024, 1, 1), metric: 'impressions', value: 100, integrationId: 'i1' },
      { date: du(2024, 1, 2), metric: 'impressions', value: 200, integrationId: 'i1' },
      { date: du(2024, 1, 1), metric: 'impressions', value: 50, integrationId: 'i2' },
    ];
    const from = d(2024, 1, 1);
    const to = d(2024, 1, 3);

    it('sums flow metrics across integrations, zero-fills missing', () => {
      expect((service as any).buildFilledDayMap(snapshots, 'impressions', from, to, 'flow', 0))
        .toEqual({ '2024-01-01': 150, '2024-01-02': 200, '2024-01-03': 0 });
    });

    it('carries forward last value per integration for stock metrics', () => {
      const ss = [
        { date: du(2024, 1, 1), metric: 'followers', value: 1000, integrationId: 'i1' },
        { date: du(2024, 1, 2), metric: 'followers', value: 1100, integrationId: 'i1' },
        { date: du(2024, 1, 1), metric: 'followers', value: 500, integrationId: 'i2' },
      ];
      expect((service as any).buildFilledDayMap(ss, 'followers', from, to, 'stock', 0))
        .toEqual({ '2024-01-01': 1500, '2024-01-02': 1600, '2024-01-03': 1600 });
    });

    it('applies dateOffset to output keys', () => {
      expect((service as any).buildFilledDayMap(snapshots, 'impressions', from, to, 'flow', 1))
        .toEqual({ '2024-01-02': 150, '2024-01-03': 200, '2024-01-04': 0 });
    });

    it('returns all zeros for empty flow snapshots', () => {
      expect((service as any).buildFilledDayMap([], 'impressions', from, to, 'flow', 0))
        .toEqual({ '2024-01-01': 0, '2024-01-02': 0, '2024-01-03': 0 });
    });

    it('returns all zeros for empty stock snapshots', () => {
      expect((service as any).buildFilledDayMap([], 'followers', from, to, 'stock', 0))
        .toEqual({ '2024-01-01': 0, '2024-01-02': 0, '2024-01-03': 0 });
    });

    it('carries forward from first appearance for stock', () => {
      const ss = [{ date: du(2024, 1, 2), metric: 'followers', value: 500, integrationId: 'i1' }];
      expect((service as any).buildFilledDayMap(ss, 'followers', from, to, 'stock', 0))
        .toEqual({ '2024-01-01': 0, '2024-01-02': 500, '2024-01-03': 500 });
    });

    it('filters by metric and skips unmatched rows', () => {
      const ss = [
        { date: du(2024, 1, 1), metric: 'likes', value: 999, integrationId: 'i1' },
        { date: du(2024, 1, 2), metric: 'impressions', value: 200, integrationId: 'i1' },
      ];
      expect((service as any).buildFilledDayMap(ss, 'impressions', from, to, 'flow', 0))
        .toEqual({ '2024-01-01': 0, '2024-01-02': 200, '2024-01-03': 0 });
    });
  });

  describe('buildSparkline', () => {
    it('returns {date,value} for each day in range', () => {
      const ss = [
        { date: du(2024, 1, 1), metric: 'impressions', value: 100, integrationId: 'i1' },
        { date: du(2024, 1, 2), metric: 'impressions', value: 200, integrationId: 'i1' },
      ];
      expect((service as any).buildSparkline(ss, 'impressions', d(2024, 1, 1), d(2024, 1, 3)))
        .toEqual([{ date: '2024-01-01', value: 100 }, { date: '2024-01-02', value: 200 }, { date: '2024-01-03', value: 0 }]);
    });

    it('returns zero-filled array when no snapshots match', () => {
      expect((service as any).buildSparkline([], 'impressions', d(2024, 1, 1), d(2024, 1, 2)))
        .toEqual([{ date: '2024-01-01', value: 0 }, { date: '2024-01-02', value: 0 }]);
    });
  });

  describe('buildSeries', () => {
    it('builds series for each known metric', () => {
      const ss = [
        { date: du(2024, 1, 1), metric: 'impressions', value: 100, integrationId: 'i1' },
        { date: du(2024, 1, 2), metric: 'impressions', value: 200, integrationId: 'i1' },
        { date: du(2024, 1, 1), metric: 'likes', value: 10, integrationId: 'i1' },
      ];
      const result = (service as any).buildSeries(ss, d(2024, 1, 1), d(2024, 1, 2));
      expect(result).toHaveProperty('impressions');
      expect(result).toHaveProperty('likes');
      expect(result.impressions).toHaveLength(2);
      expect(result.likes).toHaveLength(2);
    });

    it('returns empty object when no known metrics', () => {
      const ss = [{ date: d(2024, 1, 1), metric: 'bogus', value: 100, integrationId: 'i1' }];
      expect((service as any).buildSeries(ss, d(2024, 1, 1), d(2024, 1, 1))).toEqual({});
    });

    it('returns empty object for empty input', () => {
      expect((service as any).buildSeries([], d(2024, 1, 1), d(2024, 1, 1))).toEqual({});
    });
  });

  describe('buildPrevMap', () => {
    it('returns date-offset map for known metrics', () => {
      const ss = [
        { date: du(2023, 12, 25), metric: 'impressions', value: 100, integrationId: 'i1' },
        { date: du(2023, 12, 26), metric: 'impressions', value: 200, integrationId: 'i1' },
      ];
      const result = (service as any).buildPrevMap(ss, d(2023, 12, 25), d(2023, 12, 26), 7);
      expect(result.impressions['2024-01-01']).toBe(100);
      expect(result.impressions['2024-01-02']).toBe(200);
    });

    it('returns empty object for empty input', () => {
      expect((service as any).buildPrevMap([], d(2024, 1, 1), d(2024, 1, 1), 0)).toEqual({});
    });

    it('filters out unknown metrics', () => {
      const ss = [{ date: d(2024, 1, 1), metric: 'bogus', value: 100, integrationId: 'i1' }];
      expect((service as any).buildPrevMap(ss, d(2024, 1, 1), d(2024, 1, 1), 0)).toEqual({});
    });
  });

  // ============ PUBLIC METHOD FULL FLOW TESTS ============

  describe('getOverview (full flow)', () => {
    const from = '2024-01-01';
    const to = '2024-01-03';

    it('returns kpis/series/byChannel/breakdown with compare=false', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
        { id: 's3', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 300, date: d(2024, 1, 3), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], false);
      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 600, previousTotal: null, percentageChange: null });
      expect(r.byChannel[0].integrationId).toBe('i1');
      expect(r.breakdown.byPlatform[0]).toMatchObject({ identifier: 'instagram', providerName: 'Instagram', value: 600 });
    });

    it('returns compare=true with previous snapshots', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 300, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2023, 12, 29) }, { date: d(2023, 12, 30) }, { date: d(2023, 12, 31) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's3', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2023, 12, 30), createdAt: new Date(), integration: {} as any },
        { id: 's4', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 150, date: d(2023, 12, 31), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], true);
      expect(r.kpis[0].total).toBe(500);
      expect(r.kpis[0].previousTotal).toBe(250);
      expect(r.series.impressions[0].previousValue).toBeDefined();
    });

    it('uses live fallback when coverage < threshold', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValue([{ label: 'Impressions', data: [{ date: '2024-01-02', total: 100 }] }]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], false);
      expect(r.kpis[0].metric).toBe('impressions');
    });

    it('handles live fallback error gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('fail'));
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], false);
      expect(r.kpis).toHaveLength(0);
      expect(r.refresh).toEqual({ fallbackUsed: true, failed: true });
    });

    it('retains a failed channel and overlays only the successful channel', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
        mockIntegration2,
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        {
          integrationId: 'i1',
          metric: 'impressions',
          value: 40,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          integrationId: 'i2',
          metric: 'impressions',
          value: 200,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
      ]);
      (integrationService.checkAnalytics as any).mockImplementation(
        async (_org: any, integrationId: string) => {
          if (integrationId === 'i2') throw new Error('provider unavailable');
          return [
            {
              label: 'Impressions',
              data: [{ date: '2024-01-02', total: 100 }],
            },
          ];
        }
      );

      const r = await service.getOverview(
        mockOrg as any,
        from,
        to,
        ['i1', 'i2'],
        false
      );

      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 300 });
      expect(r.byChannel.find((c) => c.integrationId === 'i2')?.kpis[0].total).toBe(200);
      expect(r.refresh).toEqual({ fallbackUsed: true, failed: true });
    });

    it('uses live fallback for prev window when compare=true', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ label: 'Impressions', data: [{ date: '2023-12-30', total: 100 }] }]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], true);
      expect(r.kpis[0].previousTotal).not.toBeNull();
    });

    it('handles prev window live fallback error (previousSnapshots is empty, aggregate gives 0)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('fail'));
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], true);
      expect(r.kpis[0].previousTotal).toBe(0);
      expect(r.kpis[0].total).toBe(200);
    });

    it('handles no known metrics gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'bogus', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], false);
      expect(r.kpis).toHaveLength(0);
    });

    it('handles multiple integrations with multiple metrics', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i2', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.getOverview(mockOrg as any, from, to, ['i1', 'i2'], false);
      expect(r.byChannel).toHaveLength(2);
      expect(r.breakdown.byPlatform).toHaveLength(2);
    });
  });

  // ── UTC snapshot windows ──
  // AnalyticsSnapshot.date / PostAnalyticsSnapshot.date are @db.Date (UTC
  // calendar days), so the overview must query a UTC day window. Vitest worker
  // threads ignore `process.env.TZ`, so simulate the host zone by giving Date
  // local-time behaviour for the zone under test (the same idea as the Date
  // getter spies in the AI budget spec): the native constructor and
  // get/setHours then produce zoned midnights regardless of the CI host zone.
  describe('UTC snapshot windows', () => {
    const stubHostZone = (timeZone: string, fixedNow?: number) => {
      const RealDate = Date;
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      const wallParts = (ms: number) => {
        const values: Record<string, string> = {};
        for (const part of formatter.formatToParts(ms)) {
          if (part.type !== 'literal') values[part.type] = part.value;
        }
        return {
          year: Number(values.year),
          month: Number(values.month) - 1,
          day: Number(values.day),
          hour: Number(values.hour) % 24,
          minute: Number(values.minute),
          second: Number(values.second),
        };
      };
      // Offset of `timeZone` at the given instant, in ms.
      const zoneOffset = (ms: number) => {
        const p = wallParts(ms);
        return (
          RealDate.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) -
          Math.floor(ms / 1000) * 1000
        );
      };
      // Resolve a wall-clock time in `timeZone` to an instant.
      const fromWall = (
        year: number,
        month: number,
        day: number,
        hour = 0,
        minute = 0,
        second = 0,
        ms = 0
      ) => {
        const guess = RealDate.UTC(
          year,
          month,
          day,
          hour,
          minute,
          second,
          ms
        );
        return guess - zoneOffset(guess);
      };

      class HostDate extends RealDate {
        static now() {
          return fixedNow ?? RealDate.now();
        }

        constructor(...args: any[]) {
          if (args.length === 0) {
            super(fixedNow ?? RealDate.now());
          } else if (args.length === 1) {
            super(args[0]);
          } else {
            const [
              year,
              month,
              day = 1,
              hour = 0,
              minute = 0,
              second = 0,
              ms = 0,
            ] = args as number[];
            super(
              fromWall(year, month, day, hour, minute, second, ms)
            );
          }
        }

        private wall() {
          return wallParts(this.getTime());
        }

        getFullYear() {
          return this.wall().year;
        }

        getMonth() {
          return this.wall().month;
        }

        getDate() {
          return this.wall().day;
        }

        getDay() {
          const p = this.wall();
          return new RealDate(
            RealDate.UTC(p.year, p.month, p.day)
          ).getUTCDay();
        }

        getHours() {
          return this.wall().hour;
        }

        getMinutes() {
          return this.wall().minute;
        }

        getSeconds() {
          return this.wall().second;
        }

        getMilliseconds() {
          return new RealDate(this.getTime()).getUTCMilliseconds();
        }

        getTimezoneOffset() {
          return -zoneOffset(this.getTime()) / 60_000;
        }

        setHours(hours: number, minutes?: number, seconds?: number, ms?: number) {
          const p = this.wall();
          this.setTime(
            fromWall(
              p.year,
              p.month,
              p.day,
              hours,
              minutes ?? p.minute,
              seconds ?? p.second,
              ms ?? this.getMilliseconds()
            )
          );
          return this.getTime();
        }

        setDate(day: number) {
          const p = this.wall();
          this.setTime(
            fromWall(
              p.year,
              p.month,
              day,
              p.hour,
              p.minute,
              p.second,
              this.getMilliseconds()
            )
          );
          return this.getTime();
        }
      }

      vi.stubGlobal('Date', HostDate);
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'queries the current and previous windows as UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        // Full coverage for both 30-day windows so no live fallback runs.
        (analyticsRepository.checkCoverage as any).mockResolvedValue(
          Array.from({ length: 31 }, () => ({ date: new Date() }))
        );

        await service.getOverview(
          mockOrg as any,
          '2026-06-01',
          '2026-06-30',
          ['i1'],
          true
        );

        const calls = (analyticsRepository.getSnapshots as any).mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        expect(calls[0][3].toISOString()).toBe('2026-06-30T23:59:59.999Z');
        expect(calls[1][2].toISOString()).toBe('2026-05-02T00:00:00.000Z');
        expect(calls[1][3].toISOString()).toBe('2026-05-31T23:59:59.999Z');

        // Follower baselines read the @db.Date boundary too.
        const baselineCalls = (
          analyticsRepository.getLatestFollowerBaselines as any
        ).mock.calls;
        expect(baselineCalls).toHaveLength(2);
        expect(baselineCalls[0][2].toISOString()).toBe(
          '2026-06-01T00:00:00.000Z'
        );
        expect(baselineCalls[1][2].toISOString()).toBe(
          '2026-05-02T00:00:00.000Z'
        );
      }
    );

    it('applies the same UTC window to campaign-scoped post snapshots', async () => {
      stubHostZone('America/Los_Angeles');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
      ]);

      await service.getOverview(
        mockOrg as any,
        '2026-06-01',
        '2026-06-30',
        [],
        true,
        { campaignIds: ['A'] }
      );

      const calls = (analyticsRepository.getPostSnapshotsByCampaigns as any)
        .mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
      expect(calls[0][3].toISOString()).toBe('2026-06-30T23:59:59.999Z');
      expect(calls[1][2].toISOString()).toBe('2026-05-02T00:00:00.000Z');
      expect(calls[1][3].toISOString()).toBe('2026-05-31T23:59:59.999Z');
    });

    it('reads the post-detail snapshot window as UTC days', async () => {
      const now = new Date();
      const todayUtc = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate()
      );
      stubHostZone('America/Los_Angeles');
      (analyticsRepository.findPost as any).mockResolvedValue({
        id: 'post1',
        content: 'Hello world',
        publishDate: d(2024, 1, 2),
        integrationId: 'i1',
        organizationId: 'org1',
        deletedAt: null,
        integration: {
          id: 'i1',
          name: 'Test Channel',
          providerIdentifier: 'instagram',
          picture: null,
        },
      });
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue(
        []
      );
      (postsService.checkPostAnalytics as any).mockResolvedValue([]);

      await service.getPostDetail(mockOrg as any, 'post1', '30');

      const call = (analyticsRepository.getPostDetailSnapshots as any).mock
        .calls[0];
      expect(call[2].toISOString()).toBe(
        new Date(todayUtc - 30 * 86_400_000).toISOString()
      );
      expect(call[3].toISOString()).toBe(
        new Date(todayUtc + 86_400_000 - 1).toISOString()
      );
    });

    it('reads the data-health coverage window as UTC days', async () => {
      const now = new Date();
      const todayUtc = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate()
      );
      stubHostZone('Asia/Tokyo');
      (integrationService.getIntegrationsHealth as any).mockResolvedValue([
        {
          id: 'i1',
          name: 'IG',
          providerIdentifier: 'instagram',
          providerVersion: 'v1',
          picture: null,
          refreshNeeded: false,
          disabled: false,
        },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
      (analyticsRepository.getLastSnapshotDates as any).mockResolvedValue([]);
      (analyticsRepository.getLastSyncedDates as any).mockResolvedValue([]);

      await service.getDataHealth(mockOrg as any);

      const coverage = (analyticsRepository.checkCoverage as any).mock.calls[0];
      expect(coverage[2].toISOString()).toBe(
        new Date(todayUtc - 6 * 86_400_000).toISOString()
      );
      expect(coverage[3].toISOString()).toBe(
        new Date(todayUtc + 86_400_000 - 1).toISOString()
      );
      const synced = (analyticsRepository.getLastSyncedDates as any).mock
        .calls[0];
      expect(synced[2].toISOString()).toBe(
        new Date(todayUtc - 6 * 86_400_000).toISOString()
      );
    });

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'reads metric-detail current and previous snapshot windows as UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.getSnapshots as any).mockResolvedValue([]);
        (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
          []
        );

        await service.getMetricDetail(
          mockOrg as any,
          'impressions',
          '2026-06-01',
          '2026-06-30',
          ['i1'],
          true
        );

        const calls = (analyticsRepository.getSnapshots as any).mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        expect(calls[0][3].toISOString()).toBe('2026-06-30T23:59:59.999Z');
        expect(calls[1][2].toISOString()).toBe('2026-05-02T00:00:00.000Z');
        expect(calls[1][3].toISOString()).toBe('2026-05-31T23:59:59.999Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'reads campaign metric-detail snapshot windows as UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue(
          []
        );
        (
          analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any
        ).mockResolvedValue([]);
        (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
          []
        );

        await service.getMetricDetail(
          mockOrg as any,
          'impressions',
          '2026-06-01',
          '2026-06-30',
          [],
          true,
          { campaignIds: ['A'] }
        );

        const calls = (analyticsRepository.getPostSnapshotsByCampaigns as any)
          .mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        expect(calls[0][3].toISOString()).toBe('2026-06-30T23:59:59.999Z');
        expect(calls[1][2].toISOString()).toBe('2026-05-02T00:00:00.000Z');
        expect(calls[1][3].toISOString()).toBe('2026-05-31T23:59:59.999Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'reads the day-detail snapshot window as UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue(
          []
        );
        (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

        await service.getDayDetail(
          mockOrg as any,
          '2026-06-02',
          'impressions',
          ['i1']
        );

        const snaps = (analyticsRepository.getDayAnalyticsSnapshots as any).mock
          .calls[0];
        expect(snaps[3].toISOString()).toBe('2026-06-02T00:00:00.000Z');
        expect(snaps[4].toISOString()).toBe('2026-06-02T23:59:59.999Z');
        const posts = (analyticsRepository.getDayPostSnapshots as any).mock
          .calls[0];
        expect(posts[3].toISOString()).toBe('2026-06-02T00:00:00.000Z');
        expect(posts[4].toISOString()).toBe('2026-06-02T23:59:59.999Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'keeps campaign day-detail on its local day-only contract on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue(
          []
        );
        (
          analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any
        ).mockResolvedValue([]);
        (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

        await service.getDayDetail(
          mockOrg as any,
          '2026-06-02',
          'impressions',
          ['i1'],
          { campaignIds: ['A'] }
        );

        const localStart = dayjs('2026-06-02').startOf('day').valueOf();
        const localEnd = dayjs('2026-06-02').endOf('day').valueOf();
        const snaps = (analyticsRepository.getPostSnapshotsByCampaigns as any)
          .mock.calls[0];
        expect(snaps[2].getTime()).toBe(localStart);
        expect(snaps[3].getTime()).toBe(localEnd);
        const baselines = (
          analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any
        ).mock.calls[0];
        expect(baselines[2].getTime()).toBe(localStart);
        const posts = (analyticsRepository.getDayPostSnapshots as any).mock
          .calls[0];
        expect(posts[3].getTime()).toBe(localStart);
        expect(posts[4].getTime()).toBe(localEnd);
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'uses UTC snapshot bounds and day keys for the campaign percent day drill on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
          mockIntegration2,
        ]);
        const rows = [
          {
            postId: 'p1',
            integrationId: 'i1',
            metric: 'upvote_ratio',
            value: 0.9,
            date: du(2026, 6, 1),
          },
          {
            postId: 'p2',
            integrationId: 'i2',
            metric: 'upvote_ratio',
            value: 0.5,
            date: du(2026, 6, 2),
          },
          {
            postId: 'p3',
            integrationId: 'i1',
            metric: 'upvote_ratio',
            value: 0.1,
            date: du(2026, 6, 3),
          },
        ];
        (analyticsRepository.getPostSnapshotsByCampaigns as any).mockImplementation(
          async (_orgId: string, _ids: string[], from: Date, to: Date) =>
            rows.filter((row) => row.date >= from && row.date <= to)
        );
        (
          analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any
        ).mockResolvedValue([]);
        (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

        const r = await service.getDayDetail(
          mockOrg as any,
          '2026-06-02',
          'upvote_ratio',
          ['i1', 'i2'],
          { campaignIds: ['A'], from: '2026-06-01', to: '2026-06-03' }
        );

        // The clicked day carries p1 at 0.9 and p2 at 0.5; p3's row is the day
        // after and must not leak into the UTC day key comparison.
        expect(r.value).toBeCloseTo(0.7, 10);
        const seriesCall = (
          analyticsRepository.getPostSnapshotsByCampaigns as any
        ).mock.calls[0];
        expect(seriesCall[2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        expect(seriesCall[3].toISOString()).toBe('2026-06-03T23:59:59.999Z');
        const baselineCall = (
          analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any
        ).mock.calls[0];
        expect(baselineCall[2].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        const postsCall = (analyticsRepository.getDayPostSnapshots as any).mock
          .calls[0];
        expect(postsCall[3].toISOString()).toBe('2026-06-02T00:00:00.000Z');
        expect(postsCall[4].toISOString()).toBe('2026-06-02T23:59:59.999Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'bounds weekly top-post reads on UTC snapshot days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);
        (
          analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations as any
        ).mockResolvedValue([]);

        await service.getTopPostContributions(
          'org1',
          ['i1'],
          'impressions',
          new Date('2026-06-08T00:00:00.000Z'),
          new Date('2026-06-14T23:59:59.999Z')
        );

        const rowsCall = (analyticsRepository.getDayPostSnapshots as any).mock
          .calls[0];
        expect(rowsCall[3].toISOString()).toBe('2026-06-08T00:00:00.000Z');
        expect(rowsCall[4].toISOString()).toBe('2026-06-14T23:59:59.999Z');
        const baselineCall = (
          analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations as any
        ).mock.calls[0];
        expect(baselineCall[3].toISOString()).toBe('2026-06-08T00:00:00.000Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'reads channel metric-detail current and previous snapshot windows as UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValue(
          []
        );
        (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue(
          []
        );

        await service.getChannelMetric(
          mockOrg as any,
          'i1',
          'impressions',
          '2026-06-01',
          '2026-06-30',
          true
        );

        const calls = (analyticsRepository.getChannelAnalyticsSnapshots as any)
          .mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][3].toISOString()).toBe('2026-06-01T00:00:00.000Z');
        expect(calls[0][4].toISOString()).toBe('2026-06-30T23:59:59.999Z');
        expect(calls[1][3].toISOString()).toBe('2026-05-02T00:00:00.000Z');
        expect(calls[1][4].toISOString()).toBe('2026-05-31T23:59:59.999Z');
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'returns metric-detail series keyed by the requested UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.checkCoverage as any).mockResolvedValue([
          { date: new Date('2026-06-01T00:00:00.000Z') },
          { date: new Date('2026-06-02T00:00:00.000Z') },
        ]);
        (analyticsRepository.getSnapshots as any).mockResolvedValue([
          {
            integrationId: 'i1',
            metric: 'impressions',
            value: 100,
            date: new Date('2026-06-01T00:00:00.000Z'),
          },
          {
            integrationId: 'i1',
            metric: 'impressions',
            value: 200,
            date: new Date('2026-06-02T00:00:00.000Z'),
          },
        ]);
        (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
          []
        );

        const r = await service.getMetricDetail(
          mockOrg as any,
          'impressions',
          '2026-06-01',
          '2026-06-02',
          ['i1'],
          false
        );

        expect(r.total).toBe(300);
        expect(r.series).toEqual([
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 200 },
        ]);
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'returns campaign metric-detail series keyed by the requested UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (
          analyticsRepository.getPostSnapshotsByCampaigns as any
        ).mockResolvedValue([
          {
            postId: 'p1',
            integrationId: 'i1',
            metric: 'impressions',
            value: 100,
            date: new Date('2026-06-01T00:00:00.000Z'),
          },
          {
            postId: 'p1',
            integrationId: 'i1',
            metric: 'impressions',
            value: 300,
            date: new Date('2026-06-02T00:00:00.000Z'),
          },
        ]);
        (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
          []
        );

        const r = await service.getMetricDetail(
          mockOrg as any,
          'impressions',
          '2026-06-01',
          '2026-06-02',
          [],
          false,
          { campaignIds: ['A'] }
        );

        expect(
          r.series.map(({ date, value }) => ({ date, value }))
        ).toEqual([
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 200 },
        ]);
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'returns channel metric-detail series and byDay keyed by the requested UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.checkCoverage as any).mockResolvedValue([
          { date: new Date('2026-06-01T00:00:00.000Z') },
        ]);
        (
          analyticsRepository.getChannelAnalyticsSnapshots as any
        ).mockResolvedValue([
          {
            integrationId: 'i1',
            metric: 'impressions',
            value: 100,
            date: new Date('2026-06-01T00:00:00.000Z'),
          },
        ]);
        (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue(
          []
        );

        const r = await service.getChannelMetric(
          mockOrg as any,
          'i1',
          'impressions',
          '2026-06-01',
          '2026-06-01',
          false
        );

        expect(r.series).toEqual([{ date: '2026-06-01', value: 100 }]);
        expect(r.byDay).toEqual([{ date: '2026-06-01', value: 100 }]);
      }
    );

    it('retains the first UTC day of metric-detail live fallback on an Asia/Tokyo host', async () => {
      stubHostZone('Asia/Tokyo');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValue([]);
      (integrationService.checkAnalytics as any).mockResolvedValue([
        {
          label: 'Impressions',
          data: [
            { date: '2026-06-01', total: 100 },
            { date: '2026-06-02', total: 200 },
          ],
        },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
        []
      );

      const r = await service.getMetricDetail(
        mockOrg as any,
        'impressions',
        '2026-06-01',
        '2026-06-02',
        ['i1'],
        false
      );

      expect(r.total).toBe(300);
      expect(r.series).toEqual([
        { date: '2026-06-01', value: 100 },
        { date: '2026-06-02', value: 200 },
      ]);
    });

    it('retains the first UTC day of previous-window live fallback on an Asia/Tokyo host', async () => {
      stubHostZone('Asia/Tokyo');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
      ]);
      (analyticsRepository.checkCoverage as any)
        .mockResolvedValueOnce([
          { date: new Date('2026-06-01T00:00:00.000Z') },
          { date: new Date('2026-06-02T00:00:00.000Z') },
        ])
        .mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any)
        .mockResolvedValueOnce([
          {
            integrationId: 'i1',
            metric: 'impressions',
            value: 50,
            date: new Date('2026-06-01T00:00:00.000Z'),
          },
        ])
        .mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValue([
        {
          label: 'Impressions',
          data: [
            { date: '2026-05-30', total: 100 },
            { date: '2026-05-31', total: 200 },
          ],
        },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue(
        []
      );

      const r = await service.getMetricDetail(
        mockOrg as any,
        'impressions',
        '2026-06-01',
        '2026-06-02',
        ['i1'],
        true
      );

      expect(r.total).toBe(50);
      expect(r.previousTotal).toBe(300);
      expect(r.series).toEqual([
        { date: '2026-06-01', value: 50, previousValue: 100 },
        { date: '2026-06-02', value: 0, previousValue: 200 },
      ]);
    });

    it('retains the first UTC day of channel current and previous live fallback on an Asia/Tokyo host', async () => {
      stubHostZone('Asia/Tokyo');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
      (
        analyticsRepository.getChannelAnalyticsSnapshots as any
      ).mockResolvedValue([]);
      (integrationService.checkAnalytics as any)
        .mockResolvedValueOnce([
          {
            label: 'Impressions',
            data: [
              { date: '2026-06-01', total: 100 },
              { date: '2026-06-02', total: 200 },
            ],
          },
        ])
        .mockResolvedValueOnce([
          {
            label: 'Impressions',
            data: [
              { date: '2026-05-30', total: 100 },
              { date: '2026-05-31', total: 200 },
            ],
          },
        ]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue(
        []
      );

      const r = await service.getChannelMetric(
        mockOrg as any,
        'i1',
        'impressions',
        '2026-06-01',
        '2026-06-02',
        true
      );

      expect(r.series).toEqual([
        { date: '2026-06-01', value: 100, previousValue: 100 },
        { date: '2026-06-02', value: 200, previousValue: 200 },
      ]);
      expect(r.byDay).toEqual([
        { date: '2026-06-01', value: 100 },
        { date: '2026-06-02', value: 200 },
      ]);
    });

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'returns overview live-fallback series, sparkline and groups on the requested UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
        (analyticsRepository.getSnapshots as any).mockResolvedValue([]);
        (integrationService.checkAnalytics as any).mockResolvedValue([
          {
            label: 'Impressions',
            data: [
              { date: '2026-06-01', total: 100 },
              { date: '2026-06-02', total: 200 },
            ],
          },
        ]);

        const r = await service.getOverview(
          mockOrg as any,
          '2026-06-01',
          '2026-06-02',
          ['i1'],
          false
        );

        expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 300 });
        expect(r.kpis[0].sparkline).toEqual([
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 200 },
        ]);
        expect(r.series.impressions).toEqual([
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 200 },
        ]);
        const impressionsGroup = r.groups?.find(
          (group) => group.metric === 'group:impressions'
        );
        expect(impressionsGroup?.total).toBe(300);
        expect(
          impressionsGroup?.series.map(({ date, value }) => ({ date, value }))
        ).toEqual([
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 200 },
        ]);
      }
    );

    it.each(['America/Los_Angeles', 'Asia/Tokyo'])(
      'aligns overview previous live-fallback values to the requested UTC days on a %s host',
      async (timeZone) => {
        stubHostZone(timeZone);
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (analyticsRepository.checkCoverage as any).mockResolvedValue([]);
        (analyticsRepository.getSnapshots as any).mockResolvedValue([]);
        (integrationService.checkAnalytics as any)
          .mockResolvedValueOnce([
            {
              label: 'Impressions',
              data: [
                { date: '2026-06-01', total: 100 },
                { date: '2026-06-02', total: 200 },
              ],
            },
          ])
          .mockResolvedValueOnce([
            {
              label: 'Impressions',
              data: [
                { date: '2026-05-30', total: 50 },
                { date: '2026-05-31', total: 60 },
              ],
            },
          ]);

        const r = await service.getOverview(
          mockOrg as any,
          '2026-06-01',
          '2026-06-02',
          ['i1'],
          true
        );

        expect(r.kpis[0]).toMatchObject({
          metric: 'impressions',
          total: 300,
          previousTotal: 110,
        });
        expect(r.series.impressions).toEqual([
          { date: '2026-06-01', value: 100, previousValue: 50 },
          { date: '2026-06-02', value: 200, previousValue: 60 },
        ]);
      }
    );

    it.each([
      ['America/Los_Angeles', '2026-12-16T02:00:00.000Z', '2026-12-16', []],
      ['Asia/Tokyo', '2026-12-15T18:00:00.000Z', '2026-12-15', [{ date: '2026-12-16', total: 999 }]],
    ] as const)(
      'post-detail live fallback keeps the requested UTC days on a %s host',
      async (timeZone, nowIso, expectedDay, extraRows) => {
        stubHostZone(timeZone, new Date(nowIso).getTime());
        (analyticsRepository.findPost as any).mockResolvedValue({
          id: 'post1',
          content: 'Hello world',
          publishDate: d(2024, 1, 2),
          integrationId: 'i1',
          organizationId: 'org1',
          deletedAt: null,
          integration: {
            id: 'i1',
            name: 'Test Channel',
            providerIdentifier: 'instagram',
            picture: null,
          },
        });
        (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
        (postsService.checkPostAnalytics as any).mockResolvedValue([
          {
            label: 'Impressions',
            data: [{ date: expectedDay, total: 100 }, ...extraRows],
          },
        ]);

        const r = await service.getPostDetail(mockOrg as any, 'post1', '30');

        expect(r.metrics.impressions).toEqual([
          { date: expectedDay, value: 100 },
        ]);
      }
    );

    it.each([
      ['America/Los_Angeles', '2026-12-16T02:00:00.000Z', [{ date: '2026-12-16', total: 42 }], '2026-12-16'],
      ['Asia/Tokyo', '2026-12-15T18:00:00.000Z', [{ date: '2026-12-15', total: 42 }, { date: '2026-12-16', total: 99 }], '2026-12-15'],
    ] as const)(
      'refreshChannel persists only requested UTC days on a %s host',
      async (timeZone, nowIso, data, expectedDay) => {
        stubHostZone(timeZone, new Date(nowIso).getTime());
        (analyticsRepository.getIntegrations as any).mockResolvedValue([
          mockIntegration,
        ]);
        (integrationService.checkAnalytics as any).mockResolvedValue([
          { label: 'Likes', data },
        ]);

        const result = await service.refreshChannel(mockOrg as any, 'i1');

        expect(result.persisted).toBe(1);
        expect(analyticsRepository.upsertChannelSnapshot).toHaveBeenCalledTimes(1);
        expect(
          (analyticsRepository.upsertChannelSnapshot as any).mock.calls[0][0]
        ).toMatchObject({
          integrationId: 'i1',
          metric: 'likes',
          value: 42,
          date: new Date(`${expectedDay}T00:00:00.000Z`),
        });
      }
    );
  });

  describe('getOverview (campaign scope, 1.3)', () => {
    const from = '2024-01-01';
    const to = '2024-01-03';

    it('sums only the campaign post snapshots, skips live fallback, sets scope', async () => {
      // The repo returns only campaign A's rows (campaign B shares integration
      // i1 but is filtered out in the repo — see the repository spec).
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date() },
        { id: 'ps2', organizationId: 'org1', postId: 'p2', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 2), createdAt: new Date() },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);

      const r = await service.getOverview(mockOrg as any, from, to, [], false, { campaignIds: ['A'] });

      expect(r.scope).toBe('campaign-posts');
      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 300 });
      expect(r.byChannel[0].integrationId).toBe('i1');
      expect(analyticsRepository.getPostSnapshotsByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), expect.any(Date), undefined,
      );
      // Campaign scope must NOT touch channel snapshots / coverage / live fallback.
      expect(analyticsRepository.getSnapshots).not.toHaveBeenCalled();
      expect(analyticsRepository.checkCoverage).not.toHaveBeenCalled();
      expect(integrationService.checkAnalytics).not.toHaveBeenCalled();
    });

    it('a filter naming only a disabled/deleted channel yields an empty overview (KAN-1409)', async () => {
      // The caller supplied `?integrations=<disabled channel>`. getIntegrations
      // drops disabled/deleted channels, so the filter resolves to nothing. The
      // snapshot reads must not run with the raw id (they would still match the
      // channel's campaign rows and return non-zero KPIs while byChannel and the
      // platform breakdown — resolved through getIntegrations — stay empty).
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'disabled', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date() },
      ]);

      const r = await service.getOverview(
        mockOrg as any, from, to, ['disabled'], false, { campaignIds: ['A'] }
      );

      expect(r.kpis).toEqual([]);
      expect(r.series).toEqual({});
      expect(r.byChannel).toEqual([]);
      expect(r.breakdown.byPlatform).toEqual([]);
      expect(r.derived).toEqual({ engagementRate: null, reachPerFollower: null });
      // Campaign scope is still advertised so clients render the campaign view.
      expect(r.scope).toBe('campaign-posts');
      // An unresolved filter must never widen to the whole campaign.
      expect(analyticsRepository.getPostSnapshotsByCampaigns).not.toHaveBeenCalled();
      expect(analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns).not.toHaveBeenCalled();
    });

    it('passes only the resolved active channels to the campaign snapshot reads (KAN-1409)', async () => {
      // A mixed filter: i1 is active, 'disabled' is not. The reads must see only
      // the resolved id, so the disabled channel's rows can never reach the KPIs.
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date() },
      ]);

      const r = await service.getOverview(
        mockOrg as any, from, to, ['i1', 'disabled'], false, { campaignIds: ['A'] }
      );

      expect(analyticsRepository.getPostSnapshotsByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), expect.any(Date), ['i1'],
      );
      expect(analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), ['i1'],
      );
      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 100 });
      expect(r.byChannel.map((c) => c.integrationId)).toEqual(['i1']);
      // The resolved channel list came from the filter lookup, not a second read.
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
    });

    it('differences cumulative post LEVELS against a prior baseline (R1.4)', async () => {
      // One post, cumulative lifetime levels 100→150→220 across the 3-day
      // window, with a prior level of 90 just before it. The KPI total must be
      // the WINDOW DELTA 220−90 = 130 (the old bug summed the in-window rows =
      // 470), and the trend the per-day deltas [10, 50, 70].
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: du(2024, 1, 1), createdAt: new Date() },
        { id: 'ps2', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 150, date: du(2024, 1, 2), createdAt: new Date() },
        { id: 'ps3', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 220, date: du(2024, 1, 3), createdAt: new Date() },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 90 },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);

      const r = await service.getOverview(mockOrg as any, from, to, [], false, { campaignIds: ['A'] });

      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 130 });
      expect(r.series.impressions.map((p: any) => p.value)).toEqual([10, 50, 70]);
      expect(r.byChannel[0].kpis[0]).toMatchObject({ total: 130 });
      // baseline was read for the current window (before = window start).
      expect(analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), undefined,
      );
    });

    it('keeps a dip-and-recovery KPI equal to the signed daily series', async () => {
      // Acceptance example: baseline 90, levels 100 → 80 → 100. The KPI is the
      // net window delta 10, and the daily deltas 10, −20, 20 sum to the same
      // 10 — a dip must not be silently dropped from the chart.
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: du(2024, 1, 1), createdAt: new Date() },
        { id: 'ps2', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 80, date: du(2024, 1, 2), createdAt: new Date() },
        { id: 'ps3', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: du(2024, 1, 3), createdAt: new Date() },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 90 },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);

      const r = await service.getOverview(mockOrg as any, from, to, [], false, { campaignIds: ['A'] });

      const series = r.series.impressions.map((p: any) => p.value);
      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 10 });
      expect(series).toEqual([10, -20, 20]);
      expect(series.reduce((a, b) => a + b, 0)).toBe(r.kpis[0].total);
    });

    it('leaves the unscoped overview output unchanged (no scope field)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);

      const r = await service.getOverview(mockOrg as any, from, to, ['i1'], false);

      expect(r.scope).toBeUndefined();
      expect(r.kpis[0]).toMatchObject({ metric: 'impressions', total: 100 });
      // 6.1 — granularity is a campaign-scope-only label; the org overview
      // series stays unlabeled.
      expect(r.series.impressions[0].granularity).toBeUndefined();
      expect(analyticsRepository.getPostSnapshotsByCampaigns).not.toHaveBeenCalled();
    });

    it('labels each series point daily (≤90d) or weekly (>90d) under campaign scope (6.1)', async () => {
      const oldDay = dayjs().subtract(200, 'day');
      const recentDay = dayjs().subtract(1, 'day');
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: oldDay.toDate(), createdAt: new Date() },
        { id: 'ps2', organizationId: 'org1', postId: 'p2', integrationId: 'i1', metric: 'impressions', value: 200, date: recentDay.toDate(), createdAt: new Date() },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);

      const r = await service.getOverview(
        mockOrg as any,
        oldDay.format('YYYY-MM-DD'),
        recentDay.format('YYYY-MM-DD'),
        [],
        false,
        { campaignIds: ['A'] },
      );

      const points = r.series.impressions;
      // oldest point (>90d) rides a weekly rollup row; newest (≤90d) is daily.
      expect(points[0].granularity).toBe('weekly');
      expect(points[points.length - 1].granularity).toBe('daily');
    });

    it('counts published posts on channels without analytics snapshots', async () => {
      (analyticsRepository.getPublishedPostActivity as any)
        .mockResolvedValueOnce([
          { integrationId: 'i1', publishDate: d(2024, 1, 2) },
        ])
        .mockResolvedValueOnce([
          { integrationId: 'i2', publishDate: d(2023, 12, 31) },
        ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([
        mockIntegration,
        mockIntegration2,
      ]);

      const r = await service.getOverview(
        mockOrg as any,
        from,
        to,
        [],
        true,
        { campaignIds: ['A'] }
      );

      const posts = r.groups?.find(
        (group) => group.metric === 'group:posts_published'
      );
      expect(posts).toMatchObject({ total: 1, previousTotal: 1 });
      expect(posts?.byChannel).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ integrationId: 'i1', value: 1, previousValue: 0 }),
          expect.objectContaining({ integrationId: 'i2', value: 0, previousValue: 1 }),
        ])
      );
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', ['i1', 'i2']);
    });
  });

  describe('getChannel', () => {
    it('returns overview with channel info', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValueOnce([mockIntegration]).mockResolvedValueOnce([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      const r = await service.getChannel(mockOrg as any, 'i1', '2024-01-01', '2024-01-02', false);
      expect(r.integrationId).toBe('i1');
      expect(r.name).toBe('Test Channel');
      expect(r.identifier).toBe('instagram');
      expect(r.picture).toBe('https://example.com/pic.jpg');
    });

    it('returns empty fields when no integrations found', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const r = await service.getChannel(mockOrg as any, 'i1', '2024-01-01', '2024-01-02', false);
      expect(r.name).toBe('');
      expect(r.identifier).toBe('');
      expect(r.picture).toBeNull();
    });

    it('returns null picture when integration has none', async () => {
      const intNoPic = { ...mockIntegration, picture: null };
      (analyticsRepository.getIntegrations as any).mockResolvedValueOnce([intNoPic]).mockResolvedValueOnce([intNoPic]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      expect((await service.getChannel(mockOrg as any, 'i1', '2024-01-01', '2024-01-02', false)).picture).toBeNull();
    });
  });

  describe('getPosts', () => {
    const from = '2024-01-01';
    const to = '2024-01-03';
    const mkPost = (id: string, intId = 'i1') => ({
      id, content: `Content ${id}`, publishDate: d(2024, 1, 2),
      organizationId: 'org1', integrationId: intId, deletedAt: null,
      integration: { id: intId, name: 'Channel', providerIdentifier: 'insta', picture: null },
    });

    it('uses the LAST snapshot level per (post, metric) — never the sum of rows', async () => {
      // Post-snapshot values are cumulative lifetime levels; a post snapshotted
      // daily must show its latest level (150), not the row sum (250) which
      // inflates by snapshot-day count and biases sort toward older posts.
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'likes', value: 100, date: d(2024, 1, 1) },
        { postId: 'p1', metric: 'likes', value: 150, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1']);
      expect(r.posts[0].metrics).toEqual({ likes: 150 });
    });

    it('keeps campaign metrics unfiltered by channels when no explicit selection is provided', async () => {
      (analyticsRepository.getIntegrations as any).mockImplementation(
        (_orgId: string, ids: string[]) =>
          Promise.resolve(ids.length ? [mockIntegration] : [mockIntegration, mockIntegration2])
      );

      await service.getPosts(
        mockOrg as any,
        from,
        to,
        [],
        undefined,
        undefined,
        1,
        25,
        { campaignIds: ['A'] }
      );

      expect(analyticsRepository.getIntegrations).not.toHaveBeenCalled();
      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toBeUndefined();
    });

    it('returns paginated posts with default page/limit', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1']);
      expect(r.posts).toHaveLength(1);
      expect(r.total).toBe(1);
    });

    it('forwards ascending publish-date order to channel and campaign repositories', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.getPostsByCampaigns as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);
      (analyticsRepository.countPostsByCampaigns as any).mockResolvedValue(1);

      await service.getPosts(mockOrg as any, from, to, ['i1'], 'publishedAt', 'asc');
      await service.getPosts(
        mockOrg as any, from, to, ['i1'], 'publishedAt', 'asc', 1, 20,
        { campaignIds: ['A'] },
      );

      expect((analyticsRepository.findPosts as any).mock.calls[0][8]).toBe('asc');
      expect((analyticsRepository.getPostsByCampaigns as any).mock.calls[0][8]).toBe('asc');
    });

    it('sorts by known metric desc', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
        { postId: 'p2', metric: 'impressions', value: 300, date: d(2024, 1, 2) },
        { postId: 'p3', metric: 'impressions', value: 200, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1'), mkPost('p2'), mkPost('p3')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(3);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'impressions', 'desc', 1, 25);
      expect(r.posts[0].postId).toBe('p2');
      expect(r.posts[1].postId).toBe('p3');
      expect(r.posts[2].postId).toBe('p1');
    });

    it('sorts by known metric asc', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
        { postId: 'p2', metric: 'impressions', value: 300, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1'), mkPost('p2')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(2);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'impressions', 'asc', 1, 25);
      expect(r.posts[0].postId).toBe('p1');
      expect(r.posts[1].postId).toBe('p2');
    });

    it('uses skip/take when sort is unknown metric', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p3')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(3);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'bogus', undefined, 2, 1);
      expect(r.posts).toHaveLength(1);
      expect(r.posts[0].postId).toBe('p3');
    });

    it('returns empty when no posts', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([]);
      (analyticsRepository.countPosts as any).mockResolvedValue(0);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1']);
      expect(r.posts).toHaveLength(0);
      expect(r.total).toBe(0);
    });

    it('handles null content gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([{ ...mkPost('p1'), content: null }]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);
      expect((await service.getPosts(mockOrg as any, from, to, ['i1'])).posts[0].content).toBe('');
    });

    it('paginates sorted results with slice', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
        { postId: 'p2', metric: 'impressions', value: 200, date: d(2024, 1, 2) },
        { postId: 'p3', metric: 'impressions', value: 300, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1'), mkPost('p2'), mkPost('p3')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(3);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'impressions', 'asc', 2, 2);
      expect(r.posts).toHaveLength(1);
      expect(r.posts[0].postId).toBe('p3');
    });

    it('returns empty sorted page when slice empty', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'impressions', 'desc', 2, 25);
      expect(r.posts).toHaveLength(0);
    });

    it('handles empty integrations gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([]);
      (analyticsRepository.countPosts as any).mockResolvedValue(0);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1']);
      expect(r.posts).toHaveLength(0);
      expect(r.total).toBe(0);
    });

    it('campaign scope: supplied ids that resolve to nothing return no posts (KAN-1143)', async () => {
      // A stale link / mistyped id: the caller DID supply a channel filter, but
      // none of the ids resolve to an active org channel. This must match
      // nothing — never fall back to the whole campaign.
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getPostsByCampaigns as any).mockResolvedValue([mkPost('p1')]);
      (analyticsRepository.countPostsByCampaigns as any).mockResolvedValue(1);

      const r = await service.getPosts(
        mockOrg as any, from, to, ['deleted'], undefined, undefined, 1, 20,
        { campaignIds: ['A'] }
      );

      expect(r).toEqual({ posts: [], total: 0 });
      // No campaign-wide read happens at all: the empty resolved filter must
      // short-circuit before the repository is consulted.
      expect(analyticsRepository.getPostSnapshotsByCampaigns).not.toHaveBeenCalled();
      expect(analyticsRepository.getPostsByCampaigns).not.toHaveBeenCalled();
      expect(analyticsRepository.countPostsByCampaigns).not.toHaveBeenCalled();
    });

    it('defaults dir to desc when not provided with valid sort', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
        { postId: 'p2', metric: 'impressions', value: 300, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p1'), mkPost('p2')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(2);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], 'impressions');
      expect(r.posts[0].postId).toBe('p2');
    });

    it('supports custom page/limit without sort', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([mkPost('p2')]);
      (analyticsRepository.countPosts as any).mockResolvedValue(3);
      const r = await service.getPosts(mockOrg as any, from, to, ['i1'], undefined, undefined, 2, 1);
      expect(r.posts).toHaveLength(1);
      expect(r.posts[0].postId).toBe('p2');
    });
    it('marks only pre-window posts as published earlier', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([
        { postId: 'earlier', metric: 'views', value: 25, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.findPosts as any).mockResolvedValue([
        { ...mkPost('earlier'), publishDate: new Date('2023-12-31T12:00:00Z') },
        mkPost('current'),
      ]);
      (analyticsRepository.countPosts as any).mockResolvedValue(2);

      const r = await service.getPosts(mockOrg as any, from, to, ['i1']);

      expect(r.posts).toHaveLength(2);
      expect(r.posts[0]).toMatchObject({
        postId: 'earlier',
        publishedEarlier: true,
        metrics: { views: 25 },
      });
      expect(r.posts[1]).toMatchObject({
        postId: 'current',
        publishedEarlier: false,
      });
    });

    it('uses America/Los_Angeles day boundaries and includes a 21:00 local post', async () => {
      const latePost = {
        ...mkPost('late'),
        publishDate: new Date('2024-01-08T05:00:00Z'),
      };
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.findPosts as any).mockResolvedValue([latePost]);
      (analyticsRepository.countPosts as any).mockResolvedValue(1);

      const r = await service.getPosts(
        mockOrg as any,
        '2024-01-07',
        '2024-01-07',
        ['i1'],
        undefined,
        undefined,
        1,
        25,
        { timezone: 'America/Los_Angeles' }
      );

      const args = (analyticsRepository.findPosts as any).mock.calls[0];
      expect(args[2].toISOString()).toBe('2024-01-07T08:00:00.000Z');
      expect(args[3].toISOString()).toBe('2024-01-08T07:59:59.999Z');
      expect(args[6].toISOString()).toBe('2024-01-07T00:00:00.000Z');
      expect(args[7].toISOString()).toBe('2024-01-07T23:59:59.999Z');
      expect(r.posts[0]).toMatchObject({
        postId: 'late',
        publishedEarlier: false,
      });
    });

    it.each([undefined, 'Invalid/Zone'])(
      'falls back to UTC boundaries when timezone is %s',
      async (timezone) => {
        (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
        (analyticsRepository.getPostSnapshots as any).mockResolvedValue([]);
        (analyticsRepository.findPosts as any).mockResolvedValue([]);
        (analyticsRepository.countPosts as any).mockResolvedValue(0);

        await service.getPosts(
          mockOrg as any,
          from,
          to,
          ['i1'],
          undefined,
          undefined,
          1,
          25,
          { timezone }
        );

        const args = (analyticsRepository.findPosts as any).mock.calls[0];
        expect(args[2].toISOString()).toBe('2024-01-01T00:00:00.000Z');
        expect(args[3].toISOString()).toBe('2024-01-03T23:59:59.999Z');
      }
    );

    it('intersects campaign posts, totals, and metrics with the selected channels', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getPostsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.countPostsByCampaigns as any).mockResolvedValue(0);

      await service.getPosts(
        mockOrg as any,
        from,
        to,
        ['i1', 'i2'],
        undefined,
        undefined,
        1,
        25,
        { campaignIds: ['A'] }
      );

      expect(analyticsRepository.getPostSnapshotsByCampaigns).toHaveBeenCalledWith(
        'org1',
        ['A'],
        expect.any(Date),
        expect.any(Date),
        ['i1']
      );
      const postsArgs = (analyticsRepository.getPostsByCampaigns as any).mock.calls[0];
      expect(postsArgs[1]).toEqual(['A']);
      expect(postsArgs[9]).toEqual(['i1']);
      const countArgs = (analyticsRepository.countPostsByCampaigns as any).mock.calls[0];
      expect(countArgs[1]).toEqual(['A']);
      expect(countArgs[6]).toEqual(['i1']);
    });
  });

  describe('pruneAndRollupSnapshots (UTC ISO-week bucketing, KAN-815)', () => {
    it('rolls a Monday snapshot into its own week in both rollups', async () => {
      // 2020-12-07T00:00:00Z is a Monday. On a Pacific (UTC-8) host it is
      // Sunday 16:00 local, so a local startOf('isoWeek') buckets it into the
      // previous week (2020-11-30) instead of its own (2020-12-07).
      const monday = new RealDate('2020-12-07T00:00:00.000Z');

      (analyticsRepository.findPostSnapshotsBefore as any).mockResolvedValueOnce([
        { postId: 'p1', integrationId: 'i1', metric: 'views', value: 42, date: monday },
      ]);
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValueOnce([
        { integrationId: 'i1', metric: 'impressions', value: 7, date: monday },
      ]);

      vi.stubGlobal('Date', PacificDate);
      try {
        await service.pruneAndRollupSnapshots('org1');
      } finally {
        vi.unstubAllGlobals();
      }

      const postWeeklyRows = (analyticsRepository.replaceRolledUpPostSnapshots as any)
        .mock.calls[0][3];
      expect(postWeeklyRows).toHaveLength(1);
      expect(postWeeklyRows[0].date.toISOString()).toBe('2020-12-07T00:00:00.000Z');

      const channelWeeklyRows = (analyticsRepository.replaceRolledUpSnapshots as any)
        .mock.calls[0][2];
      expect(channelWeeklyRows).toHaveLength(1);
      expect(channelWeeklyRows[0].date.toISOString()).toBe('2020-12-07T00:00:00.000Z');
    });

    it('computes both rollup cutoffs as UTC days instead of server-local days', async () => {
      // 2026-11-01 23:30 America/Los_Angeles (PST, after the fall-back):
      // snapshot rows are UTC days, so both cutoffs must land on UTC midnight.
      const now = new Date('2026-11-02T07:30:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        await service.pruneAndRollupSnapshots('org1');
      } finally {
        vi.useRealTimers();
      }

      const postCutoff = (analyticsRepository.findPostSnapshotsBefore as any)
        .mock.calls[0][2];
      const dailyCutoff = (analyticsRepository.findChannelSnapshotsBefore as any)
        .mock.calls[0][1];
      expect(postCutoff.toISOString()).toBe('2026-08-04T00:00:00.000Z');
      expect(dailyCutoff.toISOString()).toBe(
        dayjs.utc(now).subtract(548 * 24, 'hour').startOf('day').toISOString()
      );
    });
  });

  describe('getPostDetail', () => {
    const mkPostDetail = (del: Date | null = null, content = 'Hello world') => ({
      id: 'post1', content, publishDate: d(2024, 1, 2),
      integrationId: 'i1', organizationId: 'org1', deletedAt: del,
      integration: { id: 'i1', name: 'Test Channel', providerIdentifier: 'instagram', picture: null },
    });

    it('returns post with metrics grouped by metric', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([
        { postId: 'post1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
        { postId: 'post1', metric: 'impressions', value: 200, date: d(2024, 1, 3) },
        { postId: 'post1', metric: 'likes', value: 10, date: d(2024, 1, 2) },
      ]);
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.postId).toBe('post1');
      expect(r.metrics.impressions).toHaveLength(2);
      expect(r.metrics.likes).toHaveLength(1);
    });

    it('throws NotFoundException when post not found', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(null);
      await expect(service.getPostDetail(mockOrg as any, 'nope')).rejects.toThrow(NotFoundException);
    });

    it('returns empty metrics when no snapshots', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      expect((await service.getPostDetail(mockOrg as any, 'post1')).metrics).toEqual({});
    });

    it('returns integration info', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.integration.name).toBe('Test Channel');
      expect(r.integration.identifier).toBe('instagram');
    });

    it('returns snapshots directly without calling live fallback', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([
        { postId: 'post1', metric: 'impressions', value: 100, date: d(2024, 1, 2) },
      ]);
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.metrics.impressions).toHaveLength(1);
      expect(postsService.checkPostAnalytics).not.toHaveBeenCalled();
    });

    it('calls live fallback when snapshots empty and converts live data', async () => {
      const recentDate = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      (postsService.checkPostAnalytics as any).mockResolvedValue([
        { label: 'Likes', data: [{ total: '50', date: recentDate }] },
      ]);
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(postsService.checkPostAnalytics).toHaveBeenCalledWith('org1', 'post1', 30);
      expect(r.metrics.likes).toBeDefined();
      expect(r.metrics.likes[0].value).toBe(50);
    });

    it('handles empty snapshots with failing live fallback gracefully', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      (postsService.checkPostAnalytics as any).mockRejectedValue(new Error('API down'));
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.metrics).toEqual({});
      expect(ioRedis.set).toHaveBeenCalledWith(
        'integration-failed:org1:post1:30',
        '1',
        'EX',
        expect.any(Number)
      );
    });

    it('skips the live fallback while the failure marker is set', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      (ioRedis.get as any).mockResolvedValueOnce('1');
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.metrics).toEqual({});
      expect(postsService.checkPostAnalytics).not.toHaveBeenCalled();
    });

    it('handles live fallback returning missing gracefully', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      (postsService.checkPostAnalytics as any).mockResolvedValue({ missing: true });
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.metrics).toEqual({});
    });

    it('handles live fallback returning non-array gracefully', async () => {
      (analyticsRepository.findPost as any).mockResolvedValue(mkPostDetail());
      (analyticsRepository.getPostDetailSnapshots as any).mockResolvedValue([]);
      (postsService.checkPostAnalytics as any).mockResolvedValue(undefined);
      const r = await service.getPostDetail(mockOrg as any, 'post1');
      expect(r.metrics).toEqual({});
    });
  });

  describe('getMetricDetail', () => {
    const from = '2024-01-01';
    const to = '2024-01-03';

    it('returns metric detail with compare=false', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false);
      expect(r.metric).toBe('impressions');
      expect(r.total).toBe(300);
      expect(r.previousTotal).toBeNull();
      expect(r.series).toHaveLength(3);
      expect(r.movers).toEqual({ up: [], down: [] });
    });

    it('campaign scope: total is the window delta of post LEVELS, matching the overview KPI (R1.5)', async () => {
      // Same fixture as the overview R1.4 test: cumulative levels 100→150→220
      // with a prior baseline of 90 ⇒ total 130, series [10,50,70].
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: du(2024, 1, 1), createdAt: new Date() },
        { id: 'ps2', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 150, date: du(2024, 1, 2), createdAt: new Date() },
        { id: 'ps3', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 220, date: du(2024, 1, 3), createdAt: new Date() },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 90 },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);

      const r = await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, [], false, { campaignIds: ['A'] }
      );

      expect(r.total).toBe(130);
      expect(r.series.map((p: any) => p.value)).toEqual([10, 50, 70]);
      expect(r.byChannel[0].value).toBe(130);
      // no live fallback under campaign scope
      expect(integrationService.checkAnalytics).not.toHaveBeenCalled();
    });

    it('campaign scope: previous window uses the explicit filter (or none), not the derived channel set (R1.6)', async () => {
      // No explicit integration filter passed. Current window derives channels
      // from its own snapshots; the previous window must still pass `undefined`
      // so a channel that only posted in the prior window is included.
      (analyticsRepository.getPostSnapshotsByCampaigns as any)
        .mockResolvedValueOnce([
          { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 3), createdAt: new Date() },
        ])
        .mockResolvedValueOnce([
          { id: 'ps2', organizationId: 'org1', postId: 'p2', integrationId: 'i2', metric: 'impressions', value: 80, date: d(2023, 12, 30), createdAt: new Date() },
        ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      // No explicit filter skips the initial integration lookup; the
      // derived-channel lookup then resolves the campaign's channels.
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);

      await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, [], true, { campaignIds: ['A'] }
      );

      const calls = (analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls;
      // current window (call 0) and previous window (call 1) both pass the
      // explicit filter — here `undefined` — as the 5th arg.
      expect(calls[0][4]).toBeUndefined();
      expect(calls[1][4]).toBeUndefined();
    });

    it('campaign scope: derives channels without treating all active channels as an explicit filter', async () => {
      (analyticsRepository.getIntegrations as any).mockImplementation(
        (_orgId: string, ids: string[]) =>
          Promise.resolve(ids.length ? [mockIntegration] : [mockIntegration, mockIntegration2])
      );
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 2), createdAt: new Date() },
      ]);

      const result = await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, [], false, { campaignIds: ['A'] }
      );

      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', ['i1']);
      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toBeUndefined();
      expect(result.byChannel.map((channel) => channel.integrationId)).toEqual(['i1']);
      expect(analyticsRepository.getMetricDetailTopPosts).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date), ['A']
      );
    });

    it('campaign scope: top posts are restricted to the selected campaigns', async () => {
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'pA', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 3), createdAt: new Date() },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([
        { postId: 'pA', integrationId: 'i1', value: 100, post: { content: 'A', publishDate: d(2024, 1, 3) } },
      ]);

      await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, [], false, { campaignIds: ['A'] }
      );

      // The top-posts read must be campaign-scoped, not just channel-scoped —
      // otherwise posts from sibling campaign B on the shared channel leak in.
      expect(analyticsRepository.getMetricDetailTopPosts).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date), ['A']
      );
    });

    it('campaign scope: supplied ids that resolve to nothing match no rows (KAN-1143)', async () => {
      // The explicit filter is supplied but every id is stale/foreign/disabled:
      // the repo must receive [] (IN () ⇒ no rows), never undefined (no filter).
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);

      const r = await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, ['deleted'], false, { campaignIds: ['A'] }
      );

      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toEqual([]);
      expect(r.total).toBe(0);
      expect(r.byChannel).toEqual([]);
      expect(r.topPosts).toEqual([]);
      // Must not derive the campaign's channels from unfiltered rows.
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
    });

    it('campaign scope: a metric-group drill-down on an unresolved filter returns zeros, not 404 (KAN-1409)', async () => {
      // The overview still publishes its (zeroed) groups for an empty filter so
      // the group drill-down reads as empty rather than "Unknown metric group".
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);

      const r = await service.getMetricDetail(
        mockOrg as any, 'group:views', from, to, ['deleted'], false, { campaignIds: ['A'] }
      );

      expect(r.total).toBe(0);
      expect(r.byChannel).toEqual([]);
      expect(r.series.every((point: any) => point.value === 0)).toBe(true);
    });

    it('returns with compare=true and movers (up)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2023, 12, 29) }, { date: d(2023, 12, 30) }, { date: d(2023, 12, 31) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's3', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 50, date: d(2023, 12, 30), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], true);
      expect(r.previousTotal).not.toBeNull();
      expect(r.series[0]).toHaveProperty('previousValue');
      expect(r.movers.up).toEqual([
        {
          integrationId: 'i1',
          name: 'Test Channel',
          identifier: 'instagram',
          providerName: 'Instagram',
          picture: 'https://example.com/pic.jpg',
          value: 100,
          previousValue: 50,
          percentageChange: 100,
        },
      ]);
      expect(r.movers.up[0]).not.toHaveProperty('change');
      expect(r.movers.down).toHaveLength(0);
    });

    it('populates movers.down with negative changes', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 50, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2023, 12, 29) }, { date: d(2023, 12, 30) }, { date: d(2023, 12, 31) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's3', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2023, 12, 30), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], true);
      expect(r.movers.up).toHaveLength(0);
      expect(r.movers.down).toHaveLength(1);
    });

    it('throws NotFoundException for unknown metric', async () => {
      await expect(service.getMetricDetail(mockOrg as any, 'bogus', from, to, ['i1'], false)).rejects.toThrow(NotFoundException);
    });

    it('includes topPosts', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([
        { postId: 'p1', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'Top post', publishDate: d(2024, 1, 2) } },
      ]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false);
      // The drill panel consumes flat rows keyed by integrationId and value;
      // nested integration/metrics objects were the shape mismatch KAN-174 fixed.
      expect(r.topPosts).toEqual([
        {
          postId: 'p1',
          content: 'Top post',
          publishedAt: d(2024, 1, 2).toISOString(),
          value: 50,
          integrationId: 'i1',
        },
      ]);
      expect(r.topPosts[0]).not.toHaveProperty('integration');
      expect(r.topPosts[0]).not.toHaveProperty('metrics');
    });

    it('carries content (first 200 chars) and publishedAt for each top post', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      const longContent = 'a'.repeat(250);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([
        { postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 50, date: du(2024, 1, 2), post: { content: longContent, publishDate: d(2024, 1, 2) } },
        { postId: 'p2', integrationId: 'i1', metric: 'impressions', value: 30, date: du(2024, 1, 3), post: { content: 'Short post', publishDate: d(2024, 1, 3) } },
      ]);

      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false);

      expect(r.topPosts).toEqual([
        {
          postId: 'p1',
          content: 'a'.repeat(200),
          publishedAt: d(2024, 1, 2).toISOString(),
          value: 50,
          integrationId: 'i1',
        },
        {
          postId: 'p2',
          content: 'Short post',
          publishedAt: d(2024, 1, 3).toISOString(),
          value: 30,
          integrationId: 'i1',
        },
      ]);
    });

    it('ranks topPosts by in-window contribution, not lifetime level', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([
        { postId: 'p-old', integrationId: 'i1', metric: 'impressions', value: 1001, date: du(2024, 1, 3), post: { content: 'Old post', publishDate: d(2023, 1, 1) } },
        { postId: 'p-new', integrationId: 'i1', metric: 'impressions', value: 500, date: du(2024, 1, 3), post: { content: 'New post', publishDate: d(2024, 1, 2) } },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations as any).mockResolvedValue([
        { postId: 'p-old', metric: 'impressions', value: 1000 },
      ]);

      const r = await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, ['i1'], false
      );

      expect(r.topPosts.map((p: any) => [p.postId, p.value])).toEqual([
        ['p-new', 500],
        ['p-old', 1],
      ]);
      expect(r.topPosts[0]).toMatchObject({
        content: 'New post',
        publishedAt: d(2024, 1, 2).toISOString(),
        integrationId: 'i1',
      });
      expect(
        analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations
      ).toHaveBeenCalledWith('org1', ['i1'], 'impressions', expect.any(Date));
      expect(analyticsRepository.getMetricDetailTopPosts).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date)
      );
    });

    it('campaign scope: ranks topPosts by in-window delta and keeps campaign filter', async () => {
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { postId: 'p-new', integrationId: 'i1', metric: 'impressions', value: 500, date: du(2024, 1, 3) },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p-old', metric: 'impressions', value: 1000 },
      ]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([
        { postId: 'p-old', integrationId: 'i1', metric: 'impressions', value: 1001, date: du(2024, 1, 3), post: { content: 'Old post', publishDate: d(2023, 1, 1) } },
        { postId: 'p-new', integrationId: 'i1', metric: 'impressions', value: 500, date: du(2024, 1, 3), post: { content: 'New post', publishDate: d(2024, 1, 2) } },
      ]);

      const r = await service.getMetricDetail(
        mockOrg as any, 'impressions', from, to, [], false, { campaignIds: ['A'] }
      );

      expect(r.topPosts.map((p: any) => [p.postId, p.value])).toEqual([
        ['p-new', 500],
        ['p-old', 1],
      ]);
      expect(analyticsRepository.getMetricDetailTopPosts).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date), ['A']
      );
      expect(
        analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns
      ).toHaveBeenCalledWith('org1', ['A'], expect.any(Date), undefined);
    });

    it('getTopPostContributions ranks posts by in-window delta, not lifetime level', async () => {
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([
        { postId: 'p-old', integrationId: 'i1', metric: 'impressions', value: 1001, date: d(2024, 1, 3), post: { content: 'Old', publishDate: d(2023, 1, 1) } },
        { postId: 'p-new', integrationId: 'i1', metric: 'impressions', value: 500, date: d(2024, 1, 3), post: { content: 'New', publishDate: d(2024, 1, 2) } },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations as any).mockResolvedValue([
        { postId: 'p-old', metric: 'impressions', value: 1000 },
      ]);

      const topPosts = await service.getTopPostContributions(
        'org1', ['i1'], 'impressions', d(2024, 1, 1), d(2024, 1, 7)
      );

      expect(topPosts.map((p) => p.postId)).toEqual(['p-new', 'p-old']);
      expect(topPosts[0]).toMatchObject({ postId: 'p-new', value: 500 });
      expect(topPosts[1]).toMatchObject({ postId: 'p-old', value: 1 });
      expect(analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date)
      );
    });

    it('uses live fallback when coverage < threshold', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValue([{ label: 'Impressions', data: [{ date: '2024-01-02', total: 100 }] }]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      expect((await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false)).total).toBe(100);
    });

    it('uses live fallback for prev window with compare=true', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ label: 'Impressions', data: [{ date: '2023-12-30', total: 100 }] }]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], true);
      expect(r.previousTotal).not.toBeNull();
    });

    it('handles empty topPosts gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      expect((await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false)).topPosts).toEqual([]);
    });

    it('handles no integrations gracefully', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      expect((await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false)).byChannel).toHaveLength(0);
    });

    it('handles stock metric kind', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'followers', value: 1000, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'followers', value: 1100, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      expect((await service.getMetricDetail(mockOrg as any, 'followers', from, to, ['i1'], false)).total).toBe(1100);
    });

    it('returns zero series when no snapshots for metric', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1'], false);
      expect(r.total).toBe(0);
      expect(r.series.every((s: any) => s.value === 0)).toBe(true);
    });

    it('handles multiple integrations in byChannel', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i2', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getMetricDetailTopPosts as any).mockResolvedValue([]);
      const r = await service.getMetricDetail(mockOrg as any, 'impressions', from, to, ['i1', 'i2'], false);
      expect(r.byChannel).toHaveLength(2);
      expect(r.byChannel[0].share + r.byChannel[1].share).toBe(100);
    });
  });

  describe('getDayDetail', () => {
    it('returns byChannel and posts for known metric', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'Hello', publishDate: d(2024, 1, 2) } },
      ]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'impressions', ['i1']);
      expect(r.value).toBe(100);
      expect(r.format).toBe('count');
      expect(r.byChannel).toHaveLength(1);
      expect(r.posts).toHaveLength(1);
    });

    it('returns the metric format so the drawer can render percent values', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'upvote_ratio', value: 0.7, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'upvote_ratio', ['i1']);
      expect(r.format).toBe('percent');
    });

    it('campaign scope: day value uses the signed level delta, matching the series dip', async () => {
      // A dip day must drill down to the same negative point the signed campaign
      // series shows: level 80 against a baseline of 100 is −20, not 0.
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 80, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100 },
      ]);
      const r = await service.getDayDetail(
        mockOrg as any, '2024-01-02', 'impressions', ['i1'], { campaignIds: ['A'] }
      );
      expect(r.value).toBe(-20);
      expect(r.byChannel[0].value).toBe(-20);
    });

    it('throws NotFoundException for unknown metric', async () => {
      await expect(service.getDayDetail(mockOrg as any, '2024-01-02', 'bogus', ['i1'])).rejects.toThrow(NotFoundException);
    });

    it('returns zero values when no snapshots', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'impressions', ['i1']);
      expect(r.value).toBe(0);
      expect(r.byChannel[0].value).toBe(0);
      expect(r.posts).toHaveLength(0);
    });

    it('handles multiple integrations', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i2', metric: 'impressions', value: 200, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'impressions', ['i1', 'i2']);
      expect(r.value).toBe(300);
      expect(r.byChannel).toHaveLength(2);
    });

    it('averages percent metrics across channels instead of summing them', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'avg_view_percentage', value: 50, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i2', metric: 'avg_view_percentage', value: 70, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'avg_view_percentage', ['i1', 'i2']);
      expect(r.value).toBe(60);
      expect(r.byChannel.map((c: any) => c.value)).toEqual([50, 70]);
    });

    it('includes integration info in posts', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'Hello', publishDate: d(2024, 1, 2) } },
      ]);
      const r = await service.getDayDetail(mockOrg as any, '2024-01-02', 'impressions', ['i1']);
      expect(r.posts[0].integration?.name).toBe('Test Channel');
    });

    it('campaign scope: limits the day post list to channels derived from the campaign', async () => {
      (analyticsRepository.getIntegrations as any).mockImplementation(
        (_orgId: string, ids: string[]) =>
          Promise.resolve(ids.length ? [mockIntegration] : [mockIntegration, mockIntegration2])
      );
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 2), createdAt: new Date() },
      ]);

      await service.getDayDetail(
        mockOrg as any, '2024-01-02', 'impressions', [], { campaignIds: ['A'] }
      );

      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', ['i1']);
      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toBeUndefined();
      expect(analyticsRepository.getDayPostSnapshots).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date), ['A']
      );
    });

    it('handles post with no matching integration', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getDayAnalyticsSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'Hello', publishDate: d(2024, 1, 2) } },
      ]);
      expect((await service.getDayDetail(mockOrg as any, '2024-01-02', 'impressions', ['i1'])).posts[0].integration).toBeNull();
    });

    it('campaign scope: restricts day post rows to the selected campaigns', async () => {
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { postId: 'pA', integrationId: 'i1', metric: 'impressions', value: 50, date: d(2024, 1, 2) },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([
        { postId: 'pA', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'A', publishDate: d(2024, 1, 2) } },
      ]);

      const r = await service.getDayDetail(
        mockOrg as any, '2024-01-02', 'impressions', [], { campaignIds: ['A'] }
      );

      // The secondary post read must be campaign-scoped, not just channel-scoped
      // — otherwise posts from sibling campaign B on the shared channel leak in.
      expect(analyticsRepository.getDayPostSnapshots).toHaveBeenCalledWith(
        'org1', ['i1'], 'impressions', expect.any(Date), expect.any(Date), ['A']
      );
      expect(r.posts.map((p: any) => p.postId)).toEqual(['pA']);
    });

    it('campaign scope: supplied ids that resolve to nothing return an empty day (KAN-1143)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any, '2024-01-02', 'impressions', ['deleted'], { campaignIds: ['A'] }
      );

      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toEqual([]);
      expect(r.value).toBe(0);
      expect(r.byChannel).toEqual([]);
      expect(r.posts).toEqual([]);
      // Must not derive the campaign's channels from unfiltered rows.
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
    });

    it('campaign scope: an omitted filter still derives all campaign channels', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { id: 'ps1', organizationId: 'org1', postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 2), createdAt: new Date() },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any, '2024-01-02', 'impressions', [], { campaignIds: ['A'] }
      );

      expect((analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0][4]).toBeUndefined();
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', ['i1']);
      expect(r.byChannel).toHaveLength(1);
      expect(r.byChannel[0].integrationId).toBe('i1');
    });

    it('campaign percent drill carries the series post set: two-post day 2 = 0.7', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      const rows = [
        { postId: 'p1', integrationId: 'i1', metric: 'upvote_ratio', value: 0.9, date: d(2026, 1, 1) },
        { postId: 'p2', integrationId: 'i2', metric: 'upvote_ratio', value: 0.5, date: d(2026, 1, 2) },
      ];
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockImplementation(
        async (_org: string, _ids: string[], from: Date, to: Date) =>
          rows.filter((row) => row.date >= from && row.date <= to)
      );
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any,
        '2026-01-02',
        'upvote_ratio',
        ['i1', 'i2'],
        { campaignIds: ['A'], from: '2026-01-01', to: '2026-01-02' }
      );

      expect(r.value).toBeCloseTo(0.7, 10);
      expect(r.byChannel.find((c) => c.integrationId === 'i1')?.value).toBeCloseTo(0.9, 10);
      expect(r.byChannel.find((c) => c.integrationId === 'i2')?.value).toBeCloseTo(0.5, 10);
      // The post set comes from the chart window, not just the clicked day.
      expect(analyticsRepository.getPostSnapshotsByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), expect.any(Date), ['i1', 'i2']
      );
    });

    it('campaign percent drill on a day with no rows equals the carried mean', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      const rows = [
        { postId: 'p1', integrationId: 'i1', metric: 'upvote_ratio', value: 0.9, date: d(2026, 1, 1) },
        { postId: 'p2', integrationId: 'i1', metric: 'upvote_ratio', value: 0.5, date: d(2026, 1, 1) },
      ];
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockImplementation(
        async (_org: string, _ids: string[], from: Date, to: Date) =>
          rows.filter((row) => row.date >= from && row.date <= to)
      );
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any,
        '2026-01-02',
        'upvote_ratio',
        ['i1'],
        { campaignIds: ['A'], from: '2026-01-01', to: '2026-01-02' }
      );

      expect(r.value).toBeCloseTo(0.7, 10);
      expect(r.byChannel[0].value).toBeCloseTo(0.7, 10);
    });

    it('campaign percent drill seeds a first-window day from the pre-window baseline', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { postId: 'p1', integrationId: 'i1', metric: 'upvote_ratio', value: 0.95, date: d(2026, 1, 2) },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'upvote_ratio', value: 0.9 },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any,
        '2026-01-01',
        'upvote_ratio',
        ['i1'],
        { campaignIds: ['A'], from: '2026-01-01', to: '2026-01-02' }
      );

      expect(r.value).toBeCloseTo(0.9, 10);
      expect(analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns).toHaveBeenCalledWith(
        'org1', ['A'], expect.any(Date), ['i1']
      );
    });

    it('campaign count drill keeps its day-only window even when from/to are passed', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([
        { postId: 'p1', integrationId: 'i1', metric: 'impressions', value: 150, date: d(2026, 1, 2) },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([
        { postId: 'p1', metric: 'impressions', value: 100 },
      ]);
      (analyticsRepository.getDayPostSnapshots as any).mockResolvedValue([]);

      const r = await service.getDayDetail(
        mockOrg as any,
        '2026-01-02',
        'impressions',
        ['i1'],
        { campaignIds: ['A'], from: '2026-01-01', to: '2026-01-05' }
      );

      expect(r.value).toBe(50);
      const read = (analyticsRepository.getPostSnapshotsByCampaigns as any).mock.calls[0];
      expect(dayjs(read[2]).format('YYYY-MM-DD')).toBe('2026-01-02');
      expect(dayjs(read[3]).format('YYYY-MM-DD')).toBe('2026-01-02');
    });
  });

  describe('getChannelMetric', () => {
    const from = '2024-01-01';
    const to = '2024-01-03';

    it('returns series with previousValue when compare=true', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2023, 12, 29) }, { date: d(2023, 12, 30) }, { date: d(2023, 12, 31) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([
        { id: 's3', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 50, date: d(2023, 12, 30), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, true);
      expect(r.series[0]).toHaveProperty('previousValue');
      expect(r.byDay).toHaveLength(1);
    });

    it('returns series without previousValue when compare=false', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false);
      expect(r.series[0]).not.toHaveProperty('previousValue');
    });

    it('throws NotFoundException when integration not found', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      await expect(service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for unknown metric', async () => {
      await expect(service.getChannelMetric(mockOrg as any, 'i1', 'bogus', from, to, false)).rejects.toThrow(NotFoundException);
    });

    it('returns topPosts', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([
        { postId: 'p1', value: 50, integrationId: 'i1', metric: 'impressions', post: { content: 'Hello', publishDate: d(2024, 1, 2) } },
      ]);
      expect((await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false)).topPosts).toHaveLength(1);
    });

    it('ranks topPosts by in-window contribution, not lifetime level', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([
        { postId: 'p-old', integrationId: 'i1', metric: 'impressions', value: 1001, date: du(2024, 1, 3), post: { content: 'Old post', publishDate: d(2023, 1, 1) } },
        { postId: 'p-new', integrationId: 'i1', metric: 'impressions', value: 500, date: du(2024, 1, 3), post: { content: 'New post', publishDate: d(2024, 1, 2) } },
      ]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations as any).mockResolvedValue([
        { postId: 'p-old', metric: 'impressions', value: 1000 },
      ]);

      const r = await service.getChannelMetric(
        mockOrg as any, 'i1', 'impressions', from, to, false
      );

      expect(r.topPosts.map((p: any) => [p.postId, p.value])).toEqual([
        ['p-new', 500],
        ['p-old', 1],
      ]);
      expect(r.topPosts[0]).toMatchObject({
        content: 'New post',
        publishedAt: d(2024, 1, 2).toISOString(),
      });
      expect(
        analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations
      ).toHaveBeenCalledWith('org1', ['i1'], 'impressions', expect.any(Date));
      expect(analyticsRepository.getChannelPostSnapshots).toHaveBeenCalledWith(
        'org1', 'i1', 'impressions', expect.any(Date), expect.any(Date)
      );
    });

    it('handles live fallback when coverage < threshold', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValue([{ label: 'Impressions', data: [{ date: '2024-01-02', total: 100 }] }]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      expect((await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false)).series[1].value).toBe(100);
    });

    it('handles live fallback error', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('fail'));
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false);
      expect(r.series.every((s: any) => s.value === 0)).toBe(true);
    });

    it('handles live fallback for prev window with compare=true', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ label: 'Impressions', data: [{ date: '2023-12-30', total: 100 }] }]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, true);
      expect(r.series[0].previousValue).toBe(0);
    });

    it('handles compare=true live fallback error', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([{ id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any }]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('fail'));
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, true);
      expect(r.series[0]).toHaveProperty('previousValue');
    });

    it('returns empty series when no snapshots', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }, { date: d(2024, 1, 3) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false);
      expect(r.series.every((s: any) => s.value === 0)).toBe(true);
      expect(r.byDay).toHaveLength(0);
    });

    it('returns byDay totals', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }]);
      (analyticsRepository.getChannelAnalyticsSnapshots as any).mockResolvedValueOnce([
          { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: du(2024, 1, 1), createdAt: new Date(), integration: {} as any },
          { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: du(2024, 1, 2), createdAt: new Date(), integration: {} as any },
        ]);
      (analyticsRepository.getChannelPostSnapshots as any).mockResolvedValue([]);
      const r = await service.getChannelMetric(mockOrg as any, 'i1', 'impressions', from, to, false);
      expect(r.byDay).toHaveLength(2);
      expect(r.byDay[0]).toMatchObject({ date: '2024-01-01', value: 100 });
      expect(r.byDay[1]).toMatchObject({ date: '2024-01-02', value: 200 });
    });
  });

  describe('exportData', () => {
    it('returns CSV with header and rows', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 200, date: d(2024, 1, 2), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.exportData(mockOrg as any, '2024-01-01', '2024-01-02', ['i1'], 'csv');
      expect(r.contentType).toBe('text/csv');
      expect(r.data).toContain('metric,label,format,total,percentage_change,date,value');
      expect(r.data).toContain('impressions');
    });

    it('returns JSON format', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.exportData(mockOrg as any, '2024-01-01', '2024-01-01', ['i1'], 'json');
      expect(r.contentType).toBe('application/json');
      const parsed = JSON.parse(r.data);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].metric).toBe('impressions');
    });

    it('exports with compare=true', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }, { date: d(2024, 1, 2) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2023, 12, 31) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's2', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 50, date: d(2023, 12, 31), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.exportData(mockOrg as any, '2024-01-01', '2024-01-02', ['i1'], 'json', true);
      const parsed = JSON.parse(r.data);
      expect(parsed).toHaveLength(2);
    });

    it('handles null percentageChange in CSV', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'impressions', value: 100, date: d(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.exportData(mockOrg as any, '2024-01-01', '2024-01-01', ['i1'], 'csv');
      expect(r.data).toContain(',,');
    });

    it('exports averaged percent totals and sparkline values', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration, mockIntegration2]);
      (analyticsRepository.checkCoverage as any).mockResolvedValueOnce([{ date: d(2024, 1, 1) }]);
      (analyticsRepository.getSnapshots as any).mockResolvedValueOnce([
        { id: 's1', organizationId: 'org1', integrationId: 'i1', metric: 'avg_view_percentage', value: 50, date: du(2024, 1, 1), createdAt: new Date(), integration: {} as any },
        { id: 's2', organizationId: 'org1', integrationId: 'i2', metric: 'avg_view_percentage', value: 70, date: du(2024, 1, 1), createdAt: new Date(), integration: {} as any },
      ]);
      const r = await service.exportData(mockOrg as any, '2024-01-01', '2024-01-01', ['i1', 'i2'], 'json');
      const parsed = JSON.parse(r.data);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ metric: 'avg_view_percentage', total: 60, value: 60 });
    });
  });

  // ── L5: Short-link pass-through methods ──

  describe('getLinksForOrg', () => {
    it('delegates to OrgShortLinkSettingsService.getLinksForOrg', async () => {
      const mockLinks = [{ id: 'l1', shortUrl: 'https://sh.rt/a' }];
      (shortLinkSettingsService.getLinksForOrg as any).mockResolvedValue(mockLinks);
      const result = await service.getLinksForOrg('org1');
      expect(shortLinkSettingsService.getLinksForOrg).toHaveBeenCalledWith('org1');
      expect(result).toEqual(mockLinks);
    });
  });

  describe('getAggregatedClicks', () => {
    it('delegates to OrgShortLinkSettingsService.getAggregatedClicks', async () => {
      const from = new Date('2024-01-01');
      const to = new Date('2024-01-07');
      const mockClicks = [{ shortLinkId: 'l1', clicks: 42 }];
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue(mockClicks);
      const result = await service.getAggregatedClicks('org1', from, to);
      expect(shortLinkSettingsService.getAggregatedClicks).toHaveBeenCalledWith('org1', from, to);
      expect(result).toEqual(mockClicks);
    });
  });

  describe('getShortLinks', () => {
    it('uses the latest lifetime click level per link', async () => {
      const from = new Date('2024-01-01');
      const to = new Date('2024-01-07');
      (shortLinkSettingsService.getLinksForOrg as any).mockResolvedValue([
        { id: 'l1', shortUrl: 'https://sh.rt/a', originalUrl: 'https://example.com/a', provider: 'bitly', createdAt: new Date('2024-01-01') },
        { id: 'l2', shortUrl: 'https://sh.rt/b', originalUrl: 'https://example.com/b', provider: 'bitly', createdAt: new Date('2024-01-02') },
      ]);
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([
        { shortLinkId: 'l1', clicks: 100, date: new Date('2024-01-03T12:00:00.000Z') },
        { shortLinkId: 'l1', clicks: 120, date: new Date('2024-01-04T12:00:00.000Z') },
        { shortLinkId: 'l2', clicks: 7, date: new Date('2024-01-05T12:00:00.000Z') },
      ]);

      const result = await service.getShortLinks('org1', from, to);

      expect(shortLinkSettingsService.getLinksForOrg).toHaveBeenCalledWith('org1');
      expect(shortLinkSettingsService.getAggregatedClicks).toHaveBeenCalledWith('org1', from, to);
      expect(result).toHaveLength(2);
      expect(result[0].clicks).toBe(120);
      expect(result[1].clicks).toBe(7);
    });

    it('returns zero clicks for links with no snapshots', async () => {
      (shortLinkSettingsService.getLinksForOrg as any).mockResolvedValue([
        { id: 'l1', shortUrl: 'https://sh.rt/a', originalUrl: 'https://example.com/a', provider: 'bitly', createdAt: new Date() },
      ]);
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([]);

      const result = await service.getShortLinks('org1', new Date('2024-01-01'), new Date('2024-01-07'));

      expect(result[0].clicks).toBe(0);
    });
  });

  describe('getShortLinkTimeseries', () => {
    it('returns daily deltas from per-link lifetime levels and pre-window baselines', async () => {
      const from = new Date('2024-01-01');
      const to = new Date('2024-01-07');
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([
        { shortLinkId: 'l1', date: new Date('2024-01-01T12:00:00.000Z'), clicks: 100 },
        { shortLinkId: 'l2', date: new Date('2024-01-01T12:00:00.000Z'), clicks: 5 },
        { shortLinkId: 'l1', date: new Date('2024-01-02T12:00:00.000Z'), clicks: 120 },
        { shortLinkId: 'l2', date: new Date('2024-01-02T12:00:00.000Z'), clicks: 15 },
        { shortLinkId: 'l1', date: new Date('2024-01-03T12:00:00.000Z'), clicks: 110 },
      ]);
      (shortLinkSettingsService.getLatestClicksBefore as any).mockResolvedValue([
        { shortLinkId: 'l1', clicks: 90 },
        { shortLinkId: 'l2', clicks: 0 },
      ]);

      const result = await service.getShortLinkTimeseries('org1', from, to);

      expect(shortLinkSettingsService.getAggregatedClicks).toHaveBeenCalledWith('org1', from, to);
      expect(shortLinkSettingsService.getLatestClicksBefore).toHaveBeenCalledWith('org1', from);
      expect(result).toEqual([
        { date: '2024-01-01', clicks: 15 },
        { date: '2024-01-02', clicks: 30 },
        { date: '2024-01-03', clicks: 0 },
      ]);
    });

    it('does not attribute pre-window lifetime levels to older links after retention pruning', async () => {
      const from = new Date('2024-01-01');
      const to = new Date('2024-01-07');
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([
        {
          shortLinkId: 'older',
          date: new Date('2024-01-01T12:00:00.000Z'),
          clicks: 5000,
          shortLink: { createdAt: new Date('2023-01-01T12:00:00.000Z') },
        },
        {
          shortLinkId: 'newer',
          date: new Date('2024-01-01T12:00:00.000Z'),
          clicks: 40,
          shortLink: { createdAt: new Date('2024-01-01T12:00:00.000Z') },
        },
        {
          shortLinkId: 'older',
          date: new Date('2024-01-02T12:00:00.000Z'),
          clicks: 5012,
          shortLink: { createdAt: new Date('2023-01-01T12:00:00.000Z') },
        },
        {
          shortLinkId: 'newer',
          date: new Date('2024-01-02T12:00:00.000Z'),
          clicks: 45,
          shortLink: { createdAt: new Date('2024-01-01T12:00:00.000Z') },
        },
      ]);
      (shortLinkSettingsService.getLatestClicksBefore as any).mockResolvedValue([]);

      const result = await service.getShortLinkTimeseries('org1', from, to);

      expect(result).toEqual([
        { date: '2024-01-01', clicks: 40 },
        { date: '2024-01-02', clicks: 17 },
      ]);
    });

    it('labels UTC-midnight snapshots with their stored UTC dates', async () => {
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([
        { shortLinkId: 'link-a', date: new Date('2024-01-01T00:00:00.000Z'), clicks: 10 },
        { shortLinkId: 'link-b', date: new Date('2024-01-02T00:00:00.000Z'), clicks: 15 },
      ]);

      const result = await service.getShortLinkTimeseries(
        'org1',
        new Date('2024-01-01'),
        new Date('2024-01-07'),
      );

      expect(result).toEqual([
        { date: '2024-01-01', clicks: 10 },
        { date: '2024-01-02', clicks: 15 },
      ]);
    });

    it('returns empty array when no snapshots exist', async () => {
      (shortLinkSettingsService.getAggregatedClicks as any).mockResolvedValue([]);

      const result = await service.getShortLinkTimeseries('org1', new Date('2024-01-01'), new Date('2024-01-07'));

      expect(result).toEqual([]);
    });
  });

  describe('getRecommendations (0.1 — real previous-window baseline)', () => {
    const seedCurrent = (impressions: number) => {
      (analyticsRepository.getBestTimeIntegrations as any).mockResolvedValue([
        { id: 'i1', name: 'IG', providerIdentifier: 'instagram', picture: null },
      ]);
      (analyticsRepository.getSnapshots as any).mockResolvedValue([
        { integrationId: 'i1', metric: 'impressions', value: impressions, date: d(2024, 6, 1) },
      ]);
    };

    it('fires "underperforming" when current is well below the real prior window', async () => {
      seedCurrent(500);
      (analyticsRepository.sumFlowMetric as any).mockResolvedValue({ i1: 1000 }); // 500 < 1000*0.75
      const { recommendations: recs } = await service.getRecommendations(mockOrg as any);
      expect(recs.some((r: any) => r.type === 'underperforming')).toBe(true);
    });

    it('does NOT fire when current ≈ prior window (no real decline)', async () => {
      seedCurrent(500);
      (analyticsRepository.sumFlowMetric as any).mockResolvedValue({ i1: 500 }); // 500 !< 375
      const { recommendations: recs } = await service.getRecommendations(mockOrg as any);
      expect(recs.some((r: any) => r.type === 'underperforming')).toBe(false);
    });

    it('does NOT fire when the prior window is empty/below floor (no *0.7 fabrication)', async () => {
      seedCurrent(500);
      (analyticsRepository.sumFlowMetric as any).mockResolvedValue({}); // prev 0 < 100 floor
      const { recommendations: recs } = await service.getRecommendations(mockOrg as any);
      expect(recs.some((r: any) => r.type === 'underperforming')).toBe(false);
    });

    it('keeps a thin best-time slot unnamed and reports the requested timezone', async () => {
      seedCurrent(500);
      (analyticsRepository.getBestTimePosts as any).mockResolvedValue([
        {
          id: 'p1',
          publishDate: new Date('2024-01-07T20:00:00.000Z'),
          integrationId: 'i1',
          lastViews: 10,
          lastLikes: 0,
          lastComments: 0,
        },
      ]);

      const { recommendations: recs } = await service.getRecommendations(
        mockOrg as any,
        'Asia/Shanghai',
      );
      const recommendation = recs.find((r: any) => r.type === 'best_time');

      expect(recommendation.title).toBe('Best time to post');
      expect(recommendation.bestTime).toEqual({
        day: null,
        hour: null,
        tz: 'Asia/Shanghai',
        sampleSize: 1,
      });
    });

    it('reports the full heatmap sample instead of a single thin slot', async () => {
      seedCurrent(500);
      const spreadPosts = Array.from({ length: 6 }, (_, hour) => ({
        id: `spread-${hour}`,
        publishDate: new Date(Date.UTC(2024, 0, 1, hour)),
        integrationId: 'i1',
        lastViews: 10 + hour,
        lastLikes: 0,
        lastComments: 0,
      }));
      (analyticsRepository.getBestTimePosts as any).mockResolvedValue(spreadPosts);

      const { recommendations: recs } = await service.getRecommendations(
        mockOrg as any,
        'UTC',
      );
      const recommendation = recs.find((r: any) => r.type === 'best_time');

      expect(recommendation.title).toBe('Best time to post');
      expect(recommendation.bestTime).toEqual({
        day: null,
        hour: null,
        tz: 'UTC',
        sampleSize: 6,
      });
    });

    it('names a well-sampled slot when single-post slots have a higher average', async () => {
      seedCurrent(500);
      const oneOffPosts = Array.from({ length: 10 }, (_, hour) => ({
        id: `thin-${hour}`,
        publishDate: new Date(Date.UTC(2024, 0, 1, hour)),
        integrationId: 'i1',
        lastViews: 1000 + hour,
        lastLikes: 0,
        lastComments: 0,
      }));
      const reliablePosts = Array.from({ length: 12 }, (_, index) => ({
        id: `reliable-${index}`,
        publishDate: new Date(Date.UTC(2024, 0, 3, 12)),
        integrationId: 'i1',
        lastViews: 10,
        lastLikes: 0,
        lastComments: 0,
      }));
      (analyticsRepository.getBestTimePosts as any).mockResolvedValue([
        ...oneOffPosts,
        ...reliablePosts,
      ]);

      const { recommendations: recs } = await service.getRecommendations(
        mockOrg as any,
        'UTC',
      );
      const recommendation = recs.find((r: any) => r.type === 'best_time');

      expect(recommendation.title).toBe('Best time to post: Wednesday at 12:00');
      expect(recommendation.bestTime).toEqual({
        day: 3,
        hour: 12,
        tz: 'UTC',
        sampleSize: 22,
      });
    });
  });

  // ── 6.2: engagement-rate derived metrics (pure math) ──
  describe('computeDerivedMetrics (6.2)', () => {
    const snap = (metric: string, value: number) => ({
      integrationId: 'i1', metric, value, date: d(2024, 1, 1),
    });

    it('computes engagement rate = (likes+comments+shares)/impressions', () => {
      const r = computeDerivedMetrics([
        snap('impressions', 1000),
        snap('likes', 50),
        snap('comments', 30),
        snap('shares', 20),
      ]);
      expect(r.engagementRate).toBeCloseTo(0.1); // 100/1000
    });

    it('computes reach-per-follower = reach/followers', () => {
      const r = computeDerivedMetrics([
        snap('reach', 2000),
        snap('followers', 500),
      ]);
      expect(r.reachPerFollower).toBeCloseTo(4); // 2000/500
    });

    it('returns null (NOT 0) for engagement rate when impressions are 0/missing', () => {
      const r = computeDerivedMetrics([snap('likes', 50)]);
      expect(r.engagementRate).toBeNull();
    });

    it('returns null (NOT 0) for reach-per-follower when followers are 0/missing', () => {
      const r = computeDerivedMetrics([snap('reach', 2000)]);
      expect(r.reachPerFollower).toBeNull();
    });

    it('empty input → both null', () => {
      expect(computeDerivedMetrics([])).toEqual({ engagementRate: null, reachPerFollower: null });
    });

    it('surfaces derived on the overview response (org-wide + per-channel)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getSnapshots as any).mockResolvedValue([
        { integrationId: 'i1', metric: 'impressions', value: 1000, date: d(2024, 1, 1) },
        { integrationId: 'i1', metric: 'likes', value: 100, date: d(2024, 1, 1) },
      ]);
      const r = await service.getOverview(mockOrg as any, '2024-01-01', '2024-01-02', ['i1'], false);
      expect(r.derived).toBeDefined();
      expect(r.derived!.engagementRate).toBeCloseTo(0.1);
      expect(r.byChannel[0].derived).toBeDefined();
      expect(r.byChannel[0].derived!.engagementRate).toBeCloseTo(0.1);
    });
  });

  // ── 6.4: best-time v2 (tz + confidence) ──
  describe('getBestTimeData (6.4)', () => {
    const seedPost = (isoUtc: string) => ({
      id: 'p' + isoUtc, publishDate: new Date(isoUtc), integrationId: 'i1',
      lastViews: 10, lastLikes: 0, lastComments: 0,
    });

    beforeEach(() => {
      (analyticsRepository.getBestTimeIntegrations as any).mockResolvedValue([
        { id: 'i1', name: 'IG', providerIdentifier: 'instagram', picture: null },
      ]);
      (analyticsRepository.getBestTimeSnapshots as any).mockResolvedValue([]);
    });

    it('tz shifts the bucket by the zone offset vs UTC', async () => {
      // 2024-01-02T02:00Z → in America/New_York (UTC-5) that is 2024-01-01 21:00
      (analyticsRepository.getBestTimePosts as any).mockResolvedValue([
        seedPost('2024-01-02T02:00:00.000Z'),
      ]);

      const utcRes = await service.getBestTimeData('org1', ['i1'], 'UTC');
      const nyRes = await service.getBestTimeData('org1', ['i1'], 'America/New_York');

      const utcSlot = utcRes.heatmap.find((h) => h.postCount > 0)!;
      const nySlot = nyRes.heatmap.find((h) => h.postCount > 0)!;

      expect(utcSlot.hour).toBe(2);
      expect(nySlot.hour).toBe(21); // shifted back 5 hours
      expect(nySlot.day).not.toBe(utcSlot.day); // crossed midnight → prev day
    });

    it('flags low-sample slots with a confidence tier', async () => {
      (analyticsRepository.getBestTimePosts as any).mockResolvedValue([
        seedPost('2024-01-02T02:00:00.000Z'), // 1 post at that slot → low
      ]);
      const res = await service.getBestTimeData('org1', ['i1'], 'UTC');
      const slot = res.heatmap.find((h) => h.postCount === 1)!;
      expect(slot.confidence).toBe('low');
      const empty = res.heatmap.find((h) => h.postCount === 0)!;
      expect(empty.confidence).toBe('none');
    });

    it('bestTimeConfidence thresholds', () => {
      expect(bestTimeConfidence(0)).toBe('none');
      expect(bestTimeConfidence(1)).toBe('low');
      expect(bestTimeConfidence(4)).toBe('medium');
      expect(bestTimeConfidence(10)).toBe('high');
    });
  });

  // ── 6.6: data-health panel ──
  describe('getDataHealth (6.6)', () => {
    it('labels unsupported providers and returns stale and connection states', async () => {
      (integrationService.getIntegrationsHealth as any).mockResolvedValue([
        { id: 'i1', name: 'IG', providerIdentifier: 'instagram', providerVersion: 'v1', picture: null, refreshNeeded: false, disabled: false },
        { id: 'i2', name: 'Disc', providerIdentifier: 'discord', providerVersion: 'v1', picture: null, refreshNeeded: false, disabled: false },
        { id: 'i3', name: 'Paused FB', providerIdentifier: 'facebook', providerVersion: 'v1', picture: null, refreshNeeded: false, disabled: true },
        { id: 'i4', name: 'Disconnected FB', providerIdentifier: 'facebook', providerVersion: 'v1', picture: null, refreshNeeded: true, disabled: false },
      ]);
      // i1 has 4 distinct covered days in the 7-day window
      (analyticsRepository.checkCoverage as any).mockResolvedValue([
        { integrationId: 'i1', date: d(2024, 1, 1) },
        { integrationId: 'i1', date: d(2024, 1, 2) },
        { integrationId: 'i1', date: d(2024, 1, 3) },
        { integrationId: 'i1', date: d(2024, 1, 4) },
      ]);
      // i1's last snapshot is old → stale
      (analyticsRepository.getLastSnapshotDates as any).mockResolvedValue([
        { integrationId: 'i1', date: d(2020, 1, 1) },
      ]);
      (analyticsRepository.getLastSyncedDates as any).mockResolvedValue([
        { integrationId: 'i1', createdAt: new Date('2024-01-04T12:30:00.000Z') },
      ]);

      const rows = await service.getDataHealth(mockOrg as any);
      const i1 = rows.find((r) => r.integrationId === 'i1')!;
      const i2 = rows.find((r) => r.integrationId === 'i2')!;

      expect(i1.supportsAnalytics).toBe(true);
      expect(i1.coverage).toBeCloseTo(4 / 7);
      expect(i1.stale).toBe(true);
      expect(i1.lastSyncedAt).toBe('2024-01-04T12:30:00.000Z');
      expect(i2.lastSyncedAt).toBeNull();
      // unsupported channel is labeled, not zeroed as "broken"
      expect(i2.supportsAnalytics).toBe(false);
      expect(i2.coverage).toBe(0);
      expect(i2.stale).toBe(false);
      expect(i2.lastSnapshotDate).toBeNull();
      expect(i1.refreshNeeded).toBe(false);
      expect(i1.disabled).toBe(false);
      expect(rows.find((r) => r.integrationId === 'i3')?.disabled).toBe(true);
      expect(rows.find((r) => r.integrationId === 'i4')?.refreshNeeded).toBe(true);
      for (const row of rows) {
        expect(row).not.toHaveProperty('token');
        expect(row).not.toHaveProperty('refreshToken');
      }
      expect(analyticsRepository.getBestTimeIntegrations).not.toHaveBeenCalled();
    });

    it('empty org → empty array', async () => {
      (integrationService.getIntegrationsHealth as any).mockResolvedValue([]);
      expect(await service.getDataHealth(mockOrg as any)).toEqual([]);
    });
  });

  // ── 6.7: on-demand channel refresh ──
  describe('refreshChannel (6.7)', () => {
    it('persists the returned series via upsertChannelSnapshot', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (integrationService.checkAnalytics as any).mockResolvedValue([
        { label: 'Likes', data: [{ date: dayjs().format('YYYY-MM-DD'), total: 42 }] },
      ]);

      const result = await service.refreshChannel(mockOrg as any, 'i1');

      expect(integrationService.checkAnalytics).toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshot).toHaveBeenCalledTimes(1);
      expect((analyticsRepository.upsertChannelSnapshot as any).mock.calls[0][0]).toMatchObject({
        integrationId: 'i1', metric: 'likes', value: 42,
      });
      expect(result.persisted).toBe(1);
    });

    it('bypasses only the failure backoff so a marker cannot block manual recovery', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (integrationService.checkAnalytics as any).mockResolvedValue([]);

      await service.refreshChannel(mockOrg as any, 'i1');

      expect(integrationService.checkAnalytics).toHaveBeenCalledWith(
        mockOrg,
        'i1',
        '30',
        false,
        true
      );
    });

    it('404s an unknown integration', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      await expect(service.refreshChannel(mockOrg as any, 'nope')).rejects.toThrow(NotFoundException);
    });

    it('surfaces provider errors as a 502 (never swallowed)', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (integrationService.checkAnalytics as any).mockRejectedValue(new Error('provider down'));
      await expect(service.refreshChannel(mockOrg as any, 'i1')).rejects.toMatchObject({ status: 502 });
    });
  });

  // ── 7.4: content-attribute intelligence (pure fn + service) ──
  describe('computeContentInsights (7.4)', () => {
    const post = (over: Partial<{ image: string | null; content: string; campaignId: string | null; publishDate: Date; engagement: number }>) => ({
      image: null, content: '', campaignId: null, publishDate: d(2024, 1, 1), engagement: 0, ...over,
    });

    it('surfaces a bucket that outperforms the org mean with ≥5 samples', () => {
      const posts = [
        // 5 video posts averaging 1000 engagement
        ...Array.from({ length: 5 }, () => post({ image: JSON.stringify([{ path: 'a.mp4' }]), engagement: 1000 })),
        // 5 image posts averaging 100 engagement
        ...Array.from({ length: 5 }, () => post({ image: JSON.stringify([{ path: 'a.jpg' }]), engagement: 100 })),
      ];
      const { findings } = computeContentInsights(posts);
      const video = findings.find((f) => f.dimension === 'media' && f.bucket === 'video');
      expect(video).toBeDefined();
      expect(video!.direction).toBe('up');
      expect(video!.sampleSize).toBe(5);
      expect(video!.ratio).toBeGreaterThan(1);
    });

    it('suppresses under-sampled buckets (<5)', () => {
      const posts = [
        ...Array.from({ length: 3 }, () => post({ image: JSON.stringify([{ path: 'a.mp4' }]), engagement: 5000 })),
        ...Array.from({ length: 6 }, () => post({ image: JSON.stringify([{ path: 'a.jpg' }]), engagement: 100 })),
      ];
      const { findings } = computeContentInsights(posts);
      expect(findings.some((f) => f.bucket === 'video')).toBe(false); // only 3 samples
    });

    it('zero posts → empty findings', () => {
      expect(computeContentInsights([])).toEqual({ findings: [], totalPosts: 0, orgMean: 0 });
    });

    it('parses Post.image defensively (malformed JSON → no media, no throw)', () => {
      const posts = Array.from({ length: 5 }, () => post({ image: 'not-json{', engagement: 500 }));
      const { findings, totalPosts } = computeContentInsights(posts);
      expect(totalPosts).toBe(5);
      // all fall in the "none" media bucket; no crash
      expect(findings.every((f) => f.bucket !== 'video')).toBe(true);
    });

    it('service delegates to the repo + pure fn', async () => {
      (analyticsRepository.getContentInsightPosts as any).mockResolvedValue([
        { id: 'p1', content: 'hi', image: null, campaignId: null, publishDate: d(2024, 1, 1), lastViews: 5, lastLikes: 5, lastComments: 0 },
      ]);
      const r = await service.getContentInsights(mockOrg as any);
      expect(analyticsRepository.getContentInsightPosts).toHaveBeenCalled();
      expect(r.totalPosts).toBe(1);
      expect(r.orgMean).toBe(10);
    });
  });

  // ── 7.5: LLM-narrated summary (no-provider rule + stubbed model) ──
  describe('narrate (7.5)', () => {
    it('AI-off org → standard "AI not configured" error, no generateText call', async () => {
      aiModelProvider.resolveConfigForScope.mockResolvedValue(null);
      await expect(service.narrate(mockOrg as any, '2024-01-01', '2024-01-07'))
        .rejects.toThrow(/AI is not configured/);
      expect(aiModelProvider.generateText).not.toHaveBeenCalled();
    });

    it('with an active provider, assembles context and returns the narrative', async () => {
      aiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
      aiModelProvider.generateText.mockResolvedValue('Your impressions grew.');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository.getSnapshots as any).mockResolvedValue([
        { integrationId: 'i1', metric: 'impressions', value: 1000, date: d(2024, 1, 1) },
      ]);
      (analyticsRepository.getContentInsightPosts as any).mockResolvedValue([]);
      (analyticsRepository.listAnomalies as any).mockResolvedValue([]);

      const r = await service.narrate(mockOrg as any, '2024-01-01', '2024-01-07');
      expect(aiModelProvider.generateText).toHaveBeenCalledWith(
        'utility', expect.any(String), expect.objectContaining({ orgId: 'org1' }),
      );
      expect(r.narrative).toBe('Your impressions grew.');
    });

    it('scopes overview, content insights and anomalies to the selected channel', async () => {
      aiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
      aiModelProvider.generateText.mockResolvedValue('Scoped narrative.');
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration2]);
      (analyticsRepository.getSnapshots as any).mockResolvedValue([]);
      (analyticsRepository.getContentInsightPosts as any).mockResolvedValue([]);
      (analyticsRepository.listAnomalies as any).mockResolvedValue([]);

      await service.narrate(mockOrg as any, '2024-01-01', '2024-01-07', ['i2']);

      expect(analyticsRepository.getSnapshots).toHaveBeenCalledWith(
        'org1', ['i2'], expect.any(Date), expect.any(Date),
      );
      expect(analyticsRepository.getContentInsightPosts).toHaveBeenCalledWith(
        'org1',
        expect.any(Date),
        expect.objectContaining({ integrationIds: ['i2'], campaignIds: undefined }),
      );
      expect(analyticsRepository.listAnomalies).toHaveBeenCalledWith(
        'org1',
        expect.objectContaining({
          integrationIds: ['i2'],
          from: expect.any(Date),
          to: expect.any(Date),
        }),
      );
      const prompt = aiModelProvider.generateText.mock.calls[0][1] as string;
      expect(prompt).toContain('"integrations":["i2"]');
    });

    it('scopes content to the selected campaign and omits channel-level anomalies', async () => {
      aiModelProvider.resolveConfigForScope.mockResolvedValue({ providerId: 'openai' });
      aiModelProvider.generateText.mockResolvedValue('Campaign narrative.');
      (analyticsRepository.getPostSnapshotsByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns as any).mockResolvedValue([]);
      (analyticsRepository.getContentInsightPosts as any).mockResolvedValue([]);

      const campaignId = '11111111-1111-4111-8111-111111111111';
      await service.narrate(mockOrg as any, '2024-01-01', '2024-01-07', [], {
        campaignIds: [campaignId],
      });

      expect(analyticsRepository.getContentInsightPosts).toHaveBeenCalledWith(
        'org1',
        expect.any(Date),
        expect.objectContaining({ campaignIds: [campaignId] }),
      );
      // Anomalies have no campaign association, so they must not be presented
      // as campaign activity.
      expect(analyticsRepository.listAnomalies).not.toHaveBeenCalled();
      const prompt = aiModelProvider.generateText.mock.calls[0][1] as string;
      expect(prompt).toContain(campaignId);
    });
  });

  // R2.5 — a provided alert-rule integrationId must belong to the org.
  describe('alert-rule integrationId org-ownership (R2.5)', () => {
    const UUID = '11111111-1111-4111-8111-111111111111';

    it('createAlertRule throws 400 when integrationId is not the org\'s channel', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository as any).createAlertRule = vi.fn();

      await expect(
        service.createAlertRule('org1', {
          integrationId: UUID,
          metric: 'followers',
          comparator: 'gte',
          threshold: 100,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(analyticsRepository.getIntegrations).toHaveBeenCalledWith('org1', [UUID]);
      expect((analyticsRepository as any).createAlertRule).not.toHaveBeenCalled();
    });

    it('createAlertRule persists when the integrationId belongs to the org', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([mockIntegration]);
      (analyticsRepository as any).createAlertRule = vi.fn().mockResolvedValue({ id: 'r1' });

      const res = await service.createAlertRule('org1', {
        integrationId: mockIntegration.id,
        metric: 'followers',
        comparator: 'gte',
        threshold: 100,
      });
      expect(res).toEqual({ id: 'r1' });
      expect((analyticsRepository as any).createAlertRule).toHaveBeenCalledOnce();
    });

    it('createAlertRule skips the ownership check when no integrationId is given', async () => {
      (analyticsRepository as any).createAlertRule = vi.fn().mockResolvedValue({ id: 'r2' });
      const spy = analyticsRepository.getIntegrations as any;

      await service.createAlertRule('org1', {
        metric: 'followers',
        comparator: 'gte',
        threshold: 100,
      });
      expect(spy).not.toHaveBeenCalled();
      expect((analyticsRepository as any).createAlertRule).toHaveBeenCalledOnce();
    });

    it('updateAlertRule throws 400 for a foreign integrationId before touching the row', async () => {
      (analyticsRepository.getIntegrations as any).mockResolvedValue([]);
      (analyticsRepository as any).updateAlertRule = vi.fn();

      await expect(
        service.updateAlertRule('org1', 'r1', { integrationId: UUID }),
      ).rejects.toThrow(BadRequestException);
      expect((analyticsRepository as any).updateAlertRule).not.toHaveBeenCalled();
    });

    // KAN-1611 — alert rules only evaluate channel snapshots, so post-only
    // metrics must be rejected instead of persisting a rule that never fires.
    it.each(['upvote_ratio', 'unique_impressions'])(
      'createAlertRule throws 400 for the post-only metric %s before persisting',
      async (metric) => {
        (analyticsRepository as any).createAlertRule = vi.fn();

        await expect(
          service.createAlertRule('org1', {
            metric,
            comparator: 'gte',
            threshold: 0,
          }),
        ).rejects.toThrow(BadRequestException);
        expect((analyticsRepository as any).createAlertRule).not.toHaveBeenCalled();
      },
    );

    it.each(['upvote_ratio', 'unique_impressions'])(
      'updateAlertRule throws 400 for the post-only metric %s before touching the row',
      async (metric) => {
        (analyticsRepository as any).updateAlertRule = vi.fn();

        await expect(
          service.updateAlertRule('org1', 'r1', { metric }),
        ).rejects.toThrow(BadRequestException);
        expect((analyticsRepository as any).updateAlertRule).not.toHaveBeenCalled();
      },
    );
  });
});
