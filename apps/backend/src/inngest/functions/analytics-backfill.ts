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
      await step.run('backfill', () => {
        const { integrationId, organizationId } = event.data;
        return analyticsActivity.backfillIntegration({
          integrationId,
          organizationId,
        });
      });
    }
  );
