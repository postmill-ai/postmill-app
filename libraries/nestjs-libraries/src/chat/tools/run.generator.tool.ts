import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { GeneratorPictureStorageService } from '@postmill-ai/nestjs-libraries/agent/generator-picture-storage.service';
import { GeneratorDto } from '@postmill-ai/nestjs-libraries/dtos/generator/generator.dto';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { RagService } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import {
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';

@Injectable()
export class RunGeneratorTool implements AgentToolInterface {
  private readonly _logger = new Logger(RunGeneratorTool.name);

  constructor(
    private _agentGraphService: AgentGraphService,
    private _ragService: RagService,
    private _generatorPictureStorage: GeneratorPictureStorageService,
    @Optional() private _notificationService?: NotificationService,
  ) {}
  name = 'runGenerator';

  private _requestingUserId(context: any): string | undefined {
    try {
      return parseUser(context).id;
    } catch {
      // Some callers (e.g. an unauthenticated headless run) have no user.
      return undefined;
    }
  }

  private async _groundResearch(orgId: string, research: string): Promise<string> {
    try {
      const results = await this._ragService.searchBrandMemory(orgId, research, 5);
      if (!results.length) return research;

      const exemplars = results
        .map((r) => `- ${r.text.replace(/\n/g, ' ').trim()}`)
        .join('\n');
      return `Here are some past top-performing posts to echo in style:\n${exemplars}\n\n${research}`;
    } catch {
      // RAG disabled or unavailable — generate with the original research.
      return research;
    }
  }

  run() {
    return createTool({
      id: 'runGenerator',
      description: `Run the research-grounded generator to produce a single post or thread. Uses web search plus category/topic/popular-post context. Set isPicture to true to also generate a picture for each content item.`,
      inputSchema: z.object({
        research: z
          .string()
          .min(10)
          .describe('Research brief or prompt for the generator (min 10 chars)'),
        isPicture: z
          .boolean()
          .optional()
          .describe('Whether to generate a picture for each post item'),
        format: z
          .enum(['one_short', 'one_long', 'thread_short', 'thread_long'])
          .describe('Desired post format'),
        tone: z
          .enum(['personal', 'company'])
          .describe('Tone of voice: personal (1st person) or company (3rd person)'),
      }),
      outputSchema: z.object({
        content: z
          .array(z.string())
          .describe('Generated content items'),
        pictureFileIds: z
          .array(z.string())
          .optional()
          .describe('File ids of generated pictures, when requested'),
        filesUrl: z
          .string()
          .optional()
          .describe(
            'Direct link that opens the saved generated pictures in the Files library'
          ),
      }),
      mcp: {
        annotations: {
          title: 'Run Generator',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        requireToolPermission(context as any, 'runGenerator', inputData);
        const org = parseOrg(context as any);

        const groundedResearch = await this._groundResearch(org.id, inputData.research);

        const body: GeneratorDto = {
          research: groundedResearch,
          isPicture: inputData.isPicture ?? false,
          format: inputData.format,
          tone: inputData.tone,
        };

        const userId = this._requestingUserId(context as any);
        const pictureStorage = body.isPicture
          ? await this._generatorPictureStorage.resolve(org, userId)
          : undefined;

        // start() is async (up-front budget gate) — await the stream handle.
        // Allowed picture runs keep their existing tool-owned saved receipt;
        // denied runs pass the requester so the graph can explain the skip.
        const stream = body.isPicture
          ? await this._agentGraphService.start(
              org.id,
              body,
              pictureStorage?.storeArtifact === false ? userId : undefined,
              pictureStorage
            )
          : await this._agentGraphService.start(org.id, body);

        // `AgentGraphService.start` returns `streamEvents(..., { version: 'v2' })`.
        // LangGraph v2 events nest the graph state under `data.output` (terminal
        // `on_chain_end`) or `data.chunk` (streamed `on_chain_stream` values) — never
        // directly on `data`. Keep the last payload that actually carries a `content`
        // array (the final state). (Reading `event.data.content` yields `[]` every run.)
        let lastState: any;
        for await (const event of stream) {
          const payload =
            event?.data?.output ?? event?.data?.chunk ?? event?.data;
          if (
            payload &&
            typeof payload === 'object' &&
            Array.isArray(payload.content)
          ) {
            lastState = payload;
          }
        }

        const items = lastState?.content ?? [];
        if (!items.length) {
          return { content: [] };
        }

        const savedPictures = items
          .map((item: any) => item?.image)
          .filter(
            (image: any): image is { id: string; name?: string; path?: string } =>
              !!image &&
              typeof image === 'object' &&
              typeof image.id === 'string'
          );
        const pictureFileIds = savedPictures.map((image) => image.id);
        const filesUrl = pictureFileIds.length
          ? `/files?highlight=${encodeURIComponent(pictureFileIds[0])}`
          : undefined;

        // The generator's paid pictures are written to Files; leave the
        // requesting user a persistent in-app notice (and return a direct link
        // in the tool result for MCP/card fallback). Best-effort: a failed
        // notice must never discard the generated content or picture ids.
        if (savedPictures.length && userId) {
          try {
            await this._notificationService?.notifyGeneratedPicturesSaved(
              org.id,
              userId,
              savedPictures
            );
          } catch (err) {
            this._logger.warn(
              `Generated picture notification failed: ${(err as Error)?.message}`
            );
          }
        }

        return {
          content: items.map((item: any) => item.content),
          pictureFileIds,
          ...(filesUrl ? { filesUrl } : {}),
        };
      },
    });
  }
}
