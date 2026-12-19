import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { createHostDate } from '@postmill-ai/helpers/testing/host-timezone';

dayjs.extend(utc);

vi.mock('@postmill-ai/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service', () => ({
  OrganizationService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/integrations/refresh.integration.service', () => ({
  RefreshIntegrationService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service', () => ({
  WebhooksService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/watchlist/watchlist.service', () => ({
  WatchlistService: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service', () => ({
  EmailLogService: vi.fn(),
}));

const mockGetCollectionConfigs = vi.fn();
const mockGetLinksForOrg = vi.fn();
const mockUpsertSnapshotsBatch = vi.fn();
const mockPruneSnapshots = vi.fn();

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service',
  () => ({
    OrgShortLinkSettingsService: class {
      getCollectionConfigs = mockGetCollectionConfigs;
      getLinksForOrg = mockGetLinksForOrg;
      upsertSnapshotsBatch = mockUpsertSnapshotsBatch;
      pruneSnapshots = mockPruneSnapshots;
    },
  }),
);

const mockResolveShortLink = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/providers/provider-resolution.service', () => ({
  ProviderResolutionService: class {
    resolveShortLink = mockResolveShortLink;
  },
}));

import { AnalyticsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';

function stubAdapter(overrides: Record<string, any> = {}) {
  return {
    identifier: 'bitly',
    name: 'Bitly',
    capabilities: {
      create: true,
      expand: false,
      statistics: true,
      bulkStatistics: false,
      customDomain: true,
    },
    linkStatistics: vi.fn(),
    validateCredentials: vi.fn(),
    resolveDomain: vi.fn(),
    credentialFields: [] as Array<{
      key: string;
      label: string;
      type: string;
      required: boolean;
    }>,
    authType: 'apiKey',
    ...overrides,
  };
}

function storedConfig(
  identifier: string,
  overrides: Record<string, any> = {},
) {
  return {
    identifier,
    version: 'v1',
    credentials: {},
    customDomain: undefined,
    isActive: false,
    ...overrides,
  };
}

function storedLink(
  id: string,
  shortUrl: string,
  provider = 'bitly',
  providerVersion: string | null = 'v1',
) {
  return { id, shortUrl, provider, providerVersion };
}

describe('AnalyticsActivity — short-link snapshots', () => {
  let activity: AnalyticsActivity;
  let shortLinkSettingsService: {
    getCollectionConfigs: ReturnType<typeof vi.fn>;
    getLinksForOrg: ReturnType<typeof vi.fn>;
    upsertSnapshotsBatch: ReturnType<typeof vi.fn>;
    pruneSnapshots: ReturnType<typeof vi.fn>;
  };
  let resolution: { resolveShortLink: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});

    shortLinkSettingsService = {
      getCollectionConfigs: mockGetCollectionConfigs,
      getLinksForOrg: mockGetLinksForOrg,
      upsertSnapshotsBatch: mockUpsertSnapshotsBatch,
      pruneSnapshots: mockPruneSnapshots,
    };
    resolution = { resolveShortLink: mockResolveShortLink };

    activity = new AnalyticsActivity(
      {} as any, // _analyticsService
      {} as any, // _integrationManager
      {} as any, // _orgProviderConfigManager
      {} as any, // _organizationService
      {} as any, // _integrationService
      {} as any, // _refreshIntegrationService
      {} as any, // _webhooksService
      {} as any, // _watchlistService
      shortLinkSettingsService as any,
      resolution as any,
      {} as any, // _emailLogService
      {} as any, // _notificationService
    );
  });

  // ---------------------------------------------------------------------------
  // collectShortLinkSnapshots
  // ---------------------------------------------------------------------------
  describe('collectShortLinkSnapshots', () => {
    const orgId = 'org-1';

    it('no-ops when the org has no stored short-link configuration', async () => {
      mockGetCollectionConfigs.mockResolvedValue([]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).not.toHaveBeenCalled();
      expect(mockGetLinksForOrg).not.toHaveBeenCalled();
    });

    it('no-ops when the org has no short links', async () => {
      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue([]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
    });

    it('collects a historical link through its recorded provider, not the active one', async () => {
      const bitly = stubAdapter({ identifier: 'bitly' });
      const rebrandly = stubAdapter({ identifier: 'rebrandly' });
      const today = dayjs.utc().startOf('day').toDate();

      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', {
          credentials: { apiKey: 'bitly-key' },
          isActive: false,
        }),
        storedConfig('rebrandly', {
          credentials: { apiKey: 'rebrandly-key' },
          isActive: true,
        }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockImplementation((identifier: string) =>
        identifier === 'bitly' ? bitly : rebrandly,
      );
      bitly.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: 'https://example.com/a', clicks: '12' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).toHaveBeenCalledWith('bitly', {
        version: 'v1',
        credentials: { apiKey: 'bitly-key' },
        orgId,
      });
      expect(bitly.linkStatistics).toHaveBeenCalledWith(
        { orgId, credentials: { apiKey: 'bitly-key' }, customDomain: undefined },
        ['https://bit.ly/abc'],
      );
      expect(rebrandly.linkStatistics).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([
        { shortLinkId: 'link-1', organizationId: orgId, date: today, clicks: 12 },
      ]);
    });

    it("keeps each provider's links on its own adapter and credentials", async () => {
      const bitly = stubAdapter({ identifier: 'bitly' });
      const rebrandly = stubAdapter({ identifier: 'rebrandly' });

      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', {
          credentials: { apiKey: 'bitly-key' },
          customDomain: 'bit.ly.my',
        }),
        storedConfig('rebrandly', {
          credentials: { apiKey: 'rebrandly-key' },
          customDomain: 'rebrand.ly.my',
        }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly'),
        storedLink('link-2', 'https://rebrand.ly/def', 'rebrandly'),
      ]);
      mockResolveShortLink.mockImplementation((identifier: string) =>
        identifier === 'bitly' ? bitly : rebrandly,
      );
      bitly.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: '', clicks: '3' },
      ]);
      rebrandly.linkStatistics.mockResolvedValue([
        { short: 'https://rebrand.ly/def', original: '', clicks: '7' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(bitly.linkStatistics).toHaveBeenCalledWith(
        { orgId, credentials: { apiKey: 'bitly-key' }, customDomain: 'bit.ly.my' },
        ['https://bit.ly/abc'],
      );
      expect(rebrandly.linkStatistics).toHaveBeenCalledWith(
        {
          orgId,
          credentials: { apiKey: 'rebrandly-key' },
          customDomain: 'rebrand.ly.my',
        },
        ['https://rebrand.ly/def'],
      );
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledTimes(2);
      expect(mockUpsertSnapshotsBatch.mock.calls.flatMap((call) => call[0])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ shortLinkId: 'link-1', clicks: 3 }),
          expect.objectContaining({ shortLinkId: 'link-2', clicks: 7 }),
        ]),
      );
    });

    it('skips links whose recorded provider has no stored configuration', async () => {
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('rebrandly', { isActive: true }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly'),
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
    });

    it('skips links whose recorded version has no matching configuration', async () => {
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', { version: 'v2', isActive: true }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly', 'v1'),
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
    });

    it('uses the active config when duplicate provider+version rows exist', async () => {
      const adapter = stubAdapter();
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', {
          credentials: { apiKey: 'stale-key' },
          isActive: false,
        }),
        storedConfig('bitly', {
          credentials: { apiKey: 'active-key' },
          isActive: true,
        }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: '', clicks: '4' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).toHaveBeenCalledWith(
        'bitly',
        expect.objectContaining({ credentials: { apiKey: 'active-key' } }),
      );
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        { orgId, credentials: { apiKey: 'active-key' }, customDomain: undefined },
        ['https://bit.ly/abc'],
      );
    });

    it('never falls back to another provider when the recorded provider cannot be resolved', async () => {
      const rebrandly = stubAdapter({ identifier: 'rebrandly' });
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly'),
        storedConfig('rebrandly', { isActive: true }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly'),
      ]);
      mockResolveShortLink.mockImplementation((identifier: string) => {
        if (identifier === 'bitly') throw new Error('Provider retired');
        return rebrandly;
      });

      await activity.collectShortLinkSnapshots(orgId);

      expect(rebrandly.linkStatistics).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        expect.stringContaining('short-link provider bitly@v1 unavailable'),
      );
    });

    it('skips providers without statistics support and still collects the rest', async () => {
      const noStats = stubAdapter({
        identifier: 'bitly',
        capabilities: { create: true, statistics: false },
      });
      const rebrandly = stubAdapter({ identifier: 'rebrandly' });
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly'),
        storedConfig('rebrandly'),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly'),
        storedLink('link-2', 'https://rebrand.ly/def', 'rebrandly'),
      ]);
      mockResolveShortLink.mockImplementation((identifier: string) =>
        identifier === 'bitly' ? noStats : rebrandly,
      );
      rebrandly.linkStatistics.mockResolvedValue([
        { short: 'https://rebrand.ly/def', original: '', clicks: '9' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(noStats.linkStatistics).not.toHaveBeenCalled();
      expect(rebrandly.linkStatistics).toHaveBeenCalledTimes(1);
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([
        {
          shortLinkId: 'link-2',
          organizationId: orgId,
          date: expect.any(Date),
          clicks: 9,
        },
      ]);
    });

    it('skips a provider whose stored configuration is missing required credentials', async () => {
      const adapter = stubAdapter({
        identifier: 'bitly',
        credentialFields: [
          { key: 'apiKey', label: 'API key', type: 'password', required: true },
        ],
      });
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', { credentials: {} }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);

      await activity.collectShortLinkSnapshots(orgId);

      expect(adapter.linkStatistics).not.toHaveBeenCalled();
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
    });

    it('fetches link stats and upserts snapshots', async () => {
      const adapter = stubAdapter();
      const today = dayjs.utc().startOf('day').toDate();

      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', {
          credentials: { apiKey: 'secret' },
          customDomain: 'short.myco.com',
        }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
        storedLink('link-2', 'https://bit.ly/def'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: 'https://example.com/a', clicks: '150' },
        { short: 'https://bit.ly/def', original: 'https://example.com/b', clicks: '0' },
      ]);
      mockUpsertSnapshotsBatch.mockResolvedValue(undefined);

      await activity.collectShortLinkSnapshots(orgId);

      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        {
          orgId,
          credentials: { apiKey: 'secret' },
          customDomain: 'short.myco.com',
        },
        ['https://bit.ly/abc', 'https://bit.ly/def'],
      );
      // N6: a single batched write carrying both rows
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledTimes(1);
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([
        { shortLinkId: 'link-1', organizationId: orgId, date: today, clicks: 150 },
        { shortLinkId: 'link-2', organizationId: orgId, date: today, clicks: 0 },
      ]);
    });

    it('batches links in groups of 20', async () => {
      const adapter = stubAdapter();
      const links = Array.from({ length: 25 }, (_, i) =>
        storedLink(`link-${i}`, `https://bit.ly/${i}`),
      );

      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue(links);
      mockResolveShortLink.mockReturnValue(adapter);

      const stats = links.map((l) => ({
        short: l.shortUrl,
        original: 'https://example.com',
        clicks: '10',
      }));
      adapter.linkStatistics
        .mockResolvedValueOnce(stats.slice(0, 20))
        .mockResolvedValueOnce(stats.slice(20));
      mockUpsertSnapshotsBatch.mockResolvedValue(undefined);

      await activity.collectShortLinkSnapshots(orgId);

      expect(adapter.linkStatistics).toHaveBeenCalledTimes(2);
      // N6: one batched write per batch (25 links → 20 + 5 → 2 batches)
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledTimes(2);
      expect(mockUpsertSnapshotsBatch.mock.calls[0][0]).toHaveLength(20);
      expect(mockUpsertSnapshotsBatch.mock.calls[1][0]).toHaveLength(5);
    });

    it('skips stats entries whose shortUrl does not match any batch link', async () => {
      const adapter = stubAdapter();

      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/unknown', original: '', clicks: '99' },
      ]);
      mockUpsertSnapshotsBatch.mockResolvedValue(undefined);

      await activity.collectShortLinkSnapshots(orgId);

      // unmatched stat → no rows collected → batch called with an empty array
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([]);
    });

    it('parses clicks as integer and defaults to 0 for NaN', async () => {
      const adapter = stubAdapter();
      const today = dayjs.utc().startOf('day').toDate();

      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: '', clicks: 'not-a-number' },
      ]);
      mockUpsertSnapshotsBatch.mockResolvedValue(undefined);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([
        { shortLinkId: 'link-1', organizationId: orgId, date: today, clicks: 0 },
      ]);
    });

    it('never crashes when linkStatistics throws', async () => {
      const adapter = stubAdapter();
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', { credentials: { apiKey: 'bad-key' } }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockRejectedValue(new Error('API rate limit'));

      await expect(
        activity.collectShortLinkSnapshots(orgId),
      ).resolves.toBeUndefined();

      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        expect.stringContaining('short-link snapshot batch failed'),
      );
      expect(mockUpsertSnapshotsBatch).not.toHaveBeenCalled();
    });

    it('propagates errors from getCollectionConfigs (outside the batch try/catch)', async () => {
      mockGetCollectionConfigs.mockRejectedValue(new Error('DB connection lost'));

      await expect(
        activity.collectShortLinkSnapshots(orgId),
      ).rejects.toThrow('DB connection lost');
    });

    it('propagates errors from getLinksForOrg (outside the batch try/catch)', async () => {
      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockRejectedValue(new Error('DB connection lost'));

      await expect(
        activity.collectShortLinkSnapshots(orgId),
      ).rejects.toThrow('DB connection lost');
    });

    it('handles a batch failure and continues to next batch', async () => {
      const adapter = stubAdapter();
      // batchSize is 20, so 21 links = 2 batches (20 + 1)
      const links = Array.from({ length: 21 }, (_, i) =>
        storedLink(`link-${i}`, `https://bit.ly/${i}`),
      );

      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue(links);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics
        .mockRejectedValueOnce(new Error('first batch failed'))
        .mockResolvedValueOnce([
          { short: 'https://bit.ly/20', original: '', clicks: '5' },
        ]);
      mockUpsertSnapshotsBatch.mockResolvedValue(undefined);

      await activity.collectShortLinkSnapshots(orgId);

      expect(adapter.linkStatistics).toHaveBeenCalledTimes(2);
      // first batch threw before any write; only the second batch's write runs
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledTimes(1);
      expect(mockUpsertSnapshotsBatch).toHaveBeenCalledWith([
        {
          shortLinkId: 'link-20',
          organizationId: orgId,
          date: expect.any(Date),
          clicks: 5,
        },
      ]);
      expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
    });

    it('uses empty credentials object when the stored config has no credentials', async () => {
      const adapter = stubAdapter();
      mockGetCollectionConfigs.mockResolvedValue([
        storedConfig('bitly', { credentials: {} }),
      ]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc'),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: '', clicks: '3' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        { orgId, credentials: {}, customDomain: undefined },
        ['https://bit.ly/abc'],
      );
    });

    it('treats a missing recorded provider version as v1', async () => {
      const adapter = stubAdapter();
      mockGetCollectionConfigs.mockResolvedValue([storedConfig('bitly')]);
      mockGetLinksForOrg.mockResolvedValue([
        storedLink('link-1', 'https://bit.ly/abc', 'bitly', null),
      ]);
      mockResolveShortLink.mockReturnValue(adapter);
      adapter.linkStatistics.mockResolvedValue([
        { short: 'https://bit.ly/abc', original: '', clicks: '6' },
      ]);

      await activity.collectShortLinkSnapshots(orgId);

      expect(mockResolveShortLink).toHaveBeenCalledWith(
        'bitly',
        expect.objectContaining({ version: 'v1' }),
      );
      expect(adapter.linkStatistics).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // pruneShortLinkSnapshots
  // ---------------------------------------------------------------------------
  describe('pruneShortLinkSnapshots', () => {
    // 2026-11-01 23:30 America/Los_Angeles (PST, after the Nov 1 fall-back).
    // Pinning the clock keeps these tests independent of when they run; the
    // 90-day window crosses the DST transition, where subtracting hours in
    // local time used to land on a different calendar day than subtracting
    // calendar days. Simulating the Los Angeles host zone matters on UTC CI,
    // where a local-time dayjs() cutoff otherwise matches the UTC one.
    const pinnedNow = new Date('2026-11-02T07:30:00.000Z');
    const expectedCutoff = (days: number) =>
      dayjs.utc(pinnedNow).subtract(days * 24, 'hour').startOf('day').toDate();

    beforeEach(() => {
      // Pin both the fake-timer clock and the real Date constructor captured by
      // createHostDate, so HostDate's no-argument constructor sees pinnedNow.
      vi.spyOn(Date, 'now').mockReturnValue(pinnedNow.getTime());
      vi.useFakeTimers();
      vi.setSystemTime(pinnedNow);
      vi.stubGlobal('Date', createHostDate('America/Los_Angeles'));
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('prunes snapshots older than the default 90-day retention', async () => {
      mockPruneSnapshots.mockResolvedValue({ count: 5 });

      await activity.pruneShortLinkSnapshots('org-1');

      expect(mockPruneSnapshots).toHaveBeenCalledWith('org-1', expect.any(Date));
      const before = mockPruneSnapshots.mock.calls[0][1];
      expect(before.toISOString()).toBe('2026-08-04T00:00:00.000Z');
      expect(before.getTime()).toBe(expectedCutoff(90).getTime());
    });

    it('honors ANALYTICS_POST_RETENTION_DAYS env override', async () => {
      const prev = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = '30';

      try {
        mockPruneSnapshots.mockResolvedValue({ count: 3 });

        await activity.pruneShortLinkSnapshots('org-1');

        const before = mockPruneSnapshots.mock.calls[0][1];
        const expectedBefore = expectedCutoff(30);
        expect(before.getTime()).toBe(expectedBefore.getTime());
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prev;
        }
      }
    });

    it('keeps fractional retention windows in hours on the UTC cutoff', async () => {
      const prev = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = '0.5';

      try {
        mockPruneSnapshots.mockResolvedValue({ count: 0 });

        await activity.pruneShortLinkSnapshots('org-1');

        const before = mockPruneSnapshots.mock.calls[0][1];
        expect(before.toISOString()).toBe('2026-11-01T00:00:00.000Z');
        expect(before.getTime()).toBe(expectedCutoff(0.5).getTime());
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prev;
        }
      }
    });

    it('falls back to 90 days when env override is invalid', async () => {
      const prev = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = 'not-a-number';

      try {
        mockPruneSnapshots.mockResolvedValue({ count: 0 });

        await activity.pruneShortLinkSnapshots('org-1');

        const before = mockPruneSnapshots.mock.calls[0][1];
        const expectedBefore = expectedCutoff(90);
        expect(before.getTime()).toBe(expectedBefore.getTime());
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prev;
        }
      }
    });

    it('falls back to 90 days when env override is empty string', async () => {
      const prev = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = '';

      try {
        mockPruneSnapshots.mockResolvedValue({ count: 0 });

        await activity.pruneShortLinkSnapshots('org-1');

        const before = mockPruneSnapshots.mock.calls[0][1];
        const expectedBefore = expectedCutoff(90);
        expect(before.getTime()).toBe(expectedBefore.getTime());
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prev;
        }
      }
    });

    it('falls back to 90 days when env override is zero or negative', async () => {
      const prev = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = '-5';

      try {
        mockPruneSnapshots.mockResolvedValue({ count: 0 });

        await activity.pruneShortLinkSnapshots('org-1');

        const before = mockPruneSnapshots.mock.calls[0][1];
        const expectedBefore = expectedCutoff(90);
        expect(before.getTime()).toBe(expectedBefore.getTime());
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prev;
        }
      }
    });
  });
});
