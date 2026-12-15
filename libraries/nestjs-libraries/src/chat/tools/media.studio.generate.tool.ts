import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import { createTool } from '@mastra/core/tools';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { MediaStudioService } from '@postmill-ai/nestjs-libraries/media/studio/media-studio.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { z } from 'zod';
import {
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';

@Injectable()
export class MediaStudioGenerateTool implements AgentToolInterface {
  constructor(
    private _mediaStudio: MediaStudioService,
    private _orgMediaProviderSettings: OrgMediaProviderSettingsService,
  ) {}
  name = 'mediaStudioGenerate';

  run() {
    return createTool({
      id: 'mediaStudioGenerate',
      description:
        'Generate media (image, video, or audio) through a specific configured AI media provider/model. Returns a jobId; poll mediaJobStatus until the artifact is ready.',
      inputSchema: z.object({
        provider: z
          .string()
          .describe('The provider identifier, e.g. "runway", "luma", "openai", "elevenlabs", "gateway". Call listMediaProviders first and copy its `identifier` exactly — display names like "Vercel AI" are not identifiers.'),
        operation: z
          .enum(['image', 'video', 'audio'])
          .describe('The media operation to perform'),
        model: z
          .string()
          .optional()
          .describe('Optional model id; provider default is used when omitted'),
        input: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .describe('Provider-native generation parameters (e.g. prompt, resolution, duration)'),
        mediaInputs: z
          .record(z.string(), z.string())
          .optional()
          .describe('Map of provider media-field names to /files fileIds (resolved to public URLs)'),
        folderId: z
          .string()
          .optional()
          .describe('Optional destination folder id in the organization file library'),
      }),
      mcp: {
        annotations: {
          title: 'Generate Media in Studio',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      outputSchema: z.union([
        z.object({
          jobId: z.string(),
          status: z.literal('submitted'),
          note: z.string(),
        }),
        z.object({
          error: z.string(),
        }),
        z.object({
          needsConfirmation: z.literal(true),
          draft: z.object({
            provider: z.string(),
            operation: z.enum(['image', 'video', 'audio']),
            model: z.string().optional(),
            input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
            mediaInputs: z.record(z.string(), z.string()).optional(),
            folderId: z.string().optional(),
          }),
        }),
      ]),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        requireToolPermission(context, 'mediaStudioGenerate', inputData);
        const org = parseOrg(context);
        const user = parseUser(context);

        let provider = inputData.provider;
        let config = await this._orgMediaProviderSettings.getConfigForProvider(
          org.id,
          provider
        );
        if (!config || Object.keys(config.credentials).length === 0) {
          // LLM-supplied provider strings are often display names ("Vercel AI",
          // "vercel_ai_gateway") rather than identifiers ("gateway") — resolve
          // against the org's provider list before giving up.
          const resolved = await this._resolveProviderIdentifier(org.id, provider);
          if (resolved && resolved !== provider) {
            provider = resolved;
            config = await this._orgMediaProviderSettings.getConfigForProvider(
              org.id,
              provider
            );
          }
        }
        if (!config || Object.keys(config.credentials).length === 0) {
          const available = (await this._orgMediaProviderSettings.getProviders(org.id))
            .filter((p) => p.isConfigured)
            .map((p) => `${p.identifier} (${p.name})`);
          return {
            error:
              `${inputData.provider} is not configured. Add credentials in Settings → Media.` +
              (available.length ? ` Configured providers: ${available.join(', ')}.` : ''),
          } as any;
        }

        // Structural, non-forgeable human-in-the-loop gate. In a browser/agent-UI
        // session (`ui === 'true'`) the tool NEVER starts a paid job — it always
        // returns a draft for human approval, which the frontend confirm card
        // dispatches out-of-band via the REST studio-generate route (NOT by
        // re-invoking this tool). There is deliberately no model-settable
        // `confirmed` bypass: the acting LLM (a delegated specialist, or one steered
        // by injected instructions) controls the tool args, so a boolean it can set
        // is not proof of human intent. MCP/A2A/headless (`ui !== 'true'`) execute
        // directly under their granted scopes.
        if ((context as any).requestContext?.get('ui') === 'true') {
          return {
            needsConfirmation: true as const,
            draft: {
              provider,
              operation: inputData.operation,
              model: inputData.model,
              input: inputData.input,
              mediaInputs: inputData.mediaInputs,
              folderId: inputData.folderId,
            },
          } as any;
        }

        let jobId: string;
        try {
          ({ jobId } = await this._mediaStudio.generate(org.id, user.id, provider, {
            operation: inputData.operation,
            model: inputData.model,
            input: inputData.input,
            mediaInputs: inputData.mediaInputs,
            folderId: inputData.folderId,
          }));
        } catch (err) {
          // A hosted org at its storage cap gets the same storage-specific 402
          // the REST route returns; surface it as a model-readable error rather
          // than an opaque tool failure. The studio service refuses before the
          // provider call, so nothing was billed.
          if (
            err instanceof HttpException &&
            err.getStatus() === HttpStatus.PAYMENT_REQUIRED
          ) {
            return { error: err.message } as any;
          }
          throw err;
        }

        return {
          jobId,
          status: 'submitted' as const,
          note: 'poll with mediaJobStatus',
        };
      },
    });
  }

  // Map an LLM-guessed provider string (display name, snake_case variant) to a
  // real identifier from the org's media provider list. Exact normalized match
  // on identifier or name wins; a unique substring match is accepted ("vercel
  // ai gateway" contains "gateway"). Returns undefined when ambiguous/unknown.
  private async _resolveProviderIdentifier(
    orgId: string,
    guess: string,
  ): Promise<string | undefined> {
    const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const g = norm(guess);
    if (!g) return undefined;
    const providers = await this._orgMediaProviderSettings.getProviders(orgId);
    const exact = providers.filter(
      (p) => norm(p.identifier) === g || norm(p.name) === g,
    );
    if (exact.length === 1) return exact[0].identifier;
    const partial = providers.filter(
      (p) =>
        norm(p.identifier).includes(g) ||
        g.includes(norm(p.identifier)) ||
        norm(p.name).includes(g) ||
        g.includes(norm(p.name)),
    );
    if (partial.length === 1) return partial[0].identifier;
    return undefined;
  }
}
