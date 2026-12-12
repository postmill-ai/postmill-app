import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: {
    send: vi.fn(),
    createFunction: vi.fn(),
  },
}));

import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import {
  analyticsSyncIntegrationEvent,
  analyticsSyncOrgEvent,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import {
  createAnalyticsCollection,
  createAnalyticsSyncOrg,
  createAnalyticsSyncIntegration,
} from './analytics-collection';
import { createMockStep, captureFunctionHandler } from '../test/step.mock';
import { ChannelSnapshotIntegrationRef } from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';

const makeActivity = () => ({
  getAllOrganizationIds: vi.fn().mockResolvedValue(['org-1', 'org-2']),
  getChannelSnapshotIntegrationIds: vi.fn().mockResolvedValue([]),
  collectChannelSnapshots: vi.fn().mockResolvedValue(undefined),
  collectChannelSnapshotForIntegration: vi.fn().mockResolvedValue(undefined),
  collectPostSnapshots: vi.fn().mockResolvedValue(undefined),
  collectPostSnapshotsPage: vi.fn().mockResolvedValue({ processed: 0 }),
  detectAnomalies: vi.fn().mockResolvedValue(undefined),
  pruneAndRollupSnapshots: vi.fn().mockResolvedValue(undefined),
  notifySnapshotComplete: vi.fn().mockResolvedValue(undefined),
  buildWeeklySummary: vi.fn().mockResolvedValue(null),
  probeWatchedAccounts: vi.fn().mockResolvedValue(undefined),
  collectShortLinkSnapshots: vi.fn().mockResolvedValue(undefined),
  pruneShortLinkSnapshots: vi.fn().mockResolvedValue(undefined),
  pruneEmailLogs: vi.fn().mockResolvedValue(undefined),
});

const makeRunRepo = () => ({
  recordStart: vi.fn().mockResolvedValue('2020-01-01T00:00:00.000Z'),
  recordComplete: vi.fn().mockResolvedValue(undefined),
  recordFailed: vi.fn().mockResolvedValue(undefined),
  getAllLatest: vi.fn().mockResolvedValue([]),
});

describe('createAnalyticsCollection (cron, fan-out)', () => {
  let analyticsActivity: ReturnType<typeof makeActivity>;
  let runRepo: ReturnType<typeof makeRunRepo>;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    analyticsActivity = makeActivity();
    runRepo = makeRunRepo();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createAnalyticsCollection(analyticsActivity as any, runRepo as any);
  });

  it('registers a daily UTC cron handler with concurrency 1', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'analytics-collection',
        concurrency: 1,
        triggers: [{ cron: 'TZ=UTC 0 2 * * *' }],
      }),
      expect.any(Function)
    );
  });

  it('reads org ids, fans out one analytics/sync-org event per org, then prunes email logs', async () => {
    const step = createMockStep();

    await getHandler()({ step });

    expect(step.run).toHaveBeenCalledWith('get-org-ids', expect.any(Function));
    expect(analyticsActivity.getAllOrganizationIds).toHaveBeenCalled();

    expect(runRepo.recordStart).toHaveBeenCalledWith('analytics-collection');
    expect(runRepo.recordComplete).toHaveBeenCalledWith(
      'analytics-collection',
      '2020-01-01T00:00:00.000Z'
    );

    // One fan-out batch: an 'analytics/sync-org' event per org.
    expect(step.sendEvent).toHaveBeenCalledWith('fan-out-analytics', [
      { name: 'analytics/sync-org', data: { organizationId: 'org-1' } },
      { name: 'analytics/sync-org', data: { organizationId: 'org-2' } },
    ]);

    // The cron itself no longer does per-org work.
    expect(analyticsActivity.collectChannelSnapshots).not.toHaveBeenCalled();
    expect(analyticsActivity.collectPostSnapshots).not.toHaveBeenCalled();
    expect(analyticsActivity.pruneAndRollupSnapshots).not.toHaveBeenCalled();

    // The trailing cron-level prune step stays.
    expect(step.run).toHaveBeenCalledWith(
      'prune-email-logs',
      expect.any(Function)
    );
  });

  it('does not fan out when there are no orgs', async () => {
    analyticsActivity.getAllOrganizationIds.mockResolvedValue([]);
    const step = createMockStep();

    await getHandler()({ step });

    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(step.run).toHaveBeenCalledWith(
      'prune-email-logs',
      expect.any(Function)
    );
  });
});

