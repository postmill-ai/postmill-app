import { referenceFunction } from 'inngest';
import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import {
  analyticsSyncIntegrationEvent,
  analyticsSyncOrgEvent,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import {
  AnalyticsActivity,
  ChannelSnapshotIntegrationRef,
  LegacyChannelSnapshotIntegration,
} from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { trackRun } from './track-run';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

const INTEGRATION_DAYS_BACK = 7;

// KAN-1148: the per-org handler runs one child execution per channel through
// `step.invoke` rather than fire-and-forget `step.sendEvent`, so it can join on
// every channel write before running the anomaly detector, rollup/prune,
// `analytics.snapshot_complete` webhook and weekly summary. `referenceFunction`
// keeps the factory decoupled from `createAnalyticsSyncIntegration` (the child
// is registered independently in `functions/index.ts`).
const analyticsSyncIntegrationFn = referenceFunction({
  functionId: 'analytics-sync-integration',
});

// The cron only fans out one `analytics/sync-org` event per org; the per-org work runs in
// `analytics-sync-org` (below) with its own concurrency cap. A slow org never blocks the rest
// of the daily sweep (separate invocations), parallelism is bounded by that cap, and each
// per-org operation keeps its own memoized step.run so a retry/resume stays idempotent.
export const createAnalyticsCollection = (
  analyticsActivity: AnalyticsActivity,
  runRepo: InngestRunService
) =>
  inngest.createFunction(
    {
      id: 'analytics-collection',
      concurrency: 1,
      triggers: [{ cron: 'TZ=UTC 0 2 * * *' }],
    },
    async ({ step }) =>
      trackRun(step, runRepo, 'analytics-collection', async () => {
        const orgIds = await step.run('get-org-ids', () =>
          analyticsActivity.getAllOrganizationIds()
        );

        // Fan out one event per org. No event `id` (idempotency key) — each daily sweep must
        // produce a fresh sync, and a stable id would dedupe all later sweeps into the first.
        if (orgIds.length > 0) {
          await step.sendEvent(
            'fan-out-analytics',
            orgIds.map((organizationId) => ({
              name: 'analytics/sync-org' as const,
              data: { organizationId },
            }))
          );
        }

        await step
          .run('prune-email-logs', () => analyticsActivity.pruneEmailLogs())
          .catch(() => {});
      })
  );

// Per-org analytics sync, triggered by the cron's fan-out. `concurrency` bounds how many orgs
// sync at once. Each operation is its OWN step.run (channel collections are parallel
// `step.invoke` children), so on a retry/resume the already-completed steps are skipped; the
// side-effect steps swallow errors so one failing side-effect can't fail the org. Mirrors
// `createCommentsSyncOrg`.
export const createAnalyticsSyncOrg = (analyticsActivity: AnalyticsActivity) =>
  inngest.createFunction(
    {
      id: 'analytics-sync-org',
      concurrency: 5,
      triggers: [analyticsSyncOrgEvent],
    },
    async ({ step, event }) => {
      const { organizationId } = event.data;

      // I-02: one durable child execution per integration. The invocations run
      // in parallel (bounded by `analytics-sync-integration`'s own concurrency),
      // so a slow/failing channel still can't block another channel — but unlike
      // the old fire-and-forget `step.sendEvent` fan-out, the parent now joins on
      // every invocation before running anything that reads channel snapshots.
      const integrations = await step.run(
        'list-channel-snapshot-integrations',
        () => analyticsActivity.getChannelSnapshotIntegrationIds(organizationId)
      );
      if (integrations.length > 0) {
        // KAN-1148: `snapshot_complete` consumers, anomaly detection, the
        // rollup/prune pass and the Monday summary all read channel snapshots,
        // so they must only run once every channel write for this sweep has
        // settled. `allSettled` keeps a single failed channel (already retried by
        // the child) from failing the whole org or suppressing the other
        // channels' dependent work; its own failure is recorded on the child run.
        // Send only the scoped reference: the child re-reads credentials itself.
        await Promise.allSettled(
          integrations.map((integration) =>
            step.invoke(`sync-channel-${integration.id}`, {
              function: analyticsSyncIntegrationFn,
              data: { id: integration.id, organizationId },
            })
          )
        );
      }
      // I-04: checkpoint each post-snapshot page in its own durable step so a
      // retry/resume resumes from the last completed page instead of restarting
      // the entire org sweep.
      let cursor: string | undefined;
      do {
        const result = await step.run(
          `collect-post-page-${cursor ?? 'start'}`,
          () => analyticsActivity.collectPostSnapshotsPage(organizationId, 30, cursor)
        );
        cursor = result.nextCursor;
      } while (cursor);
      // Detect anomalies on the fresh channel snapshots, BEFORE prune so the
      // latest day is present. Durable + idempotent (unique key), and the
      // activity swallows its own errors — never fail the sweep.
      await step
        .run('detect-anomalies', () =>
          analyticsActivity.detectAnomalies(organizationId)
        )
        .catch(() => {});
      await step.run('prune', () =>
        analyticsActivity.pruneAndRollupSnapshots(organizationId)
      );
      await step
        .run('side-effects', () =>
          analyticsActivity.notifySnapshotComplete(organizationId)
        )
        .catch(() => {});
      await step
        .run('probe-watched', () =>
          analyticsActivity.probeWatchedAccounts(organizationId)
        )
        .catch(() => {});
      await step
        .run('shortlink-snap', () =>
          analyticsActivity.collectShortLinkSnapshots(organizationId)
        )
        .catch(() => {});
      await step
        .run('shortlink-prune', () =>
          analyticsActivity.pruneShortLinkSnapshots(organizationId)
        )
        .catch(() => {});

      // 6.9: fire the weekly "your week in numbers" digest once per week per org,
      // on Monday (UTC — the sweep's cron is TZ=UTC), after the sweep so the
      // numbers include the freshest COMPLETE-day snapshots (the activity
      // excludes today's partial day from both windows). The day check runs
      // inside the step so it's memoized on replay; the activity is itself
      // non-fatal and the step swallows errors, so this can never fail the
      // sweep. Respects the `analytics` category preference automatically (via
      // NotificationService).
      await step
        .run('weekly-summary', () => {
          if (dayjs.utc().day() !== 1) return Promise.resolve();
          return analyticsActivity.buildWeeklySummary(organizationId);
        })
        .catch(() => {});
    }
  );

// Per-integration channel snapshot, invoked by the per-org handler (the event
// trigger remains for manually emitted/legacy runs). Each integration gets its
// own durable execution, so retries are scoped to the failing channel (I-02),
// while the parent joins on it before reading channel snapshots (KAN-1148).
export const createAnalyticsSyncIntegration = (
  analyticsActivity: AnalyticsActivity
) =>
  inngest.createFunction(
    {
      id: 'analytics-sync-integration',
      concurrency: 10,
      triggers: [analyticsSyncIntegrationEvent],
    },
    async ({ step, event }) => {
      const integration = event.data as
        | ChannelSnapshotIntegrationRef
        | LegacyChannelSnapshotIntegration;
      const { organizationId } = integration;

      await step.run(`collect-channel-${integration.id}`, () =>
        analyticsActivity.collectChannelSnapshotForIntegration(
          organizationId,
          integration,
          INTEGRATION_DAYS_BACK
        )
      );
    }
  );
