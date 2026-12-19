import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { Injectable } from '@nestjs/common';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { z } from 'zod';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { parseOrg, requireToolPermission } from './tool.helpers';

const MAX_STOCK_RESULTS = 12;

@Injectable()
export class StockSearchTool implements AgentToolInterface {
  constructor(private _stockMediaService: StockMediaService) {}
  name = 'stockSearch';

  run() {
    return createTool({
      id: 'stockSearch',
      description: `Search free stock media (photos or videos). Returns a capped list of results with preview thumbnail, source, and attribution. To attach a free result, pass its URL to the uploadFromUrlTool. Results marked contentPack are premium previews: never pass their URL anywhere — attach them by calling uploadFromUrlTool with stockId, stockSource and stockType.`,
      inputSchema: z.object({
        query: z.string().describe('Search keywords'),
        kind: z
          .enum(['photos', 'videos'])
          .describe('Whether to search photos or videos'),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Page number'),
      }),
      mcp: {
        annotations: {
          title: 'Search Stock Media',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      outputSchema: z.object({
        output: z.array(
          z.object({
            url: z.string().optional(),
            id: z.string().optional(),
            thumb: z.string(),
            source: z.string(),
            attribution: z.any().optional(),
            contentPack: z.boolean().optional(),
            stockType: z.string().optional(),
          })
        ),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        requireToolPermission(context as any, 'stockSearch', inputData);
        const org = parseOrg(context as any);

        const page = inputData.page ?? 1;

        const response =
          inputData.kind === 'photos'
            ? await this._stockMediaService.searchPhotos(org.id, inputData.query, page)
            : await this._stockMediaService.searchVideos(org.id, inputData.query, page);

        const capped = response.results.slice(0, MAX_STOCK_RESULTS).map((item) => {
          // Content-pack hits are previews/comps. Never hand one back as an
          // attachable URL: the agent must mint the licensed download by id.
          if (this._stockMediaService.isContentPackSource(item.source)) {
            return {
              id: item.id,
              thumb: item.thumbUrl,
              source: item.source,
              attribution: item.attribution,
              contentPack: true,
              stockType: inputData.kind === 'photos' ? 'photo' : 'video',
            };
          }
          return {
            url: item.url,
            thumb: item.thumbUrl,
            source: item.source,
            attribution: item.attribution,
          };
        });

        return {
          output: capped,
        };
      },
    });
  }
}
