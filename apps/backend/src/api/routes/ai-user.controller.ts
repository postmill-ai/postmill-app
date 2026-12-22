import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Put,
  Query,
  UseFilters,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  Min,
  MaxLength,
} from 'class-validator';
import { Organization, User } from '@prisma/client';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { rethrowAiRouteError } from '@postmill-ai/nestjs-libraries/ai/governance/rethrow-ai-route-error';
import { CapabilityNotAvailable } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import { RagService } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { GuardrailService } from '@postmill-ai/nestjs-libraries/ai/governance/guardrail.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import {
  AiDefaultsService,
  DefaultNotConfiguredError,
} from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { MediaCapabilityFilter } from '@postmill-ai/backend/api/routes/media-capability.filter';
import { PROMPT_CONSTANTS } from '@postmill-ai/nestjs-libraries/ai/prompt-constants.const';
import { BrandMemorySearchDto } from '@postmill-ai/backend/dtos/ai/brand-memory-search.dto';
import type { BrandLogoFileEntry, BrandPaletteEntry } from '@postmill-ai/nestjs-libraries/brands/brand-kit';
import { IsBrandLogoFileIds, IsBrandPalette } from './brand-profile-validators';
import dayjs from 'dayjs';

/**
 * Below this there is nothing to continue. Keep in step with MIN_PREFIX_CHARS in
 * `composer/ghost-completion/should-suggest.ts` — if this is the higher of the
 * two, the composer fires requests that always come back empty.
 */
const AI_SUGGEST_MIN_PREFIX = 10;
/** Only the tail of the draft is sent — cheaper, and a better cache key. */
const AI_SUGGEST_CONTEXT_CHARS = 800;
/** Hard ceiling on what goes back over the wire. */
const AI_SUGGEST_MAX_CHARS = 200;

class SuggestCompletionDto {
  /** The draft so far, up to the caret. */
  @IsString()
  @MaxLength(4000)
  prefix!: string;

