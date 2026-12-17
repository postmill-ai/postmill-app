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
        // KAN-2410: start every flagged row's memoized side-effect step
        // independently so one row that keeps failing cannot prevent later
        // rows from receiving their cancel event and review notice. Settle all
        // of them before re-throwing: completed rows stay memoized on replay,
        // while failed rows are retried.
        const results = await Promise.allSettled(
          (flagged ?? [])
            .filter((row) => row?.id && row?.organizationId)
            .map((row) => {
              const flaggedRow = {
                id: row.id,
                organizationId: row.organizationId,
                integrationName: row.integrationName ?? '',
              };
              return step.run(`notify-stale-publishing-${flaggedRow.id}`, () =>
                postActivity.notifyStalePublishing([flaggedRow])
              );
            })
        );
        const rejected = results.find((result) => result.status === 'rejected');
        if (rejected && rejected.status === 'rejected') {
          throw rejected.reason;
        }
        await step.run('find-missing', () =>
          postActivity.searchForMissingThreeHoursPosts()
        );
      })
  );
