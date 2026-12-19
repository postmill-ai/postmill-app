import { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { AllProvidersSettings } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import { Integration } from '@prisma/client';
import { checkAuth } from '@postmill-ai/nestjs-libraries/chat/auth.context';
import {
  guardOutbound,
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';
import { GuardrailService } from '@postmill-ai/nestjs-libraries/ai/governance/guardrail.service';
import {
  ValidUrlExtension,
  ValidUrlPath,
} from '@postmill-ai/helpers/utils/valid.url.path';

const validUrlExtension = new ValidUrlExtension();
const validUrlPath = new ValidUrlPath();

// Same URL validation as MediaDto (valid.url.path) - each attachment must
// point to an allowed upload domain and a supported file extension.
const attachmentUrl = z
  .string()
  .refine((url) => validUrlPath.validate(url, {} as any), {
    message: validUrlPath.defaultMessage({} as any),
  })
  .refine((url) => validUrlExtension.validate(url, {} as any), {
    message: validUrlExtension.defaultMessage({} as any),
  });

@Injectable()
export class IntegrationSchedulePostTool implements AgentToolInterface {
  constructor(
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _guardrailService: GuardrailService
  ) {}
  name = 'integrationSchedulePostTool';

  /**
   * Apply output guardrails without executing the tool. `CommsConfirmationGate`
   * calls this before it summarizes and parks a scheduled post so the human
   * approves the exact text that will be published, not the model's raw args.
   * `execute` skips this pass when the parked action is already prepared.
   */
  private async _applyOutputGuardrails(
    inputData: any,
    userId: string,
    organizationId: string
  ): Promise<{ args: any; guarded: boolean }> {
    if (!Array.isArray(inputData?.socialPost)) {
      return { args: inputData, guarded: false };
    }
    let guarded = false;
    const socialPost = [];
    for (const post of inputData.socialPost) {
      if (!post || !Array.isArray(post.postsAndComments)) {
        socialPost.push(post);
        continue;
      }
      const postsAndComments = [];
      for (const item of post.postsAndComments) {
        if (!item || typeof item.content !== 'string') {
          postsAndComments.push(item);
          continue;
        }
        guarded = true;
        postsAndComments.push({
          ...item,
          content: await guardOutbound(
            this._guardrailService,
            item.content,
            { userId, orgId: organizationId }
          ),
        });
      }
      socialPost.push({ ...post, postsAndComments });
    }
    return { args: { ...inputData, socialPost }, guarded };
  }

  run() {
    const tool = createTool({
      id: 'schedulePostTool',
      mcp: {
        annotations: {
          title: 'Schedule Social Media Post',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      description: `
Schedule (or publish now / save as draft) a post to one or more connected channels, based on the integrationSchema tool.
So for example:

If the user want to post a post to LinkedIn with one comment
- socialPost array length will be one
- postsAndComments array length will be two (one for the post, one for the comment)

If the user want to post 20 posts for facebook each in individual days without comments
- socialPost array length will be 20
- postsAndComments array length will be one

If the tools return errors, you would need to rerun it with the right parameters, don't ask again, just run it
`,
      inputSchema: z.object({
        socialPost: z
          .array(
            z.object({
              integrationId: z
                .string()
                .describe('The id of the integration (not internal id)'),
              isPremium: z
                .boolean()
                .describe(
                  "If the integration is X, return if it's premium or not"
                ),
              date: z.string().describe('The date of the post in UTC time'),
              shortLink: z
                .boolean()
                .describe(
                  'If the post has a link inside, we can ask the user if they want to add a short link'
                ),
              type: z
                .enum(['draft', 'schedule', 'now'])
                .describe(
                  'The type of the post, if we pass now, we should pass the current date also'
                ),
              postsAndComments: z
                .array(
                  z.object({
                    content: z
                      .string()
                      .describe(
                        "The content of the post, HTML, Each line must be wrapped in <p> here is the possible tags: h1, h2, h3, u, strong, li, ul, p (you can't have u and strong together)"
                      ),
                    attachments: z
                      .array(attachmentUrl)
                      .describe('The image of the post (URLS)'),
                  })
                )
                .describe(
                  'first item is the post, every other item is the comments'
                ),
              settings: z
                .array(
                  z.object({
                    key: z
                      .string()
                      .describe('Name of the settings key to pass'),
                    value: z
                      .any()
                      .describe(
                        'Value of the key, always prefer the id then label if possible'
                      ),
                  })
                )
                .describe(
                  'This relies on the integrationSchema tool to get the settings [input:settings]'
                ),
            })
          )
          .describe('Individual post'),
      }),
      outputSchema: z.object({
        output: z
          .array(
            z.object({
              postId: z.string(),
              integration: z.string(),
            })
          )
          .or(z.object({ errors: z.string() })),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const toolContext = context as any;
        requireToolPermission(toolContext, 'integrationSchedulePostTool', inputData);
        const org = parseOrg(toolContext);
        const organizationId = org.id;
        const userId = parseUser(toolContext).id;
        const finalOutput = [];

        // Apply configured output guardrails to all outbound post/comment
        // content. A parked action was already guarded before the approval
        // summary was shown; do not transform that approved text a second time.
        const guardedInput =
          (context as any)?.confirmedAction?.approvalPrepared === true
            ? inputData
            : (
                await this._applyOutputGuardrails(
                  inputData,
                  userId,
                  organizationId
                )
              ).args;

        const integrations = {} as Record<string, Integration>;
        for (const platform of guardedInput.socialPost) {
          const resolved = await this._integrationService.getIntegrationById(
            organizationId,
            platform.integrationId
          );
          integrations[platform.integrationId] = resolved;

          // 4.2d — refuse to schedule/publish onto a channel that is disabled or
          // needs reauthentication; the publish would fail. Drafts are allowed
          // (the user may reconnect before promoting).
          if (
            resolved &&
            platform.type !== 'draft' &&
            (resolved.disabled || resolved.refreshNeeded)
          ) {
            return {
              errors: `${resolved.name}: This channel is disconnected or needs reauthentication. Reconnect it before scheduling.`,
            };
          }

          // Same server-side validation as the dashboard / public API
          // (settings DTO + media checkValidity + empty / too-long content).
          // `__type` selects the provider's settings DTO and is known from the
          // resolved channel — never trust the model's copy of it (small models
          // send "post"/"social" and the validation 404s on "Unknown integration").
          const settings = {
            ...platform.settings.reduce(
              (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
                ...acc,
                [s.key]: s.value,
              }),
              {} as AllProvidersSettings
            ),
            ...(resolved?.providerIdentifier ? { __type: resolved.providerIdentifier } : {}),
          } as AllProvidersSettings;

          const [validation] = await this._postsService.validatePosts(
            organizationId,
            [
              {
                integration: { id: platform.integrationId },
                settings,
                value: platform.postsAndComments.map((p: any) => ({
                  content: p.content,
                  image: (p.attachments || []).map((path: string) => ({
                    path,
                  })),
                })),
              },
            ]
          );

          if (validation.emptyContent) {
            return {
              errors: `${validation.name}: Your post should have at least one character or one image.`,
            };
          }

          if (platform.type !== 'draft') {
            if (!validation.valid) {
              return {
                errors: `${validation.name}: ${
                  validation.settingsError || 'Please fix your settings'
                }, please fix it, and try schedulePostTool again.`,
              };
            }

            if (validation.errors !== true) {
              return {
                errors: `${validation.name}: ${validation.errors}, please fix it, and try schedulePostTool again.`,
              };
            }

            if (validation.tooLong) {
              return {
                errors: `${validation.name}: The maximum characters is ${validation.maximumCharacters}, please fix it, and try schedulePostTool again.`,
              };
            }
          }
        }

        // Check the whole non-draft batch against the monthly quota before
        // creating anything — a per-post check would queue some of the posts
        // and then fail, hiding the created ones from the caller.
        await this._postsService.enforcePostsBudget(
          organizationId,
          guardedInput.socialPost.filter((post) => post.type !== 'draft').length
        );

        for (const post of guardedInput.socialPost) {
          const integration = integrations[post.integrationId];

          if (!integration) {
            throw new Error('Integration not found');
          }

          const output = await this._postsService.createPost(organizationId, {
            date: post.date,
            type: post.type as 'draft' | 'schedule' | 'now',
            shortLink: post.shortLink,
            tags: [],
            posts: [
              {
                integration,
                group: makeId(10),
                settings: {
                  ...post.settings.reduce(
                    (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
                      ...acc,
                      [s.key]: s.value,
                    }),
                    {} as AllProvidersSettings
                  ),
                  // Server-known; overrides whatever the model put in settings.
                  __type: integration.providerIdentifier,
                } as AllProvidersSettings,
                value: post.postsAndComments.map((p: any) => ({
                  content: p.content,
                  id: makeId(10),
                  delay: 0,
                  image: p.attachments.map((p: any) => ({
                    id: makeId(10),
                    path: p,
                  })),
                })),
              },
            ],
          }, 'MCP');
          finalOutput.push(...output);
        }

        return {
          output: finalOutput,
        };
      },
    });
    return Object.assign(tool, {
      prepareApprovalArgs: async (inputData: any, context: any) => {
        const org = parseOrg(context);
        const userId = parseUser(context).id;
        const prepared = await this._applyOutputGuardrails(
          inputData,
          userId,
          org.id
        );
        return {
          args: prepared.args,
          approvalPrepared: prepared.guarded,
        };
      },
    });
  }
}
