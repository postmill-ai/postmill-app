import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { templateStoreSubmitEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import { TemplateStoreSubmissionService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store-submission.service';
import { TEMPLATE_STORE_SUBMISSION_FUNCTION_ID } from '@postmill-ai/nestjs-libraries/inngest/function-ids';

export const createTemplateStoreSubmission = (service: TemplateStoreSubmissionService) =>
  inngest.createFunction(
    {
      id: TEMPLATE_STORE_SUBMISSION_FUNCTION_ID,
      concurrency: { limit: 2 },
      triggers: [templateStoreSubmitEvent],
    },
    async ({ step, event }) =>
      step.run('advance-submission', () => service.processOne(event.data.submissionId))
  );