describe('createAnalyticsSyncOrg (per-org event handler)', () => {
  let analyticsActivity: ReturnType<typeof makeActivity>;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    analyticsActivity = makeActivity();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createAnalyticsSyncOrg(analyticsActivity as any);
  });

  it('registers an event handler with a concurrency cap', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'analytics-sync-org',
        concurrency: 5,
        triggers: [analyticsSyncOrgEvent],
      }),
      expect.any(Function)
    );
  });

  const integration = (id: string): ChannelSnapshotIntegrationRef => ({
    id,
    type: 'social',
    disabled: false,
    deletedAt: null,
    providerIdentifier: 'facebook',
    providerVersion: 'v1',
    internalId: `fb-${id}`,
    token: 'tok',
    tokenExpiration: null,
    refreshToken: 'refresh',
    name: `FB Page ${id}`,
    picture: null,
    rootInternalId: `fb-${id}`,
    organizationId: 'org-9',
    providerConfigId: null,
  });

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('invokes one channel collection per integration, then runs the remaining per-org steps', async () => {
    analyticsActivity.getChannelSnapshotIntegrationIds.mockResolvedValue([
      integration('int-1'),
    ]);
    const step = createMockStep();

    await getHandler()({
      step,
      event: { data: { organizationId: 'org-9' } },
    });

    expect(step.run).toHaveBeenCalledWith(
      'list-channel-snapshot-integrations',
      expect.any(Function)
    );
    // KAN-1148: channel collections are joined invocations, not fire-and-forget
    // events, so the parent can wait for their writes.
    expect(step.invoke).toHaveBeenCalledWith(
      'sync-channel-int-1',
      expect.objectContaining({
        function: expect.objectContaining({
          opts: expect.objectContaining({
            functionId: 'analytics-sync-integration',
          }),
        }),
        data: expect.objectContaining({
          organizationId: 'org-9',
          id: 'int-1',
        }),
      })
    );
    expect(step.sendEvent).not.toHaveBeenCalledWith(
      'fan-out-channel-snapshots',
      expect.anything()
    );
    expect(step.run).toHaveBeenCalledWith('collect-post-page-start', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('prune', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('side-effects', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('probe-watched', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('shortlink-snap', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('shortlink-prune', expect.any(Function));

    expect(analyticsActivity.collectChannelSnapshots).not.toHaveBeenCalled();
    expect(analyticsActivity.collectPostSnapshotsPage).toHaveBeenCalledWith('org-9', 30, undefined);
    expect(analyticsActivity.pruneAndRollupSnapshots).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.notifySnapshotComplete).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.probeWatchedAccounts).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.collectShortLinkSnapshots).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.pruneShortLinkSnapshots).toHaveBeenCalledWith('org-9');
  });

  it('does not run any channel-dependent read until every channel invocation settles', async () => {
    analyticsActivity.getChannelSnapshotIntegrationIds.mockResolvedValue([
      integration('int-1'),
      integration('int-2'),
    ]);
    const step = createMockStep();
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    step.invoke
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveSecond = resolve;
        })
      );

    const run = getHandler()({
      step,
      event: { data: { organizationId: 'org-9' } },
    });

    await flush();

    // Both channel writes are still in flight: no consumer may read them yet.
    expect(analyticsActivity.collectPostSnapshotsPage).not.toHaveBeenCalled();
    expect(analyticsActivity.detectAnomalies).not.toHaveBeenCalled();
    expect(analyticsActivity.pruneAndRollupSnapshots).not.toHaveBeenCalled();
    expect(analyticsActivity.notifySnapshotComplete).not.toHaveBeenCalled();
    expect(analyticsActivity.collectShortLinkSnapshots).not.toHaveBeenCalled();

    resolveFirst();
    await flush();

    // One channel is still running, so dependent work is still deferred.
    expect(analyticsActivity.detectAnomalies).not.toHaveBeenCalled();
    expect(analyticsActivity.notifySnapshotComplete).not.toHaveBeenCalled();

    resolveSecond();
    await run;

    expect(analyticsActivity.collectPostSnapshotsPage).toHaveBeenCalledWith('org-9', 30, undefined);
    expect(analyticsActivity.detectAnomalies).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.pruneAndRollupSnapshots).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.notifySnapshotComplete).toHaveBeenCalledWith('org-9');
  });

  it('still runs the remaining per-org work when a channel invocation fails', async () => {
    analyticsActivity.getChannelSnapshotIntegrationIds.mockResolvedValue([
      integration('int-1'),
      integration('int-2'),
    ]);
    const step = createMockStep();
    step.invoke
      .mockRejectedValueOnce(new Error('channel collection failed'))
      .mockResolvedValueOnce(undefined);

    await getHandler()({
      step,
      event: { data: { organizationId: 'org-9' } },
    });

    // A failed child has already exhausted its own retries; the rest of the
    // sweep (and the other channel's data) must not be discarded.
    expect(analyticsActivity.detectAnomalies).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.pruneAndRollupSnapshots).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.notifySnapshotComplete).toHaveBeenCalledWith('org-9');
  });

  it('skips channel invocation when the org has no integrations', async () => {
    analyticsActivity.getChannelSnapshotIntegrationIds.mockResolvedValue([]);
    const step = createMockStep();

    await getHandler()({
      step,
      event: { data: { organizationId: 'org-9' } },
    });

    expect(step.invoke).not.toHaveBeenCalled();
    expect(analyticsActivity.detectAnomalies).toHaveBeenCalledWith('org-9');
    expect(analyticsActivity.notifySnapshotComplete).toHaveBeenCalledWith('org-9');
  });

  it('checkpoints post-snapshot pagination across durable steps when there are more pages', async () => {
    analyticsActivity.collectPostSnapshotsPage
      .mockResolvedValueOnce({ processed: 500, nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ processed: 100 });

    const step = createMockStep();

    await getHandler()({
      step,
      event: { data: { organizationId: 'org-9' } },
    });

    expect(step.run).toHaveBeenCalledWith('collect-post-page-start', expect.any(Function));
    expect(step.run).toHaveBeenCalledWith('collect-post-page-cursor-1', expect.any(Function));
    expect(analyticsActivity.collectPostSnapshotsPage).toHaveBeenCalledTimes(2);
    expect(analyticsActivity.collectPostSnapshotsPage).toHaveBeenNthCalledWith(1, 'org-9', 30, undefined);
    expect(analyticsActivity.collectPostSnapshotsPage).toHaveBeenNthCalledWith(2, 'org-9', 30, 'cursor-1');
  });
});

