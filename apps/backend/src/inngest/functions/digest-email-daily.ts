import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { DigestActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/digest.activity';
import {
  digestSendOneEvent,
  InngestEvents,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import dayjs from 'dayjs';

export const createDigestEmailDaily = (digestActivity: DigestActivity) =>
  inngest.createFunction(
    {
      id: 'digest-email-daily',
      triggers: [{ cron: 'TZ=America/New_York 0 9 * * *' }],
    },
    async ({ step }) => {
      const dailyTargets = await step.run('get-daily-digest-targets', () =>
        digestActivity.getPendingDigestTargets('daily')
      );

      // A failed daily/weekly -> instant transition flush can leave queue rows
      // that no scheduled cadence owns. The daily run is also the one-off
      // sweep for those rows. It deliberately lives only here (not in the
      // weekly run), so a Monday does not fan out the same leftovers twice.
      const instantLeftovers = await step.run('get-instant-digest-leftovers', () =>
        digestActivity.getPendingDigestTargets('instant')
      );

      const today = dayjs().format('YYYY-MM-DD');
      const events = [
        ...dailyTargets.map((target) => ({
          name: 'digest/send-one' as const,
          data: {
            userId: target.userId,
            email: target.email,
            organizationId: target.organizationId,
            frequency: 'daily' as const,
          } as InngestEvents['digest/send-one']['data'],
          id: `digest:daily:${target.userId}:${target.organizationId}:${today}`,
        })),
        ...instantLeftovers.map((target) => ({
          name: 'digest/send-one' as const,
          data: {
            userId: target.userId,
            email: target.email,
            organizationId: target.organizationId,
            frequency: 'instant' as const,
          } as InngestEvents['digest/send-one']['data'],
          // Stable per user/org/day: an Inngest retry of the cron dedupes, and
          // the claim's delivery id makes the email itself idempotent.
          id: `digest:instant:${target.userId}:${target.organizationId}:${today}`,
        })),
      ];

      if (events.length === 0) {
        return { fannedOut: 0 };
      }

      await step.sendEvent('fan-out-daily-digests', events);

      return { fannedOut: events.length };
    }
  );

export const createDigestSendOne = (digestActivity: DigestActivity) =>
  inngest.createFunction(
    {
      id: 'digest-send-one',
      // The 09:00 daily/weekly crons fan out every target at once. Bound
      // simultaneous SMTP/API sends so a large installation cannot burst the
      // provider into throttling and retries. Inngest queues the remaining
      // events; do not add a function rateLimit, which drops excess events.
      concurrency: 5,
      triggers: [digestSendOneEvent],
    },
    async ({ step, event }) => {
      const result = await step.run('send-one-digest', () =>
        // The event id is stable across Inngest step retries, so it doubles as
        // the claim token: a retry resumes its own active digest claim instead
        // of being rejected as a different caller.
        digestActivity.sendOneDigest(event.data, event.id)
      );
      return result;
    }
  );
