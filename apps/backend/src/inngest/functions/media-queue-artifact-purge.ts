import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { RetentionActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/retention.activity';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { trackRun } from './track-run';

export const createMediaQueueArtifactPurge = (
  retentionActivity: RetentionActivity,
  runRepo: InngestRunService
) =>
  inngest.createFunction(
    {
      id: 'media-queue-artifact-purge',
      concurrency: 1,
      triggers: [{ cron: 'TZ=UTC 15 * * * *' }],
    },
    async ({ step }) =>
      trackRun(step, runRepo, 'media-queue-artifact-purge', () =>
        step.run('purge-media-queue-artifacts', () =>
          retentionActivity.purgeMediaQueueArtifacts()
        )
      )
  );
