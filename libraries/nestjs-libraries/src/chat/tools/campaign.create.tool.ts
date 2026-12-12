import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { CampaignsService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.service';
import { CAMPAIGN_GOAL_METRICS } from '@postmill-ai/nestjs-libraries/dtos/campaigns/campaign-goals.dto';
import {
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';

@Injectable()
export class CampaignCreateTool implements AgentToolInterface {
  constructor(private _campaignsService: CampaignsService) {}
  name = 'campaignCreate';

  run() {
    return createTool({
      id: this.name,
      description: `Create a new campaign folder. Campaigns group posts, channels, files, and planning notes. Requires write scope.`,
      inputSchema: z.object({
        name: z.string().min(1).describe('Campaign name'),
        description: z.string().optional().describe('Optional description'),
        color: z.string().optional().describe('Optional color (hex)'),
        startDate: z
          .string()
          .datetime()
          .optional()
          .describe('Optional start date (ISO 8601)'),
        endDate: z
          .string()
          .datetime()
          .optional()
          .describe('Optional end date (ISO 8601)'),
        utmEnabled: z
          .boolean()
          .optional()
          .describe('Auto-append UTM params to links in campaign posts'),
        brandId: z.string().optional().describe('Optional Brand Kit id'),
        client: z.string().optional().describe('Optional client name'),
        project: z.string().optional().describe('Optional project name'),
        tags: z.array(z.string()).optional().describe('Optional tags'),
        goals: z
          .array(z.object({ metric: z.enum(CAMPAIGN_GOAL_METRICS), target: z.number() }))
          .optional()
          .describe('Optional goals as metric/target pairs'),
      }),
      outputSchema: z.object({
        id: z.string(),
        name: z.string(),
      }),
      mcp: {
        annotations: {
          title: 'Create Campaign',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const ctx = context as any;
        requireToolPermission(ctx, 'campaignCreate', inputData);
        const org = parseOrg(ctx);
        const user = parseUser(ctx);

        const result = await this._campaignsService.create({
          organizationId: org.id,
          createdById: user.id,
          name: inputData.name,
          description: inputData.description,
          color: inputData.color,
          startDate: inputData.startDate
            ? new Date(inputData.startDate)
            : undefined,
          endDate: inputData.endDate ? new Date(inputData.endDate) : undefined,
          utmEnabled: inputData.utmEnabled,
          brandId: inputData.brandId,
          client: inputData.client,
          project: inputData.project,
          tags: inputData.tags,
          goals: inputData.goals,
        });

        return { id: result.id, name: result.name };
      },
    });
  }
}
