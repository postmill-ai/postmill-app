import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

vi.mock('@postmill-ai/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: vi.fn(),
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/prisma.service',
  () => ({
    PrismaService: vi.fn(),
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: vi.fn(),
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({
    IntegrationService: vi.fn(),
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service',
  () => ({
    RefreshIntegrationService: vi.fn(),
  })
);

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics',
  async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
      ...actual,
      normalizeMetric: vi.fn(),
      METRIC_REGISTRY: {
        impressions: { label: 'Impressions', format: 'count', kind: 'flow' },
        followers: { label: 'Followers', format: 'count', kind: 'stock' },
        avg_view_percentage: {
          label: 'Average View Percentage',
          format: 'percent',
          kind: 'flow',
        },
        pin_click_rate: {
          label: 'Pin click rate',
          format: 'percent',
          kind: 'flow',
        },
      },
    };
  }
);

vi.mock(
  '@postmill-ai/nestjs-libraries/integrations/social/provider-capabilities',
  () => ({
    PROVIDER_CAPABILITIES: {
      mastodon: { watchlist: false },
      x: { watchlist: true },
    },
  })
);

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn().mockResolvedValue(undefined),
}));

// Fixtures carry plain token strings; decryption is a pass-through in this spec
// (crypto strictness is covered by integration-token.utils.spec.ts).
vi.mock('@postmill-ai/helpers/auth/auth.service', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    AuthService: {
      ...actual.AuthService,
      fixedEncryption: (value: string) => value,
      fixedDecryption: (value: string) => value,
    },
  };
});

import { AnalyticsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { normalizeMetric } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { timer } from '@postmill-ai/helpers/utils/timer';
import type { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import type { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import type { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { AnalyticsDetailService } from '@postmill-ai/nestjs-libraries/analytics/analytics-detail.service';
import { incompleteAnalytics } from '@postmill-ai/provider-kernel';

type Mocked<T> = T & { [K in keyof T]: T[K] extends (...args: any[]) => any ? ReturnType<typeof vi.fn> : T[K] };

describe('AnalyticsActivity', () => {
  let activity: AnalyticsActivity;
  let analyticsRepository: any;
  const vpnDispatcher = { id: 'vpn-dispatcher-1' };
  let egressConfig: { getVpnSelectionForIntegration: ReturnType<typeof vi.fn> };
  let integrationManager: Mocked<IntegrationManager>;
  let providerConfigManager: { ensureFresh: ReturnType<typeof vi.fn> };
  let organizationService: Mocked<OrganizationService>;
  let integrationService: Mocked<IntegrationService>;
  let refreshIntegrationService: Mocked<RefreshIntegrationService>;
  let webhooksService: any;
  let watchlistService: any;
  let notificationService: any;
  let emailLogService: { prune: ReturnType<typeof vi.fn>; recordSent: ReturnType<typeof vi.fn> };
  let shortLinkSettingsService: {
    getActiveProvider: ReturnType<typeof vi.fn>;
    getCollectionConfigs: ReturnType<typeof vi.fn>;
    getLinksForOrg: ReturnType<typeof vi.fn>;
    upsertSnapshotsBatch: ReturnType<typeof vi.fn>;
  };
  let providerResolutionService: {
    resolveShortLink: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});

    analyticsRepository = {
      upsertChannelSnapshot: vi.fn().mockResolvedValue({}),
      upsertChannelSnapshots: vi.fn().mockResolvedValue({}),
      findPostsForSnapshots: vi.fn().mockResolvedValue([]),
      upsertPostSnapshot: vi.fn().mockResolvedValue({}),
      upsertPostSnapshots: vi.fn().mockResolvedValue({}),
      getLatestPostSnapshots: vi.fn().mockResolvedValue([]),
      updatePostCounters: vi.fn().mockResolvedValue({}),
      deletePostSnapshotsBefore: vi.fn().mockResolvedValue({ count: 0 }),
      findPostSnapshotsBefore: vi.fn().mockResolvedValue([]),
      countPostSnapshotsBeforeFloor: vi.fn().mockResolvedValue(0),
      replaceRolledUpPostSnapshots: vi.fn().mockResolvedValue([]),
      findChannelSnapshotsBefore: vi.fn().mockResolvedValue([]),
      replaceRolledUpSnapshots: vi.fn().mockResolvedValue([]),
      findIntegrationByIdRaw: vi.fn().mockResolvedValue(null),
      getSnapshotsForOrgSince: vi.fn().mockResolvedValue([]),
      getBestTimeIntegrations: vi.fn().mockResolvedValue([]),
      getDayPostSnapshots: vi.fn().mockResolvedValue([]),
      getRecentAnomaly: vi.fn().mockResolvedValue(null),
      createAnomalies: vi.fn().mockResolvedValue({ count: 0 }),
      // Mirror the repository's createManyAndReturn result: `created` contains
      // only the rows actually inserted this run.
      createAnomaliesAndStampRules: vi.fn().mockImplementation((rows: any[]) => ({
        created: rows.map((row) => ({
          integrationId: row.integrationId,
          metric: row.metric,
          date: row.date,
          direction: row.direction,
        })),
        stamped: { count: 0 },
      })),
      getSnapshots: vi.fn().mockResolvedValue([]),
      getMetricDetailTopPosts: vi.fn().mockResolvedValue([]),
      getLatestPostSnapshotsBeforeByIntegrations: vi.fn().mockResolvedValue([]),
      listAnomalies: vi.fn().mockResolvedValue([]),
      getEnabledAlertRules: vi.fn().mockResolvedValue([]),
      updateAlertRule: vi.fn().mockResolvedValue({ count: 1 }),
      updateAlertRulesLastFiredAt: vi.fn().mockResolvedValue({ count: 1 }),
    };

    integrationManager = {
      getSocialIntegrationUnchecked: vi.fn(),
      requireClientInformation: vi.fn().mockResolvedValue({ client_id: 'mock-id', client_secret: 'mock-secret', instanceUrl: '' }),
      // Passthrough: no customInstanceDetails on these fixture rows.
      mergeExternalInstanceDetails: vi.fn((_integration: any, ci: any) => ci),
    } as any;

    providerConfigManager = {
      ensureFresh: vi.fn().mockResolvedValue(undefined),
    } as any;

    organizationService = {
      getAllIds: vi.fn(),
    } as any;

    integrationService = {
      getIntegrationsList: vi.fn(),
    } as any;

    refreshIntegrationService = {
      refresh: vi.fn(),
    } as any;

    webhooksService = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
    notificationService = {
      notifyAnalyticsAnomaly: vi.fn().mockResolvedValue(undefined),
      notifyWeeklyAnalyticsSummary: vi.fn().mockResolvedValue(undefined),
    };
    watchlistService = {
      getEnabledAccounts: vi.fn().mockResolvedValue([]),
      probeAndRecord: vi.fn().mockResolvedValue(undefined),
      markProbeFailed: vi.fn().mockResolvedValue(undefined),
    };
    emailLogService = {
      prune: vi.fn().mockResolvedValue({ count: 0 }),
      recordSent: vi.fn().mockResolvedValue(undefined),
    };
    shortLinkSettingsService = {
      getActiveProvider: vi.fn().mockResolvedValue(null),
      getCollectionConfigs: vi.fn().mockResolvedValue([]),
      getLinksForOrg: vi.fn(),
      upsertSnapshotsBatch: vi.fn(),
    };
    providerResolutionService = {
      resolveShortLink: vi.fn().mockReturnValue(null),
    };

    const analyticsService = new AnalyticsService(
      analyticsRepository as any,
      {
        getActiveProvider: vi.fn().mockResolvedValue(null),
      } as unknown as OrgShortLinkSettingsService,
      {} as any,
      new AnalyticsDetailService(analyticsRepository as any, {
        applyLiveFallbackIfNeeded: vi.fn().mockResolvedValue([]),
      } as any),
      {} as any,
      {} as any,
      {} as any,
      webhooksService as any,
      notificationService as any,
    );

    egressConfig = {
      // Default: no VPN selection, so every existing test keeps direct egress.
      getVpnSelectionForIntegration: vi.fn().mockResolvedValue(null),
    };
    const channelEgressService = new ChannelEgressService(
      egressConfig as any,
      {
        resolveProxyForChannel: vi
          .fn()
          .mockResolvedValue({ region: { id: 'region-1' } }),
      } as any,
      { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
    );

    activity = new AnalyticsActivity(
      analyticsService,
      integrationManager as any,
      providerConfigManager as any,
      organizationService as any,
      integrationService as any,
      refreshIntegrationService as any,
      webhooksService as any,
      watchlistService,
      shortLinkSettingsService as unknown as OrgShortLinkSettingsService,
      providerResolutionService as unknown as ProviderResolutionService,
      emailLogService as unknown as EmailLogService,
      notificationService as any,
      channelEgressService
    );
  });

  const enableVpnSelection = () =>
    egressConfig.getVpnSelectionForIntegration.mockResolvedValue({
      identifier: 'custom-proxy',
      regionId: 'region-1',
      vpnVersion: 'v1',
    });

  // ---------------------------------------------------------------------------
  // getAllOrganizationIds
  // ---------------------------------------------------------------------------
  describe('getAllOrganizationIds', () => {
    it('returns org IDs from OrganizationService', async () => {
      (organizationService.getAllIds as any).mockResolvedValue([
        { id: 'org-1' },
        { id: 'org-2' },
        { id: 'org-3' },
      ]);

      const result = await activity.getAllOrganizationIds();

      expect(organizationService.getAllIds).toHaveBeenCalledOnce();
      expect(result).toEqual(['org-1', 'org-2', 'org-3']);
    });

    it('returns empty array when no organizations exist', async () => {
      (organizationService.getAllIds as any).mockResolvedValue([]);

      const result = await activity.getAllOrganizationIds();

      expect(result).toEqual([]);
    });
  });

  describe('getChannelSnapshotIntegrationIds', () => {
    it('returns only id and organizationId for active social integrations', async () => {
      integrationService.getIntegrationsList.mockResolvedValue([
        {
          id: 'int-1',
          organizationId: 'org-1',
          type: 'social',
          disabled: false,
          deletedAt: null,
          token: 'decrypted-access-token',
          refreshToken: 'decrypted-refresh-token',
          customInstanceDetails: 'decrypted-instance-secret',
        },
        {
          id: 'int-2',
          organizationId: 'org-1',
          type: 'article',
          disabled: false,
          deletedAt: null,
          token: 'other-token',
          refreshToken: 'other-refresh-token',
        },
      ] as any);

      const result = await activity.getChannelSnapshotIntegrationIds('org-1');

      expect(result).toEqual([{ id: 'int-1', organizationId: 'org-1' }]);
      expect(result[0]).not.toHaveProperty('token');
      expect(result[0]).not.toHaveProperty('refreshToken');
      expect(result[0]).not.toHaveProperty('customInstanceDetails');
    });
  });

  // ---------------------------------------------------------------------------
  // collectChannelSnapshots
  // ---------------------------------------------------------------------------
  describe('collectChannelSnapshots', () => {
    const orgId = 'org-1';
    const daysBack = 7;

    const buildIntegration = (overrides: Record<string, any> = {}): Record<string, any> => ({
      id: 'int-1',
      type: 'social' as const,
      disabled: false,
      deletedAt: null as Date | null,
      providerIdentifier: 'facebook',
      internalId: 'fb-page-1',
      token: 'access-token-1',
      tokenExpiration: null as Date | null,
      ...overrides,
    });

    const buildAnalyticsEntry = (label: string, data: { date: string; total: number }[]) => ({
      label,
      data,
    });

    const stubProvider = (overrides: Record<string, any> = {}) => ({
      identifier: 'facebook',
      analytics: vi.fn(),
      postAnalytics: vi.fn(),
      refreshWait: false,
      ...overrides,
    });

    it('calls ensureFresh on OrgProviderConfigManager', async () => {
      (integrationService.getIntegrationsList as any).mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(providerConfigManager.ensureFresh).toHaveBeenCalledOnce();
    });

    it('fetches integrations list for the organization', async () => {
      (integrationService.getIntegrationsList as any).mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
    });

    it('filters to social integrations that are not disabled and not deleted', async () => {
      const integrations = [
        buildIntegration({ id: 'int-1', type: 'social' }),
        buildIntegration({ id: 'int-2', type: 'article', disabled: false }),
        buildIntegration({ id: 'int-3', type: 'social', disabled: true }),
        buildIntegration({ id: 'int-4', type: 'social', deletedAt: new Date() }),
      ];
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(stubProvider());

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledTimes(1);
      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'facebook',
        undefined
      );
    });

    it('threads the pinned providerVersion into getSocialIntegrationUnchecked (I-03)', async () => {
      const integrations = [
        buildIntegration({ providerVersion: 'v2' }),
      ];
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(stubProvider());

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'facebook',
        'v2'
      );
    });

    it('skips integration when getSocialIntegrationUnchecked returns null/undefined', async () => {
      const integrations = [buildIntegration()];
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(null);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('skips provider that has no analytics method', async () => {
      const integrations = [buildIntegration()];
      const noAnalytics = stubProvider({ analytics: undefined });
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(noAnalytics);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('skips upsert when the provider returns an incomplete analytics window', async () => {
      const integrations = [
        buildIntegration({ providerIdentifier: 'x', internalId: 'x-1' }),
      ];
      const provider = stubProvider({ identifier: 'x' });
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockResolvedValue(
        incompleteAnalytics('X timeline still had another page', [
          {
            label: 'Impressions',
            data: [{ date: '2024-01-15', total: '0' }],
          },
        ])
      );

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping incomplete analytics snapshot'),
        expect.objectContaining({
          integrationId: 'int-1',
          providerId: 'x',
          reason: 'X timeline still had another page',
        })
      );
    });

    it('calls provider.analytics with correct arguments', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(provider.analytics).toHaveBeenCalledWith('fb-page-1', 'access-token-1', 7, expect.anything());
    });

    it('re-reads an id-only integration ref before collecting its snapshot', async () => {
      const integration = buildIntegration({
        organizationId: orgId,
        refreshToken: 'stored-refresh-token',
      });
      const provider = stubProvider();
      analyticsRepository.findIntegrationByIdRaw.mockResolvedValue(integration);
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue(provider);
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshotForIntegration(orgId, {
        id: 'int-1',
        organizationId: orgId,
      });

      expect(analyticsRepository.findIntegrationByIdRaw).toHaveBeenCalledWith(
        'int-1',
        orgId
      );
      expect(provider.analytics).toHaveBeenCalledWith(
        'fb-page-1',
        'access-token-1',
        7,
        expect.anything()
      );
    });

    it('uses custom daysBack argument', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, 30);

      expect(provider.analytics).toHaveBeenCalledWith('fb-page-1', 'access-token-1', 30, expect.anything());
    });

    it('refreshes token when tokenExpiration is in the past', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'refreshed-token',
      });
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(refreshIntegrationService.refresh).toHaveBeenCalledWith(integrations[0]);
      expect(provider.analytics).toHaveBeenCalledWith('fb-page-1', 'refreshed-token', 7, expect.anything());
    });

    it('does not refresh token when tokenExpiration is null', async () => {
      const integrations = [buildIntegration({ tokenExpiration: null })];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    });

    it('does not refresh token when tokenExpiration is in the future', async () => {
      const futureExpiry = dayjs().add(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: futureExpiry }),
      ];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    });

    it('skips integration when token refresh returns falsy', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue(null);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(provider.analytics).not.toHaveBeenCalled();
    });

    it('skips integration when token refresh returns without accessToken', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: undefined,
      });

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(provider.analytics).not.toHaveBeenCalled();
    });

    it('waits 10s when provider.refreshWait is true after token refresh', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider({ refreshWait: true });
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'refreshed-token',
      });
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(timer).toHaveBeenCalledWith(10000);
    });

    it('does not wait when provider.refreshWait is false', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider({ refreshWait: false });
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'refreshed-token',
      });
      provider.analytics.mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(timer).not.toHaveBeenCalled();
    });

    it('normalizes metrics and upserts provider dates as UTC days', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();
      const date1 = new Date('2024-01-15T00:00:00.000Z');
      const date2 = new Date('2024-01-14T00:00:00.000Z');

      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Page Impressions', [
          { date: '2024-01-15', total: 500 },
          { date: '2024-01-14', total: 300 },
        ]),
        buildAnalyticsEntry('Page followers', [
          { date: dayjs(date1).toISOString(), total: 1200 },
        ]),
      ]);

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any)
        .mockReturnValueOnce('impressions')  // Page Impressions -> impressions
        .mockReturnValueOnce('followers');   // Page followers -> followers

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(1);

      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledWith([
        {
          organizationId: orgId,
          integrationId: 'int-1',
          metric: 'impressions',
          value: 500,
          date: date1,
        },
        {
          organizationId: orgId,
          integrationId: 'int-1',
          metric: 'impressions',
          value: 300,
          date: date2,
        },
        {
          organizationId: orgId,
          integrationId: 'int-1',
          metric: 'followers',
          value: 1200,
          date: date1,
        },
      ]);
    });

    it('skips entries where normalizeMetric returns undefined', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();
      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Unknown Metric', [
          { date: dayjs().toISOString(), total: 100 },
        ]),
      ]);

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue(undefined);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('skips NaN values in data points', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();
      const validDate = dayjs().subtract(1, 'day').startOf('day').toDate();
      const nanDate = dayjs().subtract(2, 'day').startOf('day').toDate();

      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Page Impressions', [
          { date: dayjs(validDate).toISOString(), total: 500 },
          { date: dayjs(nanDate).toISOString(), total: NaN },
        ]),
      ]);

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('impressions');

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledWith([
        expect.objectContaining({ value: 500 }),
      ]);
    });

    it('handles RefreshToken errors gracefully by continuing to next integration', async () => {
      const integrations = [
        buildIntegration({ id: 'int-1', internalId: 'fb-1' }),
        buildIntegration({ id: 'int-2', internalId: 'fb-2' }),
      ];
      const provider1 = stubProvider();
      const provider2 = stubProvider();

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any)
        .mockReturnValueOnce(provider1)
        .mockReturnValueOnce(provider2);

      provider1.analytics.mockRejectedValue(
        new RefreshToken('fb-1', '{}', 'body', 'Token expired')
      );
      provider2.analytics.mockResolvedValue([
        buildAnalyticsEntry('Likes', [
          { date: dayjs().toISOString(), total: 10 },
        ]),
      ]);
      (normalizeMetric as any).mockReturnValue('likes');

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(provider1.analytics).toHaveBeenCalled();
      expect(provider2.analytics).toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it('handles generic errors by logging and continuing', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockRejectedValue(new Error('Network error'));

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining('Error collecting analytics for int-1'),
        expect.objectContaining({ error: 'Network error' })
      );
    });

    it('handles error with no message property gracefully', async () => {
      const integrations = [buildIntegration()];
      const provider = stubProvider();

      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockRejectedValue('plain string error');

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it('handles empty social integrations list', async () => {
      (integrationService.getIntegrationsList as any).mockResolvedValue([]);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('handles all integrations being non-social', async () => {
      const integrations = [
        buildIntegration({ id: 'a', type: 'article' }),
        buildIntegration({ id: 'b', type: 'rss' }),
      ];
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('handles all integrations being disabled', async () => {
      const integrations = [
        buildIntegration({ id: 'a', disabled: true }),
        buildIntegration({ id: 'b', disabled: true }),
      ];
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('handles token refresh returning false', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integrations = [
        buildIntegration({ tokenExpiration: pastExpiry }),
      ];
      const provider = stubProvider();
      (integrationService.getIntegrationsList as any).mockResolvedValue(integrations);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue(false);

      await activity.collectChannelSnapshots(orgId, daysBack);

      expect(provider.analytics).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // collectPostSnapshots
  // ---------------------------------------------------------------------------
  describe('collectPostSnapshots', () => {
    const orgId = 'org-1';
    const daysBack = 7;

    const buildPost = (overrides: Record<string, any> = {}): Record<string, any> => ({
      id: 'post-1',
      organizationId: orgId,
      releaseId: 'release-1',
      publishDate: dayjs().subtract(1, 'day').toDate(),
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        providerIdentifier: 'instagram',
        internalId: 'ig-1',
        token: 'ig-token',
        tokenExpiration: null as Date | null,
        organizationId: orgId,
      },
      ...overrides,
    });

    const buildAnalyticsEntry = (label: string, data: { date: string; total: number }[]) => ({
      label,
      data,
    });

    const stubProvider = (overrides: Record<string, any> = {}) => ({
      identifier: 'instagram',
      analytics: vi.fn(),
      postAnalytics: vi.fn(),
      refreshWait: false,
      ...overrides,
    });

    it('calls ensureFresh on OrgProviderConfigManager', async () => {
      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue([]);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(providerConfigManager.ensureFresh).toHaveBeenCalledOnce();
    });

    it('fetches posts with releaseId not null and publishDate within date range', async () => {
      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue([]);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.findPostsForSnapshots).toHaveBeenCalledWith(
        orgId,
        expect.any(Date),
        expect.any(Number),
        undefined
      );
    });

    it('computes since date correctly based on daysBack', async () => {
      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue([]);

      await activity.collectPostSnapshots(orgId, 3);

      const callArgs = (analyticsRepository.findPostsForSnapshots as any).mock.calls[0];
      const sinceDate = callArgs[1];
      const expectedSince = dayjs().subtract(3, 'day').startOf('day');

      expect(sinceDate.getTime()).toBe(expectedSince.toDate().getTime());
    });

    it('skips posts with null releaseId', async () => {
      const posts = [
        buildPost({ id: 'p1', releaseId: null }),
        buildPost({ id: 'p2', releaseId: 'valid-release' }),
      ];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).toHaveBeenCalledTimes(1);
      expect(provider.postAnalytics).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'valid-release',
        2,
        expect.anything()
      );
    });

    it('skips posts with releaseId === "missing"', async () => {
      const posts = [
        buildPost({ id: 'p1', releaseId: 'missing' }),
        buildPost({ id: 'p2', releaseId: 'real-release' }),
      ];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).toHaveBeenCalledTimes(1);
    });

    it('skips posts without any releaseId', async () => {
      const posts = [
        buildPost({ id: 'p1', releaseId: undefined }),
        buildPost({ id: 'p2', releaseId: undefined }),
      ];
      const provider = stubProvider();

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).not.toHaveBeenCalled();
    });

    it('uses getSocialIntegrationUnchecked for each post integration', async () => {
      const posts = [
        buildPost({
          id: 'p1',
          releaseId: 'rel-1',
          integration: { providerIdentifier: 'instagram', tokenExpiration: null },
        }),
        buildPost({
          id: 'p2',
          releaseId: 'rel-2',
          integration: { providerIdentifier: 'tiktok', tokenExpiration: null },
        }),
      ];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledTimes(2);
      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith('instagram', undefined);
      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith('tiktok', undefined);
    });

    it('threads the pinned providerVersion into getSocialIntegrationUnchecked (I-03)', async () => {
      const posts = [
        buildPost({
          integration: {
            providerIdentifier: 'instagram',
            providerVersion: 'v2',
            tokenExpiration: null,
          },
        }),
      ];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'instagram',
        'v2'
      );
    });

    it('skips providers without postAnalytics method', async () => {
      const posts = [buildPost()];
      const provider = stubProvider({ postAnalytics: undefined });

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshot).not.toHaveBeenCalled();
    });

    it('skips null provider from getSocialIntegrationUnchecked', async () => {
      const posts = [buildPost()];

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(null);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshot).not.toHaveBeenCalled();
    });

    it('calls provider.postAnalytics with correct arguments', async () => {
      const posts = [buildPost()];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).toHaveBeenCalledWith('ig-1', 'ig-token', 'release-1', 2, expect.anything());
    });

    it('refreshes expired token and uses new token', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const posts = [
        buildPost({
          integration: {
            tokenExpiration: pastExpiry,
            token: 'old-token',
            internalId: 'ig-1',
            providerIdentifier: 'instagram',
            id: 'int-1',
            organizationId: orgId,
          } as Record<string, any>,
        }),
      ];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'fresh-token',
      });

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(refreshIntegrationService.refresh).toHaveBeenCalledWith(
        posts[0].integration
      );
      expect(provider.postAnalytics).toHaveBeenCalledWith('ig-1', 'fresh-token', 'release-1', 2, expect.anything());
    });

    it('skips post when token refresh fails', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const posts = [
        buildPost({
          integration: {
            tokenExpiration: pastExpiry,
            token: 'old-token',
            internalId: 'ig-1',
            providerIdentifier: 'instagram',
            id: 'int-1',
            organizationId: orgId,
          } as Record<string, any>,
        }),
      ];
      const provider = stubProvider();

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue(null);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).not.toHaveBeenCalled();
    });

    it('normalizes metrics and upserts provider dates as UTC days', async () => {
      const posts = [buildPost()];
      const provider = stubProvider();
      const date1 = new Date('2024-01-15T00:00:00.000Z');

      provider.postAnalytics.mockResolvedValue([
        buildAnalyticsEntry('Likes', [
          { date: '2024-01-15', total: 42 },
        ]),
        buildAnalyticsEntry('Comments', [
          { date: '2024-01-15', total: 7 },
        ]),
      ]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any)
        .mockReturnValueOnce('likes')
        .mockReturnValueOnce('comments');

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshots).toHaveBeenCalledTimes(1);

      expect(analyticsRepository.upsertPostSnapshots).toHaveBeenCalledWith([
        {
          organizationId: orgId,
          postId: 'post-1',
          integrationId: 'int-1',
          metric: 'likes',
          value: 42,
          date: date1,
        },
        {
          organizationId: orgId,
          postId: 'post-1',
          integrationId: 'int-1',
          metric: 'comments',
          value: 7,
          date: date1,
        },
      ]);
    });

    it('updates Post.lastLikes from a favorites snapshot', async () => {
      const posts = [
        buildPost({
          integration: {
            ...buildPost().integration,
            providerIdentifier: 'mastodon',
          },
        }),
      ];
      const provider = stubProvider({ identifier: 'mastodon' });
      provider.postAnalytics.mockResolvedValue([
        buildAnalyticsEntry('Favourites', [
          { date: dayjs().subtract(1, 'day').toISOString(), total: 10 },
        ]),
      ]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('favorites');
      analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
        { metric: 'favorites', value: 10 },
        { metric: 'replies', value: 2 },
      ]);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.getLatestPostSnapshots).toHaveBeenCalledWith(
        orgId,
        ['post-1'],
        expect.arrayContaining(['favorites', 'reactions', 'replies'])
      );
      expect(analyticsRepository.updatePostCounters).toHaveBeenCalledWith(
        orgId,
        'post-1',
        { lastLikes: 10, lastComments: 2 }
      );
    });

    it('keeps a reported zero favorite count', async () => {
      const posts = [buildPost({ id: 'post-zero' })];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      analyticsRepository.getLatestPostSnapshots.mockResolvedValue([
        { metric: 'favorites', value: 0 },
      ]);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.updatePostCounters).toHaveBeenCalledWith(
        orgId,
        'post-zero',
        { lastLikes: 0 }
      );
    });

    it('skips entries where normalizeMetric returns undefined for posts', async () => {
      const posts = [buildPost()];
      const provider = stubProvider();
      provider.postAnalytics.mockResolvedValue([
        buildAnalyticsEntry('Unknown Post Metric', [
          { date: dayjs().toISOString(), total: 100 },
        ]),
      ]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue(undefined);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshot).not.toHaveBeenCalled();
    });

    it('skips NaN values in post data points', async () => {
      const posts = [buildPost()];
      const provider = stubProvider();
      const validDate = dayjs().subtract(1, 'day').startOf('day').toDate();

      provider.postAnalytics.mockResolvedValue([
        buildAnalyticsEntry('Likes', [
          { date: dayjs(validDate).toISOString(), total: 42 },
          { date: dayjs().toISOString(), total: NaN },
        ]),
      ]);

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('likes');

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshots).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.upsertPostSnapshots).toHaveBeenCalledWith([
        expect.objectContaining({ value: 42 }),
      ]);
    });

    it('handles RefreshToken errors gracefully for posts', async () => {
      const posts = [
        buildPost({ id: 'p1', releaseId: 'rel-1' }),
        buildPost({ id: 'p2', releaseId: 'rel-2' }),
      ];
      const provider = stubProvider();

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.postAnalytics
        .mockRejectedValueOnce(new RefreshToken('ig-1', '{}', 'body', 'Token expired'))
        .mockResolvedValueOnce([
          buildAnalyticsEntry('Likes', [{ date: dayjs().toISOString(), total: 5 }]),
        ]);
      (normalizeMetric as any).mockReturnValue('likes');

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(provider.postAnalytics).toHaveBeenCalledTimes(2);
      expect(analyticsRepository.upsertPostSnapshots).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it('handles generic errors for posts by logging and continuing', async () => {
      const posts = [buildPost()];
      const provider = stubProvider();

      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue(posts);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.postAnalytics.mockRejectedValue(new Error('API down'));

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining('Error collecting post analytics for post-1'),
        expect.objectContaining({ error: 'API down' })
      );
    });

    it('handles empty posts list', async () => {
      (analyticsRepository.findPostsForSnapshots as any).mockResolvedValue([]);

      await activity.collectPostSnapshots(orgId, daysBack);

      expect(analyticsRepository.upsertPostSnapshot).not.toHaveBeenCalled();
      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // backfillIntegration
  // ---------------------------------------------------------------------------
  describe('backfillIntegration', () => {
    const integrationId = 'int-1';
    const organizationId = 'org-1';

    const buildIntegration = (overrides: Record<string, any> = {}): Record<string, any> => ({
      id: integrationId,
      type: 'social' as const,
      providerIdentifier: 'facebook',
      internalId: 'fb-page-1',
      organizationId: 'org-1',
      token: 'fb-token',
      tokenExpiration: null as Date | null,
      ...overrides,
    });

    const buildAnalyticsEntry = (label: string, data: { date: string; total: number }[]) => ({
      label,
      data,
    });

    const stubProvider = (overrides: Record<string, any> = {}) => ({
      identifier: 'facebook',
      analytics: vi.fn(),
      postAnalytics: vi.fn(),
      refreshWait: false,
      ...overrides,
    });

    it('calls ensureFresh on OrgProviderConfigManager for the integration org', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(buildIntegration());

      await activity.backfillIntegration({ integrationId, organizationId });

      // Per-tenant refresh needs the org id, so it runs after the integration
      // is loaded — and is skipped entirely when the integration is absent.
      expect(providerConfigManager.ensureFresh).toHaveBeenCalledOnce();
      expect(providerConfigManager.ensureFresh).toHaveBeenCalledWith('org-1');
    });

    it('fetches integration by ID', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(null);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(analyticsRepository.findIntegrationByIdRaw).toHaveBeenCalledWith(
        integrationId,
        organizationId
      );
    });

    it('returns early when integration is not found', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(null);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('returns early when integration type is not social', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(buildIntegration({ type: 'article' }));

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    });

    it('threads the pinned providerVersion into getSocialIntegrationUnchecked (I-03)', async () => {
      const integration = buildIntegration({ providerVersion: 'v2' });
      const provider = stubProvider();
      provider.analytics.mockResolvedValue([]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'facebook',
        'v2'
      );
    });

    it('returns early when provider has no analytics method', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(buildIntegration());
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(
        stubProvider({ analytics: undefined })
      );

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('returns early when getSocialIntegrationUnchecked returns null', async () => {
      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(buildIntegration());
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(null);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('calls provider.analytics with 90 days back', async () => {
      const integration = buildIntegration();
      const provider = stubProvider();
      provider.analytics.mockResolvedValue([]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(provider.analytics).toHaveBeenCalledWith('fb-page-1', 'fb-token', 90, expect.anything());
    });

    it('refreshes expired token before calling analytics', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integration = buildIntegration({ tokenExpiration: pastExpiry });
      const provider = stubProvider();
      provider.analytics.mockResolvedValue([]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'refreshed-backfill',
      });

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(refreshIntegrationService.refresh).toHaveBeenCalledWith(integration);
      expect(provider.analytics).toHaveBeenCalledWith('fb-page-1', 'refreshed-backfill', 90, expect.anything());
    });

    it('returns early when token refresh fails', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integration = buildIntegration({ tokenExpiration: pastExpiry });
      const provider = stubProvider();

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue(null);

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(provider.analytics).not.toHaveBeenCalled();
    });

    it('waits 10s when provider.refreshWait is true after refresh', async () => {
      const pastExpiry = dayjs().subtract(1, 'day').toDate();
      const integration = buildIntegration({ tokenExpiration: pastExpiry });
      const provider = stubProvider({ refreshWait: true });
      provider.analytics.mockResolvedValue([]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (refreshIntegrationService.refresh as any).mockResolvedValue({
        accessToken: 'refreshed-backfill',
      });

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(timer).toHaveBeenCalledWith(10000);
    });

    it('normalizes metrics and backfills provider dates as UTC days', async () => {
      const integration = buildIntegration();
      const provider = stubProvider();
      const date1 = new Date('2024-01-15T00:00:00.000Z');

      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Page Impressions', [
          { date: '2024-01-15', total: 999 },
        ]),
      ]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('impressions');

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledWith([
        expect.objectContaining({
          organizationId: 'org-1',
          integrationId,
          metric: 'impressions',
          value: 999,
          date: date1,
        }),
      ]);
    });

    it('skips NaN values during backfill', async () => {
      const integration = buildIntegration();
      const provider = stubProvider();
      const validDate = dayjs().subtract(1, 'day').startOf('day').toDate();

      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Page Impressions', [
          { date: dayjs(validDate).toISOString(), total: NaN },
          { date: dayjs(validDate).toISOString(), total: 100 },
        ]),
      ]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('impressions');

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(1);
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledWith([
        expect.objectContaining({ value: 100 }),
      ]);
    });

    it('handles RefreshToken errors by returning early', async () => {
      const integration = buildIntegration();
      const provider = stubProvider();

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockRejectedValue(
        new RefreshToken('fb-page-1', '{}', 'body', 'Token expired')
      );

      await activity.backfillIntegration({ integrationId, organizationId });

      expect(Logger.prototype.error).not.toHaveBeenCalled();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('logs and rethrows generic errors during backfill so Inngest retries the window', async () => {
      const integration = buildIntegration();
      const provider = stubProvider();

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      provider.analytics.mockRejectedValue(new Error('Backfill API error'));

      await expect(
        activity.backfillIntegration({ integrationId, organizationId })
      ).rejects.toThrow('Backfill API error');

      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining('Error backfilling int-1'),
        expect.objectContaining({ error: 'Backfill API error' })
      );
    });

    it('rethrows a failed windowed batch instead of advancing to the next offset', async () => {
      const integration = buildIntegration({ providerIdentifier: 'instagram' });
      const provider = stubProvider({
        identifier: 'instagram',
        analyticsMaxWindowDays: 30,
      });
      provider.analytics.mockRejectedValue(new Error('Backfill API error'));

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      await expect(
        activity.backfillIntegration({ integrationId, organizationId })
      ).rejects.toThrow('Backfill API error');

      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
    });

    it('does not upsert or return a next offset when a window is incomplete', async () => {
      const integration = buildIntegration({
        providerIdentifier: 'x',
        internalId: 'x-1',
      });
      const provider = stubProvider({
        identifier: 'x',
        analyticsMaxWindowDays: 30,
      });
      provider.analytics.mockResolvedValue(
        incompleteAnalytics('X timeline still had another page', [
          {
            label: 'Impressions',
            data: [{ date: '2024-01-15', total: '0' }],
          },
        ])
      );

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);

      const result = await activity.backfillIntegration({
        integrationId,
        organizationId,
      });

      expect(result).toBeUndefined();
      expect(analyticsRepository.upsertChannelSnapshots).not.toHaveBeenCalled();
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        expect.stringContaining('Aborting incomplete analytics backfill'),
        expect.objectContaining({
          integrationId,
          providerId: 'x',
          reason: 'X timeline still had another page',
        })
      );
    });

    it('rethrows a failed snapshot upsert in a windowed batch instead of advancing', async () => {
      const integration = buildIntegration({ providerIdentifier: 'instagram' });
      const provider = stubProvider({
        identifier: 'instagram',
        analyticsMaxWindowDays: 30,
      });
      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Likes', [{ date: '2024-01-15', total: 5 }]),
      ]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('likes');
      (analyticsRepository.upsertChannelSnapshots as any).mockRejectedValueOnce(
        new Error('DB write failed')
      );

      await expect(
        activity.backfillIntegration({ integrationId, organizationId })
      ).rejects.toThrow('DB write failed');
    });

    it('imports RefreshToken from the real social.abstract module', () => {
      expect(RefreshToken).toBeDefined();
      const err = new RefreshToken('fb-page-1', '{}', 'body', 'Token expired');
      expect(err).toBeInstanceOf(RefreshToken);
      expect(err.message).toBe('Token expired');
    });

    it('splits windowed providers into bounded offset batches and persists each batch', async () => {
      const integration = buildIntegration({ providerIdentifier: 'instagram' });
      const provider = stubProvider({
        identifier: 'instagram',
        analyticsMaxWindowDays: 30,
      });
      provider.analytics.mockResolvedValue([
        buildAnalyticsEntry('Likes', [{ date: '2024-01-15', total: 5 }]),
      ]);

      (analyticsRepository.findIntegrationByIdRaw as any).mockResolvedValue(integration);
      (integrationManager.getSocialIntegrationUnchecked as any).mockReturnValue(provider);
      (normalizeMetric as any).mockReturnValue('likes');

      const first = await activity.backfillIntegration({ integrationId, organizationId });
      expect(provider.analytics).toHaveBeenCalledWith(
        'fb-page-1',
        'fb-token',
        30,
        expect.anything()
      );
      expect(first).toEqual({ nextOffsetDays: 30 });
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(1);

      provider.analytics.mockClear();
      const second = await activity.backfillIntegration({
        integrationId,
        organizationId,
        offsetDays: 30,
      });
      expect(provider.analytics).toHaveBeenCalledWith(
        'fb-page-1',
        'fb-token',
        30,
        expect.anything(),
        { offsetDays: 30 }
      );
      expect(second).toEqual({ nextOffsetDays: 60 });
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(2);

      const last = await activity.backfillIntegration({
        integrationId,
        organizationId,
        offsetDays: 60,
      });
      expect(last).toBeUndefined();
      expect(analyticsRepository.upsertChannelSnapshots).toHaveBeenCalledTimes(3);
    });
  });

  // ---------------------------------------------------------------------------
  // pruneAndRollupSnapshots
  // ---------------------------------------------------------------------------
  describe('pruneAndRollupSnapshots', () => {
    const old = (date: string, metric: string, value: number, intId = 'int-1') => ({
      integrationId: intId,
      metric,
      value,
      date: new Date(date),
    });

    it('reads old post snapshots in a bounded window to roll up (R1.8)', async () => {
      await activity.pruneAndRollupSnapshots('org-1');

      const call = (analyticsRepository.findPostSnapshotsBefore as any).mock
        .calls[0];
      expect(call[0]).toBe('org-1');
      // R1.8: signature is (orgId, floor, cutoff). cutoff ~90 days back;
      // floor is POST_ROLLUP_LOOKBACK_DAYS (30) earlier (~120 days back).
      const floor = dayjs(call[1]);
      const cutoff = dayjs(call[2]);
      expect(dayjs().diff(cutoff, 'day')).toBeGreaterThanOrEqual(89);
      expect(dayjs().diff(cutoff, 'day')).toBeLessThanOrEqual(91);
      // The floor is rounded down to its ISO week start so no boundary week
      // straddles it (KAN-1137); 30 days back is within one week of a Monday.
      expect(cutoff.diff(floor, 'day')).toBeGreaterThanOrEqual(30);
      expect(cutoff.diff(floor, 'day')).toBeLessThanOrEqual(36);
      const utcFloor = dayjs.utc(call[1]);
      expect(utcFloor.isoWeekday()).toBe(1); // Monday
      expect(utcFloor.format('HH:mm:ss.SSS')).toBe('00:00:00.000');
      // Post snapshots are rolled up now, not deleted.
      expect(analyticsRepository.deletePostSnapshotsBefore).not.toHaveBeenCalled();
    });

    it('aligns the post rollup floor to the ISO week start so no weekly row falls below it (KAN-1137)', async () => {
      vi.useFakeTimers();
      try {
        // 2026-12-11 minus 90 days is 2026-09-12; the old floor (minus 30
        // days) was Thursday 2026-08-13. Rounding down to the ISO week start
        // moves it to Monday 2026-08-10 so the Tue/Fri rows below are in-window
        // and their weekly row is dated on/after the floor.
        vi.setSystemTime(new Date('2026-12-11T12:00:00.000Z'));
        (analyticsRepository.findPostSnapshotsBefore as any).mockResolvedValue([
          {
            postId: 'p1',
            integrationId: 'int-1',
            metric: 'likes',
            value: 5,
            date: new Date('2026-08-11T00:00:00.000Z'),
          },
          {
            postId: 'p1',
            integrationId: 'int-1',
            metric: 'likes',
            value: 9,
            date: new Date('2026-08-14T00:00:00.000Z'),
          },
        ]);

        await activity.pruneAndRollupSnapshots('org-1');

        const findCall = (analyticsRepository.findPostSnapshotsBefore as any)
          .mock.calls[0];
        expect(findCall[1].toISOString()).toBe('2026-08-10T00:00:00.000Z');

        const [orgArg, floorArg, , weeklyRows] = (
          analyticsRepository.replaceRolledUpPostSnapshots as any
        ).mock.calls[0];
        expect(orgArg).toBe('org-1');
        expect(floorArg.toISOString()).toBe('2026-08-10T00:00:00.000Z');
        expect(weeklyRows).toHaveLength(1);
        expect(weeklyRows[0].value).toBe(9); // week's latest level (Fri)
        for (const row of weeklyRows) {
          expect(row.date.getTime()).toBeGreaterThanOrEqual(
            floorArg.getTime()
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('honors env overrides for the retention windows', async () => {
      const prevDaily = process.env.ANALYTICS_DAILY_RETENTION_DAYS;
      const prevPost = process.env.ANALYTICS_POST_RETENTION_DAYS;
      process.env.ANALYTICS_DAILY_RETENTION_DAYS = '30';
      process.env.ANALYTICS_POST_RETENTION_DAYS = '7';

      try {
        await activity.pruneAndRollupSnapshots('org-1');

        const postCutoff = dayjs(
          (analyticsRepository.findPostSnapshotsBefore as any).mock.calls[0][2]
        );
        expect(dayjs().diff(postCutoff, 'day')).toBe(7);

        const dailyCutoff = dayjs(
          (analyticsRepository.findChannelSnapshotsBefore as any).mock.calls[0][1]
        );
        expect(dayjs().diff(dailyCutoff, 'day')).toBe(30);
      } finally {
        if (prevDaily === undefined) {
          delete process.env.ANALYTICS_DAILY_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_DAILY_RETENTION_DAYS = prevDaily;
        }
        if (prevPost === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prevPost;
        }
      }
    });

    it('falls back to defaults when an env override is invalid', async () => {
      const prev = process.env.ANALYTICS_DAILY_RETENTION_DAYS;
      process.env.ANALYTICS_DAILY_RETENTION_DAYS = 'not-a-number';

      try {
        await activity.pruneAndRollupSnapshots('org-1');

        const dailyCutoff = dayjs(
          (analyticsRepository.findChannelSnapshotsBefore as any).mock.calls[0][1]
        );
        // ~548 days default
        expect(dayjs().diff(dailyCutoff, 'day')).toBeGreaterThanOrEqual(547);
        expect(dayjs().diff(dailyCutoff, 'day')).toBeLessThanOrEqual(549);
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_DAILY_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_DAILY_RETENTION_DAYS = prev;
        }
      }
    });

    it('honours a fractional post-retention window in hours', async () => {
      const prevPost = process.env.ANALYTICS_POST_RETENTION_DAYS;
      const prevDaily = process.env.ANALYTICS_DAILY_RETENTION_DAYS;
      process.env.ANALYTICS_POST_RETENTION_DAYS = '0.5';
      const now = new Date('2026-12-11T09:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      try {
        await activity.pruneAndRollupSnapshots('org-1');

        const postCutoff = dayjs(
          (analyticsRepository.findPostSnapshotsBefore as any).mock.calls[0][2]
        );
        expect(postCutoff.toISOString()).toBe(
          dayjs.utc(now).subtract(12, 'hour').startOf('day').toISOString()
        );
      } finally {
        vi.useRealTimers();
        if (prevPost === undefined) {
          delete process.env.ANALYTICS_POST_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_POST_RETENTION_DAYS = prevPost;
        }
        if (prevDaily === undefined) {
          delete process.env.ANALYTICS_DAILY_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_DAILY_RETENTION_DAYS = prevDaily;
        }
      }
    });

    it('no-ops the rollup when there are no rows beyond daily retention', async () => {
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([]);

      await activity.pruneAndRollupSnapshots('org-1');

      expect(analyticsRepository.replaceRolledUpSnapshots).not.toHaveBeenCalled();
    });

    it('sums flow metrics per ISO week and replaces daily rows atomically', async () => {
      // Three days in the same ISO week (Mon 2023-01-02 .. Sun 2023-01-08).
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
        old('2023-01-03', 'impressions', 10),
        old('2023-01-04', 'impressions', 20),
        old('2023-01-06', 'impressions', 30),
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      // delete + create executed atomically inside the repository
      expect(analyticsRepository.replaceRolledUpSnapshots).toHaveBeenCalledOnce();
      const [orgArg, , weeklyRows] = (
        analyticsRepository.replaceRolledUpSnapshots as any
      ).mock.calls[0];
      expect(orgArg).toBe('org-1');
      expect(weeklyRows).toHaveLength(1);
      const weekly = weeklyRows[0];
      expect(weekly.metric).toBe('impressions');
      expect(weekly.value).toBe(60); // 10 + 20 + 30
      // Weekly buckets are UTC ISO-week starts; format in UTC so the expected
      // Monday is the same on every host timezone.
      expect(dayjs.utc(weekly.date).format('YYYY-MM-DD')).toBe('2023-01-02'); // Monday
      expect(weekly.organizationId).toBe('org-1');
    });

    it('averages percent-format flow metrics per ISO week instead of summing', async () => {
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
        old('2023-01-03', 'avg_view_percentage', 50),
        old('2023-01-04', 'avg_view_percentage', 60),
        old('2023-01-06', 'avg_view_percentage', 70),
        old('2023-01-03', 'pin_click_rate', 2),
        old('2023-01-04', 'pin_click_rate', 4),
        old('2023-01-06', 'pin_click_rate', 3),
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      const weeklyRows = (analyticsRepository.replaceRolledUpSnapshots as any)
        .mock.calls[0][2];
      const viewPercentage = weeklyRows.find(
        (row: any) => row.metric === 'avg_view_percentage'
      );
      const clickRate = weeklyRows.find(
        (row: any) => row.metric === 'pin_click_rate'
      );
      // 50%, 60%, 70% -> 60%, not 180%; 2%, 4%, 3% -> 3%, not 9%.
      expect(viewPercentage.value).toBeCloseTo(60);
      expect(clickRate.value).toBeCloseTo(3);
    });

    it('leaves the partial cutoff week daily so a re-roll never averages a weekly mean with raw days', async () => {
      vi.useFakeTimers();
      // Friday 2026-06-19 - 30 days => cutoff Wed 2026-05-20, so Mon/Tue
      // 2026-05-18/19 are already older than the cutoff but their ISO week is
      // incomplete.
      vi.setSystemTime(new Date(2026, 5, 19, 12, 0, 0));
      const prev = process.env.ANALYTICS_DAILY_RETENTION_DAYS;
      process.env.ANALYTICS_DAILY_RETENTION_DAYS = '30';

      try {
        (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
          old('2026-05-11T12:00:00', 'avg_view_percentage', 50),
          old('2026-05-18T12:00:00', 'avg_view_percentage', 70),
          old('2026-05-19T12:00:00', 'avg_view_percentage', 90),
        ]);

        await activity.pruneAndRollupSnapshots('org-1');

        const [, deleteCutoff, weeklyRows] = (
          analyticsRepository.replaceRolledUpSnapshots as any
        ).mock.calls[0];
        // Only the completed week is compacted; the boundary week stays daily
        // so its future weekly mean is computed from all of its days at once.
        expect(weeklyRows).toHaveLength(1);
        expect(weeklyRows[0].value).toBe(50);
        expect(dayjs.utc(weeklyRows[0].date).format('YYYY-MM-DD')).toBe(
          '2026-05-11'
        );
        expect(dayjs.utc(deleteCutoff).format('YYYY-MM-DD')).toBe('2026-05-18');
      } finally {
        if (prev === undefined) {
          delete process.env.ANALYTICS_DAILY_RETENTION_DAYS;
        } else {
          process.env.ANALYTICS_DAILY_RETENTION_DAYS = prev;
        }
        vi.useRealTimers();
      }
    });

    it('keeps the latest in-week value for stock metrics instead of summing', async () => {
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
        old('2023-01-03', 'followers', 1000),
        old('2023-01-06', 'followers', 1050),
        old('2023-01-04', 'followers', 1020),
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      const weekly = (analyticsRepository.replaceRolledUpSnapshots as any).mock
        .calls[0][2][0];
      expect(weekly.metric).toBe('followers');
      expect(weekly.value).toBe(1050); // latest date (Jan 6), not the sum
    });

    it('separates weeks and integrations into distinct weekly rows', async () => {
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
        old('2023-01-03', 'impressions', 10, 'int-1'),
        old('2023-01-10', 'impressions', 40, 'int-1'), // next week
        old('2023-01-03', 'impressions', 5, 'int-2'),
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      const data = (analyticsRepository.replaceRolledUpSnapshots as any).mock
        .calls[0][2];
      expect(data).toHaveLength(3);
    });

    it('buckets snapshot rows into UTC ISO weeks (a Monday row keeps its own week)', async () => {
      // Snapshot dates are `@db.Date`/UTC days. A Monday row must not fall into
      // the previous local week on servers west of UTC.
      (analyticsRepository.findChannelSnapshotsBefore as any).mockResolvedValue([
        old('2023-01-02', 'impressions', 10), // Monday 00:00Z
        old('2023-01-04', 'impressions', 20), // same week
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      const weeklyRows = (analyticsRepository.replaceRolledUpSnapshots as any).mock
        .calls[0][2];
      expect(weeklyRows).toHaveLength(1);
      expect(dayjs.utc(weeklyRows[0].date).format('YYYY-MM-DD')).toBe('2023-01-02');
      expect(weeklyRows[0].value).toBe(30);
    });

    it('rolls up old post snapshots into one weekly row per (postId, metric): LATEST level for every metric (R1.7)', async () => {
      // ~100-day-old daily rows for one post in a single ISO week
      // (Mon 2023-01-02 .. Sun 2023-01-08).
      (analyticsRepository.findPostSnapshotsBefore as any).mockResolvedValue([
        { postId: 'p1', integrationId: 'int-1', metric: 'impressions', value: 10, date: new Date('2023-01-03') },
        { postId: 'p1', integrationId: 'int-1', metric: 'impressions', value: 20, date: new Date('2023-01-06') },
        { postId: 'p1', integrationId: 'int-1', metric: 'followers', value: 500, date: new Date('2023-01-03') },
        { postId: 'p1', integrationId: 'int-1', metric: 'followers', value: 540, date: new Date('2023-01-06') },
      ]);

      await activity.pruneAndRollupSnapshots('org-1');

      // Post snapshots are rolled up atomically, not deleted.
      expect(analyticsRepository.deletePostSnapshotsBefore).not.toHaveBeenCalled();
      expect(analyticsRepository.replaceRolledUpPostSnapshots).toHaveBeenCalledOnce();

      // R1.8: signature is (orgId, floor, cutoff, weeklyRows).
      const [orgArg, floorArg, cutoffArg, weeklyRows] = (
        analyticsRepository.replaceRolledUpPostSnapshots as any
      ).mock.calls[0];
      expect(orgArg).toBe('org-1');
      expect(dayjs(cutoffArg).diff(dayjs(floorArg), 'day')).toBeGreaterThanOrEqual(30);
      expect(dayjs(cutoffArg).diff(dayjs(floorArg), 'day')).toBeLessThanOrEqual(36);
      const utcFloor = dayjs.utc(floorArg);
      expect(utcFloor.isoWeekday()).toBe(1); // Monday
      expect(utcFloor.format('HH:mm:ss.SSS')).toBe('00:00:00.000');
      expect(weeklyRows).toHaveLength(2);

      // R1.7: post-snapshot values are cumulative LEVELS, so a weekly row is the
      // week's LAST known level for EVERY metric — never the sum (which was the
      // ~7×-inflated B2 bug).
      const impressions = weeklyRows.find((r: any) => r.metric === 'impressions');
      expect(impressions.postId).toBe('p1');
      expect(impressions.integrationId).toBe('int-1');
      expect(impressions.value).toBe(20); // latest in-week level (Jan 6), not 10+20
      // Weekly buckets are UTC ISO-week starts; format in UTC so the expected
      // Monday is the same on every host timezone.
      expect(dayjs.utc(impressions.date).format('YYYY-MM-DD')).toBe('2023-01-02'); // Monday

      const followers = weeklyRows.find((r: any) => r.metric === 'followers');
      expect(followers.value).toBe(540); // latest in-week level (Jan 6)
    });

    it('warns (never silently truncates) when rows age past the rollup floor (R1.8)', async () => {
      (analyticsRepository.countPostSnapshotsBeforeFloor as any).mockResolvedValue(
        42
      );
      const warnSpy = vi.spyOn(Logger.prototype, 'warn');

      await activity.pruneAndRollupSnapshots('org-1');

      expect(analyticsRepository.countPostSnapshotsBeforeFloor).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('42 post snapshot(s) older than the rollup floor')
      );
    });
  });

  describe('probeWatchedAccounts', () => {
    it('disables unsupported providers instead of recording placeholder metrics', async () => {
      watchlistService.getEnabledAccounts.mockResolvedValue([
        { id: 'wa-1', provider: 'mastodon', handle: '@competitor' },
      ]);

      await activity.probeWatchedAccounts('org-1');

      expect(watchlistService.probeAndRecord).not.toHaveBeenCalled();
      expect(watchlistService.markProbeFailed).toHaveBeenCalledWith(
        'wa-1',
        'org-1',
        'Watchlist probes are not supported for mastodon'
      );
    });

    it('isolates per-account probe failures and marks the account failed', async () => {
      watchlistService.getEnabledAccounts.mockResolvedValue([
        { id: 'wa-1', provider: 'x', handle: 'competitor' },
      ]);
      watchlistService.probeAndRecord.mockRejectedValueOnce(
        new Error('provider rejected probe')
      );

      await activity.probeWatchedAccounts('org-1');

      expect(watchlistService.probeAndRecord).toHaveBeenCalledWith({
        watchedAccountId: 'wa-1',
        organizationId: 'org-1',
        provider: 'x',
        handle: 'competitor',
        metric: 'followers',
      });
      expect(watchlistService.markProbeFailed).toHaveBeenCalledWith(
        'wa-1',
        'org-1',
        'provider rejected probe'
      );
    });
  });

  describe('detectAnomalies (4.6)', () => {
    // Snapshot rows and the detector's today/yesterday gates are UTC days.
    const dayAgo = (days: number) =>
      dayjs.utc().subtract(days, 'day').startOf('day').toDate();

    // 28 flat baseline days for i1/impressions, then a large spike yesterday —
    // the newest complete day the sweep may detect.
    const spikeSeries = () => {
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 100,
        date: dayAgo(29 - i),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 900,
        date: dayAgo(1),
      });
      return rows;
    };

    beforeEach(() => {
      analyticsRepository.getBestTimeIntegrations.mockResolvedValue([
        { id: 'i1', name: 'IG', providerIdentifier: 'instagram', picture: null },
      ]);
    });

    it('persists and notifies once on a fresh spike', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(rows).toHaveLength(1);
      expect(rows[0].direction).toBe('spike');
      expect(rows[0].notifiedAt).toBeInstanceOf(Date);
      expect(webhooksService.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0]).toMatchObject({
        orgId: 'org-1',
        direction: 'spike',
        integrationId: 'i1',
        // R4.5: the human `metric` is the display label; `metricKey` carries the
        // canonical key for the (URI-encoded) deep link.
        metric: 'Impressions',
        metricKey: 'impressions',
      });
    });

    it('persists but does NOT notify when a recent anomaly is within cooldown', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      analyticsRepository.getRecentAnomaly.mockResolvedValue({ id: 'prev' });
      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(rows[0].notifiedAt).toBeUndefined();
      expect(notificationService.notifyAnalyticsAnomaly).not.toHaveBeenCalled();
      // Cooldown gates every delivery channel, including webhooks.
      expect(webhooksService.dispatchEvent).not.toHaveBeenCalled();
    });

    it('does not re-detect a stale latest point once no new snapshot arrives', async () => {
      // The channel stopped producing snapshots after the spike three days ago.
      // That spike was already persisted/alerted; every later sweep must not
      // treat it as a fresh anomaly again.
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 100,
        date: dayAgo(31 - i),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 900,
        date: dayAgo(3),
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
      expect(webhooksService.dispatchEvent).not.toHaveBeenCalled();
      expect(notificationService.notifyAnalyticsAnomaly).not.toHaveBeenCalled();
    });

    it('still detects a lagged day when this sweep first wrote its snapshot', async () => {
      // Some providers report D-2 data. The candidate is older than yesterday,
      // but its row was freshly written today, so it is a new point.
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 100,
        date: dayAgo(30 - i),
        createdAt: dayAgo(30 - i),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 900,
        date: dayAgo(2),
        createdAt: new Date(),
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const persisted = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(persisted[0].date).toEqual(dayAgo(2));
    });

    it("detects a lagged day whose snapshot the channel sync wrote after yesterday's detection", async () => {
      // Some providers report D-2 data. Yesterday's sweep saw only D-3 because
      // the channel sync for D-2 finished after detection ran; D-2's row was
      // written later that day. It must still be tested today, or it never is.
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 100,
        date: dayAgo(31 - i),
        createdAt: dayAgo(31 - i),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 900,
        date: dayAgo(3),
        createdAt: dayjs(dayAgo(1)).add(130, 'minute').toDate(),
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const persisted = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(persisted[0].date).toEqual(dayAgo(3));
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
    });

    it('does not dispatch side effects when the anomaly row already exists', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      // skipDuplicates would return an empty `created` set for a repeated key.
      analyticsRepository.createAnomaliesAndStampRules.mockResolvedValue({
        created: [],
        stamped: { count: 0 },
      });

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      expect(webhooksService.dispatchEvent).not.toHaveBeenCalled();
      expect(notificationService.notifyAnalyticsAnomaly).not.toHaveBeenCalled();
    });

    it('attaches a top-post root-cause hint for a post-attributable metric', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      analyticsRepository.getDayPostSnapshots.mockResolvedValue([
        { postId: 'p-lo', value: 10, post: { content: 'meh' } },
        { postId: 'p-hi', value: 800, post: { content: '<p>Launch day!</p>' } },
      ]);
      await activity.detectAnomalies('org-1');

      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(rows[0].topPostId).toBe('p-hi');
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0].topPostTitle).toContain('Launch day!');
    });

    it('decodes HTML entities in the top-post hint', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      analyticsRepository.getDayPostSnapshots.mockResolvedValue([
        {
          postId: 'p-hi',
          value: 800,
          post: { content: '<p>Fish &amp; chips&nbsp;day &lt;3</p>' },
        },
      ]);
      await activity.detectAnomalies('org-1');

      expect(
        notificationService.notifyAnalyticsAnomaly.mock.calls[0][0].topPostTitle
      ).toBe('Fish & chips\u00a0day <3');
    });

    it('is a no-op (no throw) when there are no snapshots', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue([]);
      await expect(activity.detectAnomalies('org-1')).resolves.toBeUndefined();
      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
    });

    it("excludes today's PARTIAL day from detection (no false drop at the 02:00 sweep)", async () => {
      // 28 full days at 500/day, then today's ~2-hour partial (40). Without the
      // today-filter this fires a false 'drop'; with it, yesterday (500, normal)
      // is the candidate and nothing fires.
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 500,
        date: dayjs.utc().subtract(28 - i, 'day').startOf('day').toDate(),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 40,
        date: dayjs.utc().startOf('day').toDate(), // today — partial
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
      expect(notificationService.notifyAnalyticsAnomaly).not.toHaveBeenCalled();
    });

    it('still fires on a genuine anomaly dated yesterday', async () => {
      const rows = Array.from({ length: 28 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'impressions',
        value: 100,
        date: dayjs.utc().subtract(29 - i, 'day').startOf('day').toDate(),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'impressions',
        value: 900,
        date: dayjs.utc().subtract(1, 'day').startOf('day').toDate(), // yesterday — complete
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const persisted = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(persisted[0].direction).toBe('spike');
    });

    it('computes the anomaly series window and cooldown as UTC days', async () => {
      // 2026-11-01 23:30 America/Los_Angeles (PST, after the fall-back).
      const now = new Date('2026-11-02T07:30:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
        await activity.detectAnomalies('org-1');
      } finally {
        vi.useRealTimers();
      }

      const sinceArg = analyticsRepository.getSnapshotsForOrgSince.mock.calls[0][1];
      expect(sinceArg.toISOString()).toBe('2026-09-28T00:00:00.000Z');
      const cooldownArg = analyticsRepository.getRecentAnomaly.mock.calls[0][4];
      expect(cooldownArg.toISOString()).toBe('2026-10-30T00:00:00.000Z');
    });

    // ── 7.3: user-defined alert rules ──

    // A flat, non-anomalous followers series (no auto-anomaly) so only the rule
    // can fire — followers is a stock metric, well below the 3σ detector here.
    const flatFollowers = (value: number) =>
      Array.from({ length: 10 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'followers',
        value,
        date: dayAgo(10 - i),
      }));

    const changingLikes = (trailingValue: number) =>
      Array.from({ length: 14 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'likes',
        value: i < 7 ? 100 : trailingValue,
        date: dayAgo(14 - i),
      }));

    it('fires a gte rule once, writes an anomaly with ruleId, and stamps lastFiredAt', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(
        flatFollowers(12000),
      );
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-1',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      const ruleRow = rows.find((r: any) => r.ruleId === 'rule-1');
      expect(ruleRow).toBeDefined();
      expect(ruleRow.integrationId).toBe('i1');
      expect(ruleRow.metric).toBe('followers');
      expect(ruleRow.direction).toBe('spike');
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][2]
      ).toEqual(['rule-1']);
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][3]
      ).toBeInstanceOf(Date);
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0].rule).toEqual({
        comparator: 'gte',
        threshold: 10000,
        direction: 'up',
        value: 12000,
        baseline: 10000,
        deviation: 0.2,
      });
    });

    it('does NOT fire a gte rule that is within its lastFiredAt cooldown', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(
        flatFollowers(12000),
      );
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-1',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          enabled: true,
          lastFiredAt: new Date(), // fired just now → inside cooldown
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.updateAlertRule).not.toHaveBeenCalled();
      // No auto-anomaly on a flat stock series and the rule is suppressed → nothing persisted.
      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
    });

    it('does NOT evaluate alert rules against a stale latest point', async () => {
      const stale = flatFollowers(12000).map((row) => ({
        ...row,
        date: dayjs(row.date).subtract(2, 'day').toDate(),
      }));
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(stale);
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-1',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
      expect(notificationService.notifyAnalyticsAnomaly).not.toHaveBeenCalled();
    });

    it('does NOT fire a gte rule when the latest value is below threshold', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(
        flatFollowers(500),
      );
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-1',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.updateAlertRule).not.toHaveBeenCalled();
      expect(analyticsRepository.createAnomaliesAndStampRules).not.toHaveBeenCalled();
    });

    it('passes an lte rule threshold and latest value to the notification', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(flatFollowers(500));
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-lte',
          integrationId: null,
          metric: 'followers',
          comparator: 'lte',
          threshold: 1000,
          direction: 'down',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0]).toMatchObject({
        direction: 'drop',
        value: 500,
        rule: {
          comparator: 'lte',
          threshold: 1000,
          direction: 'down',
          value: 500,
          baseline: 1000,
          deviation: -0.5,
        },
      });
    });

    it.each([
      { direction: 'up', trailingValue: 125, value: 875, deviation: 0.25 },
      { direction: 'down', trailingValue: 70, value: 490, deviation: -0.3 },
    ])('passes the actual $direction change_pct result to the notification', async (fixture) => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(
        changingLikes(fixture.trailingValue)
      );
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: `rule-change-${fixture.direction}`,
          integrationId: null,
          metric: 'likes',
          comparator: 'change_pct',
          threshold: 20,
          direction: fixture.direction,
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0].rule).toEqual({
        comparator: 'change_pct',
        threshold: 20,
        direction: fixture.direction,
        value: fixture.value,
        baseline: 700,
        deviation: fixture.deviation,
      });
    });

    it('merges a rule firing onto a detector row sharing the same key (R4.3)', async () => {
      // Detector spikes on i1/impressions day-29; a user rule on the SAME
      // (integration, metric, day) also fires. Expect ONE persisted row carrying
      // the ruleId, and ONE notification — not a duplicate skipDuplicates drops.
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-42',
          integrationId: null,
          metric: 'impressions',
          comparator: 'gte',
          threshold: 500,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      const impressionRows = rows.filter(
        (r: any) => r.integrationId === 'i1' && r.metric === 'impressions'
      );
      // exactly one row for the shared key, and it carries the rule attribution
      expect(impressionRows).toHaveLength(1);
      expect(impressionRows[0].ruleId).toBe('rule-42');
      // The merged row stores the RULE evaluation, not the detector's trailing
      // mean: baseline 500 is the rule threshold, value 900 / deviation 0.8 are
      // the rule's actual result. The card labels this row `vs 500 threshold`;
      // keeping the detector baseline (100) would label it `vs 100 threshold`.
      expect(impressionRows[0].value).toBe(900);
      expect(impressionRows[0].baseline).toBe(500);
      expect(impressionRows[0].deviation).toBeCloseTo(0.8, 6);
      expect(impressionRows[0].direction).toBe('spike');
      // exactly one notification, carrying the rule result rather than the detector baseline
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(1);
      expect(notificationService.notifyAnalyticsAnomaly.mock.calls[0][0].rule).toEqual({
        comparator: 'gte',
        threshold: 500,
        direction: 'up',
        value: 900,
        baseline: 500,
        deviation: 0.8,
      });
      // the rule still stamps lastFiredAt inside the same transaction call
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][2]
      ).toEqual(['rule-42']);
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][3]
      ).toBeInstanceOf(Date);
    });

    it('merges a change_pct rule onto a detector row with the prior-7-day sum as the stored baseline', async () => {
      // 14 flat days of 100 likes, then a day-15 spike to 10,000. The detector
      // fires on the raw spike; a change_pct rule on the SAME (integration,
      // metric, day) also fires (trailing 7 days = 10,600 vs prior 7 = 700).
      // The merged row must store the rule's 7-day sums, not a detector mean.
      // Relative dates: the sweep only tests a fresh latest point (yesterday),
      // so fixed historical dates would be skipped as stale.
      const rows = Array.from({ length: 14 }, (_, i) => ({
        integrationId: 'i1',
        metric: 'likes',
        value: 100,
        date: dayjs.utc().subtract(15 - i, 'day').startOf('day').toDate(),
      }));
      rows.push({
        integrationId: 'i1',
        metric: 'likes',
        value: 10000,
        date: dayjs.utc().subtract(1, 'day').startOf('day').toDate(),
      });
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(rows);
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-change-merge',
          integrationId: null,
          metric: 'likes',
          comparator: 'change_pct',
          threshold: 20,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const persisted = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      const likeRows = persisted.filter(
        (r: any) => r.integrationId === 'i1' && r.metric === 'likes'
      );
      expect(likeRows).toHaveLength(1);
      expect(likeRows[0].ruleId).toBe('rule-change-merge');
      // The card resolves the rule comparator to `change_pct` and renders the
      // baseline as `vs 700 prior 7 days`; a detector baseline here would be
      // ~100 and mislabel the stored sum as an average.
      expect(likeRows[0].value).toBe(10600);
      expect(likeRows[0].baseline).toBe(700);
      expect(likeRows[0].deviation).toBeCloseTo(9900 / 700, 6);
      expect(likeRows[0].direction).toBe('spike');
    });

    it('keeps both rule firings when two rules match the same key (KAN-1956)', async () => {
      // Two enabled rules on the same channel/metric/day both fire. The shared
      // @@unique row can only carry one ruleId, but each fired rule must keep its
      // own notification context instead of the last rule overwriting the first.
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(
        flatFollowers(12000),
      );
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-first',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
        {
          id: 'rule-second',
          integrationId: null,
          metric: 'followers',
          comparator: 'gte',
          threshold: 11000,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      expect(analyticsRepository.createAnomaliesAndStampRules).toHaveBeenCalledTimes(1);
      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      expect(rows).toHaveLength(1);
      // First processed rule keeps the row attribution and stored evaluation;
      // a later rule must not overwrite either.
      expect(rows[0].ruleId).toBe('rule-first');
      expect(rows[0].value).toBe(12000);
      expect(rows[0].baseline).toBe(10000);
      expect(rows[0].deviation).toBeCloseTo(0.2, 6);
      expect(rows[0].direction).toBe('spike');
      // Both rules still stamp lastFiredAt in the same transaction.
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][2]
      ).toEqual(['rule-first', 'rule-second']);
      // One notification per fired rule, each with its own evaluation context.
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(2);
      const sent = notificationService.notifyAnalyticsAnomaly.mock.calls.map(
        (call: any[]) => call[0]
      );
      expect(sent.map((call: any) => call.rule)).toEqual([
        {
          comparator: 'gte',
          threshold: 10000,
          direction: 'up',
          value: 12000,
          baseline: 10000,
          deviation: 0.2,
        },
        {
          comparator: 'gte',
          threshold: 11000,
          direction: 'up',
          value: 12000,
          baseline: 11000,
          deviation: expect.closeTo(12000 / 11000 - 1, 10),
        },
      ]);
      // The notification's top-level context matches its own rule firing.
      expect(sent[1]).toMatchObject({
        direction: 'spike',
        value: 12000,
        baseline: 11000,
      });
    });

    it('keeps every matching rule when two rules merge onto a detector row (KAN-1956)', async () => {
      analyticsRepository.getSnapshotsForOrgSince.mockResolvedValue(spikeSeries());
      analyticsRepository.getEnabledAlertRules.mockResolvedValue([
        {
          id: 'rule-spike-a',
          integrationId: null,
          metric: 'impressions',
          comparator: 'gte',
          threshold: 500,
          direction: 'up',
          enabled: true,
          lastFiredAt: null,
        },
        {
          id: 'rule-spike-b',
          integrationId: null,
          metric: 'impressions',
          comparator: 'lte',
          threshold: 1000,
          direction: 'down',
          enabled: true,
          lastFiredAt: null,
        },
      ]);

      await activity.detectAnomalies('org-1');

      const rows = analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][0];
      const impressionRows = rows.filter(
        (r: any) => r.integrationId === 'i1' && r.metric === 'impressions'
      );
      expect(impressionRows).toHaveLength(1);
      // The first matching rule still owns the merged row's attribution and
      // evaluation (KAN-1957), and the second rule must not overwrite them.
      expect(impressionRows[0].ruleId).toBe('rule-spike-a');
      expect(impressionRows[0].value).toBe(900);
      expect(impressionRows[0].baseline).toBe(500);
      expect(impressionRows[0].deviation).toBeCloseTo(0.8, 6);
      expect(impressionRows[0].direction).toBe('spike');
      expect(
        analyticsRepository.createAnomaliesAndStampRules.mock.calls[0][2]
      ).toEqual(['rule-spike-a', 'rule-spike-b']);
      expect(notificationService.notifyAnalyticsAnomaly).toHaveBeenCalledTimes(2);
      const sent = notificationService.notifyAnalyticsAnomaly.mock.calls.map(
        (call: any[]) => call[0]
      );
      expect(sent.map((call: any) => call.rule)).toEqual([
        expect.objectContaining({ comparator: 'gte', threshold: 500, value: 900 }),
        expect.objectContaining({ comparator: 'lte', threshold: 1000, value: 900 }),
      ]);
      expect(sent[1]).toMatchObject({
        direction: 'drop',
        value: 900,
        baseline: 1000,
        deviation: -0.1,
      });
    });
  });

  describe('collectShortLinkSnapshots', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      {
        collectedAt: '2024-01-01T23:30:00.000Z',
        expectedDay: '2024-01-01T00:00:00.000Z',
      },
      {
        collectedAt: '2024-01-02T00:30:00.000Z',
        expectedDay: '2024-01-02T00:00:00.000Z',
      },
    ])(
      'dates snapshots by the UTC collection day at $collectedAt',
      async ({ collectedAt, expectedDay }) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(collectedAt));
        shortLinkSettingsService.getCollectionConfigs.mockResolvedValue([
          {
            identifier: 'bitly',
            version: 'v1',
            credentials: {},
            isActive: true,
          },
        ]);
        shortLinkSettingsService.getLinksForOrg.mockResolvedValue([
          {
            id: 'link-1',
            shortUrl: 'https://bit.ly/abc',
            provider: 'bitly',
            providerVersion: 'v1',
          },
        ]);
        providerResolutionService.resolveShortLink.mockReturnValue({
          capabilities: { statistics: true },
          credentialFields: [],
          linkStatistics: vi.fn().mockResolvedValue([
            { short: 'https://bit.ly/abc', clicks: '12' },
          ]),
        });

        await activity.collectShortLinkSnapshots('org-1');

        expect(
          shortLinkSettingsService.upsertSnapshotsBatch,
        ).toHaveBeenCalledWith([
          {
            shortLinkId: 'link-1',
            organizationId: 'org-1',
            date: new Date(expectedDay),
            clicks: 12,
          },
        ]);
      },
    );
  });

  describe('buildWeeklySummary (6.9)', () => {
    beforeEach(() => {
      analyticsRepository.getBestTimeIntegrations.mockResolvedValue([
        { id: 'i1', name: 'Instagram', providerIdentifier: 'instagram', picture: null },
        { id: 'i2', name: 'Facebook', providerIdentifier: 'facebook', picture: null },
      ]);
    });

    const snap = (integrationId: string, metric: string, value: number) => ({
      integrationId,
      metric,
      value,
      date: new Date(),
    });

    it('composes correct week-over-week flow totals, best channel and top post, and fires once', async () => {
      // This week (first getSnapshots call) then last week (second call).
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([
          snap('i1', 'impressions', 100),
          snap('i1', 'impressions', 50),
          snap('i2', 'impressions', 40),
          snap('i1', 'followers', 9999), // stock — excluded from sums
        ])
        .mockResolvedValueOnce([
          snap('i1', 'impressions', 60),
          snap('i2', 'impressions', 40),
        ]);
      // Post snapshots are lifetime levels: the old post has the larger raw
      // value (1,001 vs 500) but only grew by 1 this week. The weekly digest
      // must highlight the post that actually drove the week.
      const weekDate = new Date();
      analyticsRepository.getDayPostSnapshots.mockResolvedValue([
        {
          postId: 'p-old',
          integrationId: 'i1',
          metric: 'impressions',
          value: 1001,
          date: weekDate,
          post: { content: '<p>Old evergreen post</p>' },
        },
        {
          postId: 'p-new',
          integrationId: 'i1',
          metric: 'impressions',
          value: 500,
          date: weekDate,
          post: { content: '<p>Launch week!</p>' },
        },
      ]);
      analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations.mockResolvedValue([
        { postId: 'p-old', metric: 'impressions', value: 1000 },
      ]);

      const summary = await activity.buildWeeklySummary('org-1');

      // this week impressions = 190, last week = 100 → +90%
      expect(summary).not.toBeNull();
      const impressions = summary!.metrics.find((m) => m.metric === 'impressions');
      expect(impressions).toMatchObject({ thisWeek: 190, lastWeek: 100, changePct: 90 });
      // stock metric (followers) never enters the metric list
      expect(summary!.metrics.find((m) => m.metric === 'followers')).toBeUndefined();

      // best channel = i1 (150 vs i2's 40)
      expect(summary!.bestChannel).toMatchObject({ integrationId: 'i1', name: 'Instagram', total: 150 });

      // top post ranked by this week's contribution (500), not lifetime (1001)
      expect(summary!.topPost).toMatchObject({ postId: 'p-new', metric: 'impressions', value: 500 });
      expect(summary!.topPost!.title).toContain('Launch week!');

      expect(summary!.hasData).toBe(true);
      expect(notificationService.notifyWeeklyAnalyticsSummary).toHaveBeenCalledTimes(1);
      const payload = notificationService.notifyWeeklyAnalyticsSummary.mock.calls[0][0];
      expect(payload).toMatchObject({ orgId: 'org-1', bestChannelName: 'Instagram' });
      expect(payload.metrics[0]).toMatchObject({
        label: 'Impressions',
        format: 'count',
        thisWeek: 190,
        changePct: 90,
      });
    });

    it('reports percent metrics as a point difference, not a relative change', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([snap('i1', 'avg_view_percentage', 60)])
        .mockResolvedValueOnce([snap('i1', 'avg_view_percentage', 50)]);

      const summary = await activity.buildWeeklySummary('org-1');

      const percent = summary!.metrics.find(
        (m) => m.metric === 'avg_view_percentage'
      );
      // 50% → 60% is +10 percentage points; a relative change would report +20%.
      expect(percent).toMatchObject({
        label: 'Average View Percentage',
        format: 'percent',
        thisWeek: 60,
        lastWeek: 50,
        changePct: 10,
      });

      const payload = notificationService.notifyWeeklyAnalyticsSummary.mock
        .calls[0][0];
      expect(payload.metrics[0]).toMatchObject({
        label: 'Average View Percentage',
        format: 'percent',
        thisWeek: 60,
        changePct: 10,
      });
    });

    it('compares only complete days, excluding the partial current day', async () => {
      // Monday 02:00 — the local moment the weekly sweep fires. Today's rows
      // are only ~2 hours old, so both windows must end yesterday on UTC days.
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 5, 15, 2, 0, 0, 0));
      try {
        analyticsRepository.getSnapshots
          .mockResolvedValueOnce([]) // this week
          .mockResolvedValueOnce([]); // last week

        await activity.buildWeeklySummary('org-1');

        const [thisCall, lastCall] =
          analyticsRepository.getSnapshots.mock.calls;
        // Two adjacent, equal 7-day windows, both of complete days.
        expect(thisCall[2]).toEqual(new Date('2026-06-08T00:00:00.000Z'));
        expect(thisCall[3]).toEqual(new Date('2026-06-14T23:59:59.999Z'));
        expect(lastCall[2]).toEqual(new Date('2026-06-01T00:00:00.000Z'));
        expect(lastCall[3]).toEqual(new Date('2026-06-07T23:59:59.999Z'));
        // The current day (00:00 Monday onward) is never included.
        expect(thisCall[3].getTime()).toBeLessThan(
          new Date(2026, 5, 15).getTime()
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('averages multi-row percent metrics before computing the point difference', async () => {
      // Three 60% rows this week against three 50% rows last week. Aggregation
      // must average to 60 (not sum to 180) before the +10 point difference.
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([
          snap('i1', 'avg_view_percentage', 60),
          snap('i2', 'avg_view_percentage', 60),
          snap('i1', 'avg_view_percentage', 60),
        ])
        .mockResolvedValueOnce([
          snap('i1', 'avg_view_percentage', 50),
          snap('i2', 'avg_view_percentage', 50),
          snap('i1', 'avg_view_percentage', 50),
        ]);

      const summary = await activity.buildWeeklySummary('org-1');

      const percent = summary!.metrics.find(
        (m) => m.metric === 'avg_view_percentage'
      );
      expect(percent).toMatchObject({
        format: 'percent',
        thisWeek: 60,
        lastWeek: 50,
        changePct: 10,
      });
    });

    it('decodes HTML entities in the weekly top-post title', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([snap('i1', 'impressions', 100)])
        .mockResolvedValueOnce([snap('i1', 'impressions', 100)]);
      const weekDate = new Date();
      analyticsRepository.getDayPostSnapshots.mockResolvedValue([
        {
          postId: 'p-top',
          integrationId: 'i1',
          metric: 'impressions',
          value: 120,
          date: weekDate,
          post: { content: '<p>Fish &amp; chips&nbsp;day</p>' },
        },
      ]);
      analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations.mockResolvedValue([]);

      const summary = await activity.buildWeeklySummary('org-1');

      expect(summary!.topPost!.title).toBe('Fish & chips\u00a0day');
      const payload = notificationService.notifyWeeklyAnalyticsSummary.mock.calls[0][0];
      expect(payload.topPostTitle).toBe('Fish & chips\u00a0day');
    });

    it('yields null changePct when last week has no data', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([snap('i1', 'impressions', 200)])
        .mockResolvedValueOnce([]);

      const summary = await activity.buildWeeklySummary('org-1');

      const impressions = summary!.metrics.find((m) => m.metric === 'impressions');
      expect(impressions).toMatchObject({ thisWeek: 200, lastWeek: 0, changePct: null });
    });

    it('averages percent flow metrics for both weeks instead of summing them', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([
          snap('i1', 'avg_view_percentage', 50),
          snap('i2', 'avg_view_percentage', 70),
        ])
        .mockResolvedValueOnce([
          snap('i1', 'avg_view_percentage', 40),
          snap('i2', 'avg_view_percentage', 60),
        ]);

      const summary = await activity.buildWeeklySummary('org-1');

      const percent = summary!.metrics.find(
        (m) => m.metric === 'avg_view_percentage'
      );
      // avg(50, 70) = 60, never 120; avg(40, 60) = 50
      expect(percent).toMatchObject({ thisWeek: 60, lastWeek: 50 });
      const payload = notificationService.notifyWeeklyAnalyticsSummary.mock.calls[0][0];
      expect(payload.metrics[0]).toMatchObject({ thisWeek: 60 });
    });

    it('leaves percent metrics out of the best-channel total', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([
          snap('i1', 'impressions', 100),
          snap('i2', 'impressions', 50),
          snap('i2', 'avg_view_percentage', 90),
        ])
        .mockResolvedValueOnce([]);

      const summary = await activity.buildWeeklySummary('org-1');

      // i2's 90% is a level, not 90 extra events, so i1 still wins.
      expect(summary!.bestChannel).toMatchObject({
        integrationId: 'i1',
        total: 100,
      });
    });

    it('adds an anomaly recap line when anomalies were flagged this week', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([snap('i1', 'impressions', 100)])
        .mockResolvedValueOnce([snap('i1', 'impressions', 100)]);
      analyticsRepository.listAnomalies.mockResolvedValue([
        { id: 'a1', createdAt: new Date() },
        { id: 'a2', createdAt: new Date() },
      ]);

      const summary = await activity.buildWeeklySummary('org-1');

      expect(summary!.anomalyRecap).toBe('2 analytics alerts flagged this week');
      const payload = notificationService.notifyWeeklyAnalyticsSummary.mock.calls[0][0];
      expect(payload.anomalyRecap).toBe('2 analytics alerts flagged this week');
    });

    it("counts only this window's alerts in the anomaly recap", async () => {
      // Monday 02:30 local — the weekly sweep. The daily sweep flagged the
      // June 8 alert on June 9, so it belongs to last week's digest and must
      // not be counted again now that thisFrom starts on June 8.
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 5, 15, 2, 30));
      try {
        analyticsRepository.getSnapshots
          .mockResolvedValueOnce([snap('i1', 'impressions', 100)])
          .mockResolvedValueOnce([snap('i1', 'impressions', 100)]);
        analyticsRepository.listAnomalies.mockResolvedValue([
          { id: 'a1', createdAt: new Date(2026, 5, 15, 2, 10) },
          { id: 'a2', createdAt: new Date(2026, 5, 14, 2, 10) },
          { id: 'a3', createdAt: new Date(2026, 5, 8, 2, 10) },
        ]);

        const summary = await activity.buildWeeklySummary('org-1');

        expect(summary!.anomalyRecap).toBe(
          '2 analytics alerts flagged this week'
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns null and does NOT notify when the org has no integrations', async () => {
      analyticsRepository.getBestTimeIntegrations.mockResolvedValue([]);

      const summary = await activity.buildWeeklySummary('org-1');

      expect(summary).toBeNull();
      expect(notificationService.notifyWeeklyAnalyticsSummary).not.toHaveBeenCalled();
    });

    it('does not notify (no throw) when there is no flow data this week', async () => {
      analyticsRepository.getSnapshots
        .mockResolvedValueOnce([]) // this week
        .mockResolvedValueOnce([]); // last week

      const summary = await activity.buildWeeklySummary('org-1');

      expect(summary!.hasData).toBe(false);
      expect(notificationService.notifyWeeklyAnalyticsSummary).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // VPN channel egress — the cron/backfill fetches must run on the channel proxy
  // ---------------------------------------------------------------------------
  describe('VPN channel egress', () => {
    const vpnIntegration = {
      id: 'int-vpn',
      type: 'social',
      disabled: false,
      deletedAt: null,
      providerIdentifier: 'instagram',
      providerVersion: 'v1',
      organizationId: 'org-1',
      providerConfigId: 'cfg-1',
      internalId: 'ig-1',
      token: 'ig-token',
      tokenExpiration: null,
      refreshToken: 'ig-refresh',
      name: 'VPN channel',
      picture: null,
      rootInternalId: 'ig-1',
    } as any;

    it('fetches channel analytics inside the channel dispatcher', async () => {
      enableVpnSelection();
      let seen: any;
      const provider = {
        identifier: 'instagram',
        refreshWait: false,
        analytics: vi.fn(async () => {
          seen = getVpnDispatcher();
          return [];
        }),
      };
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue(provider);

      await activity.collectChannelSnapshotForIntegration('org-1', {
        ...vpnIntegration,
      });

      expect(seen).toBe(vpnDispatcher);
      expect(getVpnDispatcher()).toBeUndefined();
    });

    it('refreshes an expired channel token inside the channel dispatcher', async () => {
      enableVpnSelection();
      let seen: any;
      refreshIntegrationService.refresh.mockImplementation(async () => {
        seen = getVpnDispatcher();
        return { accessToken: 'fresh-token' };
      });
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue({
        identifier: 'instagram',
        refreshWait: false,
        analytics: vi.fn().mockResolvedValue([]),
      });

      await activity.collectChannelSnapshotForIntegration('org-1', {
        ...vpnIntegration,
        tokenExpiration: dayjs().subtract(1, 'day').toDate(),
      });

      expect(seen).toBe(vpnDispatcher);
    });

    it('fetches post analytics inside the channel dispatcher', async () => {
      enableVpnSelection();
      let seen: any;
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue({
        identifier: 'instagram',
        refreshWait: false,
        postAnalytics: vi.fn(async () => {
          seen = getVpnDispatcher();
          return [];
        }),
      });
      analyticsRepository.findPostsForSnapshots.mockResolvedValue([
        {
          id: 'post-1',
          organizationId: 'org-1',
          releaseId: 'release-1',
          publishDate: new Date(),
          integrationId: 'int-vpn',
          integration: { ...vpnIntegration },
        },
      ]);

      await activity.collectPostSnapshotsPage('org-1', 7);

      expect(seen).toBe(vpnDispatcher);
    });

    it('backfills channel analytics inside the channel dispatcher', async () => {
      enableVpnSelection();
      let seen: any;
      analyticsRepository.findIntegrationByIdRaw.mockResolvedValue({
        ...vpnIntegration,
      });
      integrationManager.getSocialIntegrationUnchecked.mockReturnValue({
        identifier: 'instagram',
        refreshWait: false,
        analytics: vi.fn(async () => {
          seen = getVpnDispatcher();
          return [];
        }),
      });

      await activity.backfillIntegration({
        integrationId: 'int-vpn',
        organizationId: 'org-1',
      });

      expect(seen).toBe(vpnDispatcher);
    });
  });

  describe('pruneEmailLogs', () => {
    afterEach(() => {
      delete process.env.EMAIL_LOG_RETENTION_DAYS;
    });

    it('passes a fractional retention window through instead of flooring it to zero', async () => {
      process.env.EMAIL_LOG_RETENTION_DAYS = '0.5';

      await activity.pruneEmailLogs();

      expect(emailLogService.prune).toHaveBeenCalledWith(0.5);
    });

    it('falls back to 90 days for an unusable retention value', async () => {
      process.env.EMAIL_LOG_RETENTION_DAYS = '0.000000001';

      await activity.pruneEmailLogs();

      expect(emailLogService.prune).toHaveBeenCalledWith(90);
    });
  });
});
