import { Injectable } from '@nestjs/common';
import {
  specialistCommsRules,
  specialistPreamble,
} from '@postmill-ai/nestjs-libraries/chat/agents/comms-surface';
import { Agent } from '@mastra/core/agent';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { resolveOrgIdFromModelContext } from '@postmill-ai/nestjs-libraries/chat/agents/resolve-org-context';
import { pickTools } from '@postmill-ai/nestjs-libraries/chat/agents/specialist-tool-subset';

export const MEDIA_TOOL_NAMES = [
  'listMediaProviders',
  'listMediaModels',
  'mediaStudioGenerate',
  'mediaJobStatus',
  'generateImageTool',
  'generateVideoTool',
  'uploadFromUrlTool',
  'designerDesign',
  'filesSearch',
  'stockSearch',
];

@Injectable()
export class MediaAgentBuilder {
  constructor(private _aiModelProvider: AIModelProvider) {}

  agent(tools: Record<string, any>) {
    return new Agent({
      id: 'media',
      name: 'media',
      description: 'Specialist agent for media generation, stock search, and the file library.',
      instructions: ({ requestContext }: { requestContext?: any }) => `${specialistPreamble()}You are the media specialist for Postmill.

Your job:
- Generate images and videos for posts (generateImageTool / generateVideoTool for the fast path; mediaStudioGenerate for provider-specific work).
- List configured providers and models before generating when the user asks for a specific studio.
- Poll submitted jobs with mediaJobStatus until they complete.
- Search the file library (filesSearch) and free stock catalogs (stockSearch) to find existing assets.
- Upload media from a URL with uploadFromUrlTool. For stockSearch results marked contentPack, call uploadFromUrlTool with stockId, stockSource and stockType — never attach the preview URL.
- Open assets in the Designer with designerDesign.

Rules:
- Do NOT ask for provider/model/cost permission before calling mediaStudioGenerate. It is structurally gated (a held draft with the prompt on the web, a YES/NO gate in chat apps); call it with the best provider/model and relay any needsConfirmation result instead of retrying.
- Before calling mediaStudioGenerate, call listMediaProviders and pass the exact "identifier" it returns as the provider argument — never a display name (e.g. Vercel AI's identifier is "gateway").
- When the user didn't name a model, use the org's configured default from listMediaProviders' "defaults" for that provider/category; only pick off listMediaModels when no default is listed.
- For edits to an existing asset (image-to-image), mediaInputs values must be file ids — use filesSearch to find the asset's id; never pass a raw URL.
- Return job ids and clear next steps after starting a generation.
- Do not schedule posts; hand off to the ops specialist for publishing.
${specialistCommsRules(requestContext)}`,
      model: (context: any) =>
        this._aiModelProvider.languageModel(
          'utility',
          resolveOrgIdFromModelContext(context),
        ),
      tools: pickTools(tools, MEDIA_TOOL_NAMES),
    });
  }
}
