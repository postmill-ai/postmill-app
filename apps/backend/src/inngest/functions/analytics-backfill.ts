import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { analyticsBackfillEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { AnalyticsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';

export const createAnalyticsBackfill = (analyticsActivity: AnalyticsActivity) =>
  inngest.createFunction(
    {
      id: 'analytics-backfill',
      // The KAN-1136 upgrade step fans out one run per affected channel, and
      // an Instagram/Threads run issues ~91 sequential day requests. Cap the
      // burst so it cannot take every concurrency slot from post-publish-*.
      concurrency: 10,
      triggers: [analyticsBackfillEvent],
    },
    async ({ step, event }) => {
      const { integrationId, organizationId } = event.data;
      let offsetDays = 0;
      for (;;) {
        // Each bounded window is its own durable, memoized step: rows are
        // persisted per window so a later throttled/failed window never
        // discards earlier batches, and a resume replays completed windows.
        const result = (await step.run(
          offsetDays === 0 ? 'backfill' : `backfill-${offsetDays}`,
          () =>
            analyticsActivity.backfillIntegration(
              offsetDays === 0
                ? { integrationId, organizationId }
                : { integrationId, organizationId, offsetDays }
            )
        )) as { nextOffsetDays?: number } | undefined;
        if (!result?.nextOffsetDays) break;
        offsetDays = result.nextOffsetDays;
      }
    }
  );
