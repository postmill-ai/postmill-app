import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { createTool } from '@mastra/core/tools';
import { Injectable } from '@nestjs/common';
import { MediaStudioService } from '@postmill-ai/nestjs-libraries/media/studio/media-studio.service';
import { z } from 'zod';
import { parseOrg, requireToolPermission } from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';

const jobStatusSchema = z.object({
  id: z.string(),
  operation: z.string(),
  status: z.string(),
  fileId: z.string().nullable(),
  error: z.string().nullable(),
});

@Injectable()
export class MediaJobStatusTool implements AgentToolInterface {
  constructor(private _mediaStudio: MediaStudioService) {}
  name = 'mediaJobStatus';

  run() {
    return createTool({
      id: 'mediaJobStatus',
      description:
        'Check the status of AI media generation jobs. Pass a provider to list recent jobs, or a jobId to look up a single job.',
      inputSchema: z.object({
        provider: z
          .string()
          .optional()
          .describe('Provider identifier to list recent jobs for'),
        jobId: z
          .string()
          .optional()
          .describe('Single job id to look up'),
      }),
      mcp: {
        annotations: {
          title: 'Media Job Status',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      outputSchema: z.union([
        z.array(jobStatusSchema),
        z.object({ error: z.string() }),
      ]),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        requireToolPermission(context, 'mediaJobStatus', inputData);
        const org = parseOrg(context);

        if (inputData.provider) {
          const jobs = await this._mediaStudio.listJobs(org.id, inputData.provider);
          return jobs.map((j) => ({
            id: j.id,
            operation: j.operation,
            status: j.status,
            fileId: j.fileId ?? null,
            error: j.error ?? null,
          }));
        }

        if (inputData.jobId) {
          // Org-scoped read: drives the job when active and resolves its File row.
          // Identical response for missing vs foreign (no existence oracle).
          const job = await this._mediaStudio.getJob(org.id, inputData.jobId);
          if (!job) {
            return { error: `Job ${inputData.jobId} not found` };
          }
          return [
            {
              id: job.id,
              operation: job.operation,
              status: job.status,
              fileId: job.fileId ?? null,
              error: job.error ?? null,
            },
          ];
        }

        return { error: 'Provide either provider or jobId' };
      },
    });
  }
}
