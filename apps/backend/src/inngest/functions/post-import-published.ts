import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { postImportPublishedEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';

export const createPostImportPublished = (postActivity: PostActivity) =>
  inngest.createFunction(
    { id: 'post-import-published', concurrency: 2, triggers: [postImportPublishedEvent] },
    async ({ step, event }) => {
      await step.run('import-published-posts', () => {
        const { integrationId, organizationId } = event.data;
        return postActivity.importPublishedPosts({
          integrationId,
          organizationId,
        });
      });
    }
  );
