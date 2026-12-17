import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { trackRun } from './track-run';

export const createMissingPostFinder = (
  postActivity: PostActivity,
  runRepo: InngestRunService
) =>
  inngest.createFunction(
    {
      id: 'missing-post-finder',
      concurrency: 1,
      triggers: [{ cron: 'TZ=UTC 0 * * * *' }],
    },
    async ({ step }) =>
      trackRun(step, runRepo, 'missing-post-finder', async () => {
        // KAN-2371: commit the stale-PUBLISHING flags in their own memoized
        // step, then send cancel/review-notice side effects from the memoized
        // identities. If a send fails, retrying that step still targets the
        // rows even though they no longer match PUBLISHING.
        const flagged = await step.run('recover-stale-publishing', () =>
          postActivity.recoverStalePublishing()
        );
        for (const row of flagged ?? []) {
          if (!row?.id || !row.organizationId) continue;
          const flaggedRow = {
            id: row.id,
            organizationId: row.organizationId,
            integrationName: row.integrationName ?? '',
          };
          await step.run(`notify-stale-publishing-${flaggedRow.id}`, () =>
            postActivity.notifyStalePublishing([flaggedRow])
          );
        }
        await step.run('find-missing', () =>
          postActivity.searchForMissingThreeHoursPosts()
        );
      })
  );
