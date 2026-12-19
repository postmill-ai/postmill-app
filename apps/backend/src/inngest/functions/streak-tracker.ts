import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { streakStartEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { EmailActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/email.activity';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';

export const createStreakTracker = (
  emailActivity: EmailActivity,
  postActivity: PostActivity
) =>
  inngest.createFunction(
    {
      id: 'streak-tracker',
      // A new start supersedes any earlier tracker for the same org without
      // relying on cross-event cancel rules or event delivery order. This
      // keeps exactly one active tracker per org (one reminder/end write) and
      // prevents a late cancel from terminating the newly started run.
      singleton: {
        key: 'event.data.organizationId',
        mode: 'cancel',
      },
      triggers: [streakStartEvent],
    },
    async ({ step, event }) => {
      const { organizationId } = event.data;
      await step.run('set-streak-start', () =>
        emailActivity.setStreak(organizationId, 'start')
      );
      await step.sleep('wait-22h', '22h');
      // Route through the v2 notification pipeline (category 'streak') so the
      // reminder respects per-user preferences and lands in the in-app bell.
      await step.run('send-reminder', () =>
        postActivity.notifyStreakReminder(organizationId)
      );
      await step.sleep('wait-2h', '2h');
      await step.run('set-streak-end', () =>
        emailActivity.setStreak(organizationId, 'end')
      );
    }
  );