  /** Channel identifier, so the brand's per-platform override applies. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  platform?: string;

  /** The brand selected in the composer; falls back to the org default. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  brandId?: string;
}

export class UpsertBrandProfileDto {
  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  platformInstructions?: Record<string, string>;

  @IsOptional()
  languageProfiles?: Record<string, { instructions?: string; overrides?: Record<string, string> }>;

  @IsOptional()
  @IsArray()
  @IsBrandLogoFileIds()
  logoFileIds?: Array<string | BrandLogoFileEntry>;

  @IsOptional()
  @IsArray()
  @IsBrandPalette()
  palette?: Array<string | BrandPaletteEntry>;

  @IsOptional()
  fontFamilies?: Array<{ name?: string; fallback?: string } | string>;

  @IsOptional()
  preferredFormats?: string[];

  @IsOptional()
  customFonts?: Array<{ fileId: string; family?: string }>;

  @IsOptional()
  enforcement?: Record<string, unknown>;

  @IsOptional()
  assets?: Array<{ fileId: string; url?: string; caption?: string; kind?: 'sticker' }>;
}

class ComplianceCheckDto {
  @IsString()
  content!: string;

  @IsOptional()
  @IsString()
  platform?: string;
}

class UpsertPromptTemplateDto {
  @IsString()
  key!: string;

  @IsString()
  content!: string;
}

class CreatePromptLibraryItemDto {
  @IsString()
  title!: string;

  @IsString()
  content!: string;
}

class MediaJobDto {
  @IsString()
  operation!: string;

  @IsOptional()
  @IsString()
  prompt?: string;

  @IsOptional()
  @IsString()
  size?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsString()
  maskUrl?: string;

  @IsOptional()
  @IsString()
  text?: string;

  @IsOptional()
  @IsString()
  voice?: string;

  // base64-encoded audio payload (for speech-to-text)
  @IsOptional()
  @IsString()
  audio?: string;
}

class SearchQueryDto {
  @IsString()
  query!: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  limit?: number;
}

class HashtagsDto {
  @IsString()
  content!: string;

  @IsString()
  platform!: string;
}

class CommentActionDto {
  @IsString()
  commentId!: string;

  @IsString()
  postContent!: string;

  @IsOptional()
  @IsString()
  commentContent?: string;

  @IsOptional()
  @IsString()
  action?: 'reply' | 'sentiment' | 'summary';

  // The inbox comment's brand, so the draft uses that brand voice.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  brandId?: string;
}

class CommentReplyDto {
  @IsString()
  commentId!: string;

  @IsString()
  postContent!: string;
}

class RepurposeDto {
  @IsString()
  content!: string;

  @IsString({ each: true })
  platforms!: string[];
}

class TranslateDto {
  @IsString()
  content!: string;

  @IsString({ each: true })
  locales!: string[];
}

class VariantsDto {
  @IsString()
  content!: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  count?: number;
}

@ApiTags('AI User')
@Controller('/ai')
export class AiUserController {
  private readonly _logger = new Logger(AiUserController.name);

  constructor(
    private _aiSettingsService: AiSettingsService,
    private _aiSettingsManager: AiSettingsManager,
    private _aiMediaService: AiMediaService,
    private _ragService: RagService,
    private _aiModelProvider: AIModelProvider,
    private _guardrails: GuardrailService,
    private _budget: BudgetService,
    private _analyticsService: AnalyticsService,
    private _aiDefaults: AiDefaultsService,
    private _permissionsService: PermissionsService,
    private _rolesService: RolesService,
  ) {}

  private async _mediaArtifactStorageOptions(
    org: Organization,
    user: User
  ): Promise<{ storeArtifact: boolean; persistJobArtifact: boolean }> {
    try {
      const effective = user.isSuperAdmin
        ? null
        : await this._rolesService.getEffectivePermissions(org.id, user.id);
      const permissions = effective?.permissions ?? [];
      if (
        !user.isSuperAdmin &&
        !permissions.includes('media:create') &&
        !permissions.includes('media:manage')
      ) {
        return { storeArtifact: false, persistJobArtifact: false };
      }
      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        'USER',
        [[AuthorizationActions.Create, Sections.STORAGE]]
      );
      const persistJobArtifact = ability.can(AuthorizationActions.Create, Sections.STORAGE);
      return {
        persistJobArtifact,
        storeArtifact: persistJobArtifact &&
          await this._aiMediaService.hasHostedStorageHeadroom(org.id),
      };
    } catch {
      return { storeArtifact: false, persistJobArtifact: false };
    }
  }

  @Get('/usage')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getUsage(@GetOrgFromRequest() org: Organization) {
    return this._aiSettingsService.getUsageSummary(org.id);
  }

  @Get('/media-providers')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getMediaProviders(@GetOrgFromRequest() org: Organization) {
    return this._aiMediaService.getMediaProviderSummary(org.id);
  }

  @Put('/brand-profile')
  @RequirePermission('brands', 'update')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async upsertBrandProfile(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpsertBrandProfileDto,
  ) {
    return this._aiSettingsService.upsertBrandProfile(org.id, body);
  }

  @Get('/brand-profile')
  @RequirePermission('brands', 'read')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getBrandProfile(@GetOrgFromRequest() org: Organization, @Query('brandId') brandId?: string) {
    const profile = await this._aiSettingsService.getBrandProfile(org.id, brandId);
    return profile || {};
  }

  @Get('/prompt-templates')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getPromptTemplates(@GetOrgFromRequest() org: Organization) {
    return this._aiSettingsService.getPromptTemplates(org.id);
  }

  @Put('/prompt-templates')
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async upsertPromptTemplate(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpsertPromptTemplateDto,
  ) {
    return this._aiSettingsService.upsertPromptTemplate(
      org.id,
      body.key,
      body.content,
    );
  }

  @Delete('/prompt-templates/:key')
  @RequirePermission('ai-config', 'delete')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async deletePromptTemplate(
    @GetOrgFromRequest() org: Organization,
    @Param('key') key: string,
  ) {
    await this._aiSettingsService.deletePromptTemplate(org.id, key);
    return { success: true };
  }

  @Get('/prompt-library')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getPromptLibrary(@GetOrgFromRequest() org: Organization) {
    return this._aiSettingsService.getPromptLibraryItems(org.id);
  }

  @Post('/prompt-library')
  @RequirePermission('ai-config', 'create')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async createPromptLibraryItem(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreatePromptLibraryItemDto,
  ) {
    return this._aiSettingsService.createPromptLibraryItem({
      organizationId: org.id,
      title: body.title,
      content: body.content,
    });
  }

  @Delete('/prompt-library/:id')
  @RequirePermission('ai-config', 'delete')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async deletePromptLibraryItem(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    await this._aiSettingsService.deletePromptLibraryItem(id, org.id);
    return { success: true };
  }

  @Post('/media')
  // Same answer as the classic /media tool routes: an org that has not configured the
  // capability gets a deliberate 409 with the configuration message, not a 5xx/Sentry report.
  @UseFilters(MediaCapabilityFilter)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async createMediaJob(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: MediaJobDto,
  ) {
    const orgId = org.id;
    const userId = user?.id;

    try {
      switch (body.operation) {
        case 'image': {
          const storageOptions = await this._mediaArtifactStorageOptions(org, user);
          const generated = await this._aiMediaService.generateImageResult(
            body.prompt || '',
            { size: body.size, orgId, userId, ...storageOptions },
          );
          return {
            url: generated.image || '',
            ...(generated.storedFile ? { fileId: generated.storedFile.id } : {}),
          };
        }
        case 'video': {
          // Async like audio/avatar: generateVideo returns a job id, not a URL —
          // return it under `jobId` so callers don't treat it as a playable artifact.
          const jobId = await this._aiMediaService.generateVideo(
            body.prompt || '',
            { orgId, userId },
          );
          return { jobId };
        }
        case 'audio': {
          const jobId = await this._aiMediaService.generateAudio(
            body.prompt || body.text || '',
            { orgId, userId, voice: body.voice },
          );
          return { jobId };
        }
        case 'avatar': {
          const jobId = await this._aiMediaService.generateAvatar(
            body.prompt || '',
            { orgId, userId, sourceUrl: body.imageUrl },
          );
          return { jobId };
        }
        case 'upscale': {
          const storageOptions = await this._mediaArtifactStorageOptions(org, user);
          const { url, storedFile } = await this._aiMediaService.upscaleImageResult(
            body.imageUrl || '',
            { orgId, userId, ...storageOptions },
          );
          return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
        }
        case 'bg-remove': {
          const storageOptions = await this._mediaArtifactStorageOptions(org, user);
          const { url, storedFile } = await this._aiMediaService.removeBackgroundResult(
            body.imageUrl || '',
            { orgId, userId, ...storageOptions },
          );
          return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
        }
        case 'inpaint': {
          const storageOptions = await this._mediaArtifactStorageOptions(org, user);
          const { url, storedFile } = await this._aiMediaService.inpaintImageResult(
            body.imageUrl || '',
            body.maskUrl || '',
            body.prompt || '',
            { orgId, userId, ...storageOptions },
          );
          return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
        }
        case 'tts': {
          const buffer = await this._aiMediaService.textToSpeech(
            body.text || '',
            { voice: body.voice, orgId, userId },
          );
          return { audio: buffer.toString('base64') };
        }
        case 'stt': {
          const text = await this._aiMediaService.speechToText(
            Buffer.from(body.audio || '', 'base64'),
            // Explicit transcription keeps the §11.1 transcript document, and store
            // emits a persistent notice so leaving before the response is harmless.
            { orgId, userId, persistTranscript: true },
          );
          return { text };
        }
        case 'alt-text': {
          const { altText } = await this._aiDefaults.altText(
            orgId,
            body.imageUrl || '',
          );
          return { altText };
        }
        default:
          throw new HttpException(
            `Unknown media operation: ${body.operation}`,
            HttpStatus.BAD_REQUEST,
          );
      }
    } catch (err) {
      // Deliberate org-configuration refusals are not Postmill failures. Let them
      // reach MediaCapabilityFilter (409), exactly like the classic media routes —
      // wrapping them in a 5xx made them read as app errors and spammed Sentry.
      if (
        err instanceof CapabilityNotAvailable ||
        err instanceof DefaultNotConfiguredError
      ) {
        throw err;
      }
      rethrowAiRouteError(err, 'Media operation failed');
    }
  }

  @Get('/search')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async search(
    @GetOrgFromRequest() org: Organization,
    @Query() query: SearchQueryDto,
  ) {
    try {
      return await this._ragService.search({
        organizationId: org.id,
        query: query.query,
        limit: query.limit || 10,
      });
    } catch (err) {
      rethrowAiRouteError(err, 'Semantic search is not available');
    }
  }

  @Post('/hashtags')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async generateHashtags(
    @GetOrgFromRequest() org: Organization,
    @Body() body: HashtagsDto,
  ) {
    try {
      const hashtagsSchema = z.object({
        hashtags: z.array(z.string()).describe('Generated hashtags for the post'),
      });

      const platformNames: Record<string, string> = {
        x: 'X',
        twitter: 'X',
        linkedin: 'LinkedIn',
        instagram: 'Instagram',
        facebook: 'Facebook',
        threads: 'Threads',
        tiktok: 'TikTok',
        youtube: 'YouTube',
        pinterest: 'Pinterest',
      };

      const platformName = platformNames[body.platform.toLowerCase()] || body.platform;
      const prompt = `Generate 15-20 relevant hashtags for this ${platformName} post.

Post content:
"${body.content}"

Include a mix of popular and niche hashtags. Return only the hashtags array.`;

      const result = await this._aiModelProvider.generateObject<
        z.infer<typeof hashtagsSchema>
      >('utility', prompt, hashtagsSchema, {
        system: `You are a social media hashtag expert. Generate platform-optimized hashtags for ${platformName}.`,
        orgId: org.id,
      });

      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Hashtag generation is temporarily unavailable');
    }
  }

  @Post('/comment-reply')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async draftCommentReply(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CommentActionDto,
  ) {
    const action = body.action || 'reply';

    if (action === 'sentiment') {
      try {
        const sentimentSchema = z.object({
          comments: z.array(z.object({
            content: z.string(),
            sentiment: z.enum(['positive', 'negative', 'neutral']),
            confidence: z.number().min(0).max(1),
          })).describe('Per-comment sentiment analysis'),
          overallSentiment: z.enum(['positive', 'negative', 'neutral', 'mixed']),
        });

        const prompt = `Analyze the sentiment of each comment in this thread and provide an overall sentiment assessment.

Post content:
"${body.postContent}"

For each comment, determine if the sentiment is positive, negative, or neutral, with a confidence score (0-1).`;

        const result = await this._aiModelProvider.generateObject<
          z.infer<typeof sentimentSchema>
        >('agent', prompt, sentimentSchema, {
          system: 'You are a social media sentiment analysis expert. Analyze comments for positive, negative, or neutral sentiment.',
          orgId: org.id,
        });

        return result;
      } catch (err) {
        rethrowAiRouteError(err, 'Sentiment analysis is temporarily unavailable');
      }
    }

    if (action === 'summary') {
      try {
        const summarySchema = z.object({
          summary: z.string().describe('Concise summary of the comment thread discussion'),
          keyPoints: z.array(z.string()).describe('Key points raised in the discussion'),
          actionItems: z.array(z.string()).describe('Suggested action items from the discussion'),
        });

        const prompt = `Summarize the discussion in this comment thread for a social media post.

Post content:
"${body.postContent}"

Provide a concise summary, key points raised, and suggested action items.`;

        const result = await this._aiModelProvider.generateObject<
          z.infer<typeof summarySchema>
        >('agent', prompt, summarySchema, {
          system: 'You are a social media community manager. Summarize comment discussions and extract actionable insights.',
          orgId: org.id,
        });

        return result;
      } catch (err) {
        rethrowAiRouteError(err, 'Comment summary is temporarily unavailable');
      }
    }

    const prompt = `Original post content:
"${body.postContent}"

${body.commentContent ? `Comment to reply to:\n"${body.commentContent}"\n\n` : ''}Draft a friendly, professional reply from the social media manager's perspective. Keep the reply concise, engaging, and on-brand.`;

    try {
      const reply = await this._aiModelProvider.generateText(
        'agent',
        prompt,
        {
          system:
            'You are a helpful social media assistant. Draft a reply to a comment on a social media post. Return only the reply text — no preamble, quotes, or explanation.',
          orgId: org.id,
          brandId: body.brandId,
        },
      );

      return { suggestion: reply };
    } catch (err) {
      rethrowAiRouteError(err, 'Comment reply is temporarily unavailable');
    }
  }

  @Post('/best-time')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async bestTimeToPost(@GetOrgFromRequest() org: Organization) {
    try {
      const context = await this._analyticsService.getBestTimeAnalyticsContext(
        org.id,
      );

      const { integrations, posts, snapshots } = context;
      const hasData = posts.length > 0 || snapshots.length > 0;

      const channelEngagement: Record<string, { name: string; totalEngagement: number }> = {};
      for (const snap of snapshots) {
        if (!channelEngagement[snap.integrationId]) {
          const int = integrations.find((i) => i.id === snap.integrationId);
          channelEngagement[snap.integrationId] = {
            name: int?.name || snap.integrationId,
            totalEngagement: 0,
          };
        }
        channelEngagement[snap.integrationId].totalEngagement += snap.value;
      }

      const postHours = posts.map((p) => ({
        hour: dayjs(p.publishDate).hour(),
        integrationId: p.integrationId,
        views: p.lastViews || 0,
        likes: p.lastLikes || 0,
        comments: p.lastComments || 0,
      }));

      const analyticsContext = hasData
        ? JSON.stringify({
            channels: integrations.map((i) => ({
              id: i.id,
              name: i.name,
              platform: i.providerIdentifier,
            })),
            channelEngagement: Object.entries(channelEngagement).map(
              ([id, data]) => ({
                channelId: id,
                name: data.name,
                totalEngagement: data.totalEngagement,
              }),
            ),
            postTiming: postHours.slice(0, 100),
            totalPosts: posts.length,
          })
        : 'No analytics data available for this organization yet.';

      const system =
        'You are a social media scheduling expert. Analyze the provided analytics data (post timing patterns and channel engagement metrics) and suggest optimal posting time slots for each channel. If data is sparse, provide evidence-based general best practices.';

      const suggestion = await this._aiModelProvider.generateText(
        'utility',
        analyticsContext,
        {
          system,
          orgId: org.id,
        },
      );

      return { suggestion, hasAnalyticsData: hasData };
    } catch (err) {
      rethrowAiRouteError(err, 'Best time analysis is temporarily unavailable');
    }
  }

  @Post('/repurpose')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async repurposeContent(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RepurposeDto,
  ) {
    try {
      const repurposeSchema = z.object({
        platforms: z
          .array(
            z.object({
              platform: z.string(),
              content: z.string(),
              note: z.string().optional(),
            }),
          )
          .describe('Repurposed content for each requested platform'),
      });

      const platformDescriptions: Record<string, string> = {
        twitter: 'short, punchy, under 280 characters, use hashtags wisely',
        x: 'short, punchy, under 280 characters, use hashtags wisely',
        linkedin:
          'professional tone, 1-3 paragraphs, industry insights, thought leadership',
        blog: 'long-form, detailed, SEO-friendly, structured with headings',
        instagram:
          'visual description first, engaging caption with emojis, hashtag block at the end',
        facebook:
          'conversational, friendly, may include questions to drive engagement',
        threads: 'casual, conversational, text-first, under 500 characters',
        mastodon:
          'conversational, content-warning aware, descriptive alt-text mindset',
      };

      const platformList = body.platforms
        .map(
          (p) =>
            `- ${p}: ${platformDescriptions[p.toLowerCase()] || 'adapt naturally to this platform\'s style'}`,
        )
        .join('\n');

      const prompt = `Rewrite the following content for each of these platforms. Match each platform's native tone and format conventions.

Original content:
"${body.content}"

Platform requirements:
${platformList}

Return exactly ${body.platforms.length} results, one per requested platform.`;

      const result = await this._aiModelProvider.generateObject<
        z.infer<typeof repurposeSchema>
      >('utility', prompt, repurposeSchema, {
        system:
          'You are an expert social media content strategist. Adapt content for different platforms while preserving the core message.',
        orgId: org.id,
      });

      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Content repurposing is temporarily unavailable');
    }
  }

  @Post('/compliance')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async checkCompliance(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ComplianceCheckDto,
  ) {
    try {
      const schema = z.object({
        passed: z.boolean(),
        violations: z.array(
          z.object({
            type: z.string(),
            severity: z.enum(['high', 'medium', 'low']),
            description: z.string(),
          }),
        ),
        suggestions: z.array(z.string()),
      });

      const prompt = PROMPT_CONSTANTS.checkCompliance(body.content, body.platform);

      const result = await this._aiModelProvider.generateObject<
        z.infer<typeof schema>
      >('utility', prompt, schema, {
        system:
          'You are a content compliance checker. Analyze social media content for policy violations, brand safety concerns, and regulatory issues.',
        orgId: org.id,
      });

      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Compliance check is temporarily unavailable');
    }
  }

  @Post('/translate')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async translateContent(
    @GetOrgFromRequest() org: Organization,
    @Body() body: TranslateDto,
  ) {
    try {
      const translateSchema = z.object({
        translations: z
          .array(
            z.object({
              locale: z.string(),
              text: z.string(),
            }),
          )
          .describe('Translated content for each requested locale'),
      });

      const localeList = body.locales.join(', ');

      const prompt = `Translate the following content into these locales: ${localeList}.

Original content:
"${body.content}"

For each locale, provide an accurate translation that preserves the meaning, tone, and style of the original. Adapt idioms and cultural references as needed.`;

      const result = await this._aiModelProvider.generateObject<
        z.infer<typeof translateSchema>
      >('utility', prompt, translateSchema, {
        system:
          'You are an expert multilingual translator. Provide accurate, natural-sounding translations that preserve the original meaning and tone.',
        orgId: org.id,
      });

      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Translation is temporarily unavailable');
    }
  }

  @Post('/brand-memory/index')
  @RequirePermission('ai-config', 'update')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async indexBrandMemory(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    try {
      const result = await this._ragService.indexTopPerformingPosts(
        org.id,
        10,
        user?.id,
      );
      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Brand memory indexing is temporarily unavailable');
    }
  }

  @Post('/brand-memory/search')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async searchBrandMemory(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BrandMemorySearchDto,
  ) {
    try {
      const hits = await this._ragService.searchBrandMemory(
        org.id,
        body.prompt,
      );
      return { hits };
    } catch (err) {
      rethrowAiRouteError(err, 'Brand memory search is temporarily unavailable');
    }
  }

  @Post('/variants')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async generateVariants(
    @GetOrgFromRequest() org: Organization,
    @Body() body: VariantsDto,
  ) {
    try {
      const count = body.count || 3;

      const variantsSchema = z.object({
        variants: z
          .array(
            z.object({
              tone: z.string().describe('The tone or angle of this variant'),
              content: z
                .string()
                .describe('The rewritten content for this variant'),
            }),
          )
          .describe(`${count} content variants with different tones/styles`),
      });

      const prompt = `Generate ${count} different variants of the following content. Each variant should use a different tone, angle, or approach to test what resonates best with the audience.

Original content:
"${body.content}"

Choose ${count} distinct tones from options like: professional, casual, humorous, urgent, emotional, authoritative, friendly, provocative, educational, inspirational.`;

      const result = await this._aiModelProvider.generateObject<
        z.infer<typeof variantsSchema>
      >('utility', prompt, variantsSchema, {
        system:
          'You are a creative copywriter specialized in A/B testing content. Generate distinct, quality variants that each take a different approach to the same message.',
        orgId: org.id,
      });

      return result;
    } catch (err) {
      rethrowAiRouteError(err, 'Variant generation is temporarily unavailable');
    }
  }

  /**
   * Inline ghost-text completion for the composer.
   *
   * Two things make this route different from every other one in this file:
   *
   * It is on by default in the composer, so the spend controls matter: the
   * minimum prefix below, the client's 1.2s debounce and prefix cache, and
   * `generateText`'s semantic cache. Budget enforcement is `checkBudget` inside
   * `generateText`, whose throw the catch below turns into an empty suggestion.
   *
   * 1. It is fired by *typing*, not by a click, so it must NEVER surface an
   *    error. The frontend's `afterRequest` turns a 429 into a toast, a 402/406
   *    into a modal dialog and a 401 into a logout redirect — any of which,
   *    triggered mid-sentence, would be worse than no suggestion. Every failure
   *    path therefore returns 200 with an empty suggestion.
   * 2. It passes `platform` and `brandId` through to the model provider, so the
   *    completion is written in the voice of the brand selected in the composer
   *    rather than the org default.
   */
  @Post('/suggest')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async suggestCompletion(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: SuggestCompletionDto,
  ): Promise<{ suggestion: string }> {
    const prefix = (body.prefix || '').trim();
    if (prefix.length < AI_SUGGEST_MIN_PREFIX) {
      return { suggestion: '' };
    }

    try {
      // Only the tail matters for continuing a sentence, and a shorter prompt
      // is both cheaper and a better semantic-cache key.
      const context = prefix.slice(-AI_SUGGEST_CONTEXT_CHARS);

      const suggestion = await this._aiModelProvider.generateText(
        'utility',
        `Continue this social media post from exactly where it stops.

Post so far:
"""
${context}
"""

Rules:
- Output ONLY the continuation, nothing else.
- Do not repeat any of the text above.
- No preamble, no quotes, no explanation.
- At most 12 words, and stay on the same thought.
- Do not add hashtags, emoji or a call to action unless the post already uses them.`,
        {
          system:
            'You are an inline writing assistant. You complete a sentence the user is in the middle of typing, matching their voice, register and language exactly.',
          orgId: org.id,
          userId: user.id,
          platform: body.platform,
          brandId: body.brandId,
        },
      );

      return {
        suggestion: (suggestion || '')
          .trim()
          .slice(0, AI_SUGGEST_MAX_CHARS),
      };
    } catch (err) {
      // Includes guardrail rejections and BudgetExceeded — all of which mean
      // "no suggestion", never "interrupt the writer".
      this._logger.warn(
        `suggest failed for org ${org.id}: ${(err as Error).message}`,
      );
      return { suggestion: '' };
    }
  }
}
