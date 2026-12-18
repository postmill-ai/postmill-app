import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { mapWithConcurrency } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { trackRun } from './track-run';

// KAN-2598: cap concurrent side-effect steps inside the bounded recovery batch
// so a backlog never opens a burst of cancel/notification steps at once.
export const STALE_PUBLISHING_NOTIFY_CONCURRENCY = 5;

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
        // KAN-2598: the repository caps `flagged` to a bounded batch per sweep;
        // the small pool additionally bounds how many steps/provider effects are
        // in flight at once.
        const flaggedRows = (flagged ?? [])
          .filter((row) => row?.id && row?.organizationId)
          .map((row) => ({
            id: row.id,
            organizationId: row.organizationId,
            integrationName: row.integrationName ?? '',
          }));
        const results = await mapWithConcurrency(
          flaggedRows,
          STALE_PUBLISHING_NOTIFY_CONCURRENCY,
          async (flaggedRow): Promise<PromiseSettledResult<void>> => {
            try {
              await step.run(`notify-stale-publishing-${flaggedRow.id}`, () =>
                postActivity.notifyStalePublishing([flaggedRow])
              );
              return { status: 'fulfilled', value: undefined };
            } catch (reason) {
              return { status: 'rejected', reason };
            }
          }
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