describe('createAnalyticsSyncIntegration (per-integration event handler)', () => {
  let analyticsActivity: ReturnType<typeof makeActivity>;
  let getHandler: () => any;

  beforeEach(() => {
    vi.clearAllMocks();
    analyticsActivity = makeActivity();
    getHandler = captureFunctionHandler(vi.mocked(inngest.createFunction));
    createAnalyticsSyncIntegration(analyticsActivity as any);
  });

  it('registers an event handler with a concurrency cap', () => {
    expect(inngest.createFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'analytics-sync-integration',
        concurrency: 10,
        triggers: [analyticsSyncIntegrationEvent],
      }),
      expect.any(Function)
    );
  });

  it('collects the channel snapshot for the requested integration', async () => {
    const step = createMockStep();
    const event = {
      data: {
        id: 'int-1',
        type: 'social',
        disabled: false,
        deletedAt: null,
        providerIdentifier: 'facebook',
        providerVersion: null,
        internalId: 'fb-1',
        token: 'tok',
        tokenExpiration: null,
        refreshToken: 'refresh',
        name: 'FB Page',
        picture: null,
        rootInternalId: 'fb-1',
        organizationId: 'org-9',
        providerConfigId: null,
      } as ChannelSnapshotIntegrationRef,
    };

    await getHandler()({ step, event });

    expect(step.run).toHaveBeenCalledWith(
      'collect-channel-int-1',
      expect.any(Function)
    );
    expect(analyticsActivity.collectChannelSnapshotForIntegration).toHaveBeenCalledWith(
      'org-9',
      expect.objectContaining({ id: 'int-1', providerIdentifier: 'facebook', internalId: 'fb-1', token: 'tok' }),
      7
    );
  });
});
