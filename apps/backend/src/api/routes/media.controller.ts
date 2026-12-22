import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ApiCreatedResponse, ApiTags } from '@nestjs/swagger';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { resolveIconifyIcon } from '@postmill-ai/nestjs-libraries/media/designer-doc/icon-resolver';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { RemoveBackgroundDto } from '@postmill-ai/nestjs-libraries/dtos/ai/remove.background.dto';
import { GeneratedImageFileDto } from '@postmill-ai/nestjs-libraries/dtos/ai/generated-image-file.dto';
import { DetectFocalPointDto } from '@postmill-ai/nestjs-libraries/dtos/ai/detect-focal-point.dto';
import { UpscaleImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/upscale.image.dto';
import { InpaintImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/inpaint.image.dto';
import { MagicGrabImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/magic-grab.image.dto';
import { MagicGrabCleanupDto } from '@postmill-ai/nestjs-libraries/dtos/ai/magic-grab-cleanup.dto';
import { OutpaintImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/outpaint.image.dto';
import { OutpaintPageImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/outpaint-page.dto';
import { OutpaintCleanupDto } from '@postmill-ai/nestjs-libraries/dtos/ai/outpaint-cleanup.dto';
import { ImageToImageDto } from '@postmill-ai/nestjs-libraries/dtos/ai/image-to-image.dto';
import { UpscaleVideoDto } from '@postmill-ai/nestjs-libraries/dtos/ai/upscale-video.dto';
import { RemoveVideoBackgroundDto } from '@postmill-ai/nestjs-libraries/dtos/ai/remove-video-background.dto';
import { GenerateMusicDto } from '@postmill-ai/nestjs-libraries/dtos/ai/generate-music.dto';
import { VideoToVideoDto } from '@postmill-ai/nestjs-libraries/dtos/ai/video-to-video.dto';
import { VideoSegmentTransformDto } from '@postmill-ai/nestjs-libraries/dtos/ai/video-segment-transform.dto';
import { VideoSegmentTransformService } from '@postmill-ai/nestjs-libraries/media/segment/video-segment-transform.service';
import { GenerateAvatarDto } from '@postmill-ai/nestjs-libraries/dtos/ai/generate-avatar.dto';
import { GenerateSlideDto } from '@postmill-ai/nestjs-libraries/dtos/ai/generate-slide.dto';
import { GenerateVideoDto } from '@postmill-ai/backend/dtos/media/generate-video.dto';
import { VoiceoverScriptDto } from '@postmill-ai/nestjs-libraries/dtos/ai/voiceover-script.dto';
import { VideoFunctionDto } from '@postmill-ai/nestjs-libraries/dtos/videos/video.function.dto';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { AiDefaultsService, DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { DefaultsResolutionService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service';
import {
  AiMediaService,
  type ImageGenerationResult,
} from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import {
  GENERATION_OPERATIONS,
  GenerationOperation,
} from '@postmill-ai/nestjs-libraries/ai/governance/media-operation.types';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { UseFilters } from '@nestjs/common';
import { MediaCapabilityFilter } from '@postmill-ai/backend/api/routes/media-capability.filter';
import { MediaBudgetFilter } from '@postmill-ai/backend/api/routes/media-budget.filter';
import { presentMediaMetadata } from '@postmill-ai/nestjs-libraries/media/video-artifact';
import { DesignerAssistantService } from '@postmill-ai/nestjs-libraries/media/designer-assistant/designer-assistant.service';
import { DesignerSuggestionsDto, GenerateDesignerCopyDto } from '@postmill-ai/nestjs-libraries/dtos/design/designer-assistant.dto';
import type { TimelineMediaContextDto } from '@postmill-ai/nestjs-libraries/dtos/ai/timeline-media-context.dto';

/**
 * Only forward timeline ownership when the request actually supplied it, so
 * dashboard/API/legacy calls keep their original service signatures.
 */
function timelineContext(
  body: TimelineMediaContextDto,
): Pick<TimelineMediaContextDto, 'designId' | 'designTarget'> | undefined {
  if (!body.designId && !body.designTarget) return undefined;
  return {
    ...(body.designId ? { designId: body.designId } : {}),
    ...(body.designTarget ? { designTarget: body.designTarget } : {}),
  };
}

// Designer auto-captions send each clip's full source — video included — to
// speech-to-text-words, so the bound matches the 250 MB transcription source
// limit in DeepgramService rather than the providers' usual ~25 MB audio cap.
// Stop reading as soon as the ceiling is crossed, rather than buffering an
// endless chunked body into heap.
export const SPEECH_AUDIO_MAX_BYTES = 250 * 1024 * 1024;
export const SPEECH_AUDIO_TOO_LARGE_MESSAGE = 'Audio file is too large (max 250 MB)';

@ApiTags('Media')
@Controller('/media')
// AiMediaService admits a call through the org/provider budget gate *before* its
// adapter try/catch, so the typed BudgetExceeded escapes the service method.
// Without this filter it reaches the global SentryReportFilter as an unexpected
// error: a 500 plus a Sentry issue. Map it to the standard 429 BudgetExceeded
// envelope the budget-aware AI surfaces use (KAN-1650).
@UseFilters(MediaCapabilityFilter, MediaBudgetFilter)
export class MediaController {
  private readonly _logger = new Logger(MediaController.name);

  constructor(
    private _aiDefaults: AiDefaultsService,
    private _aiMediaService: AiMediaService,
    private _defaultsResolution: DefaultsResolutionService,
    private _fileService: FileService,
    private _storageService: StorageService,
    private _stockMediaService: StockMediaService,
    private _brandsService: BrandsService,
    private _videoSegmentTransform: VideoSegmentTransformService,
    private _designerAssistant: DesignerAssistantService,
    private _notificationService: NotificationService,
    private _permissionsService: PermissionsService
  ) {}

  @Post('/generate-video')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateVideo(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: GenerateVideoDto
  ) {
    try {
      let artifact: string;
      const prompt = body.prompt || '';
      const context = { ...(timelineContext(body) ?? {}), userId: user.id };
      if (body.imageUrl) {
        artifact = await this._aiDefaults.imageToVideo(
          org.id,
          prompt,
          body.imageUrl,
          context,
        );
      } else {
        artifact = await this._aiDefaults.textToVideo(org.id, prompt, context);
      }
      return { id: artifact, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Get('/jobs/:id')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getMediaJob(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    const job = await this._aiMediaService.getJob(id, org.id);
    if (!job || job.organizationId !== org.id) {
      throw new HttpException('Job not found', HttpStatus.NOT_FOUND);
    }
    // Resolve the landed File row so callers (designer timeline) can pin the
    // clip against retention purge. Its content-classified type and canonical
    // playback metadata let the timeline land the artifact without a second probe.
    const completed = job.status === 'completed' && job.artifactUrl;
    const file = completed
      ? await this._fileService.getFileByPath(org.id, job.artifactUrl!).catch(() => null)
      : null;
    return {
      id: job.id,
      status: job.status,
      artifactUrl: job.artifactUrl,
      fileId: file?.id ?? null,
      fileType: file?.type ?? null,
      queueArtifact: !!file?.queueArtifactExpiresAt,
      metadata: presentMediaMetadata(file?.metadata),
      error: job.error,
    };
  }

  @Get('/video-options')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  async getVideoOptions(@GetOrgFromRequest() org: Organization) {
    return this._aiMediaService.getVideoOptions(org.id);
  }

  // Single source of truth for "which media tools can this org actually use". Consumed by
  // Settings (disable), the composer, and the Designer. Guarded with READ/MEDIA only (no
  // @RequirePermission) so it is never stricter than the generate endpoints it gates —
  // Sections.MEDIA is not paywalled, so this won't 402 a user who can otherwise generate.
  @Get('/tools/status')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  async getToolStatus(@GetOrgFromRequest() org: Organization) {
    return this._aiMediaService.getToolStatus(org.id);
  }

  /**
   * Provider/model picker data for the Designer genAI modals: which enabled +
   * credentialed providers may serve a generation type, plus the org's resolved
   * default for it (rendered as `Default (<providerId>/<model>)`). Read-level and
   * reachable by non-admin designers — same guard family as the generate endpoints
   * it feeds, never `media-config:manage`.
   */
  @Get('/generation-providers')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async listGenerationProviders(
    @GetOrgFromRequest() org: Organization,
    @Query('operation') operation?: string,
  ) {
    if (!operation || !(GENERATION_OPERATIONS as readonly string[]).includes(operation)) {
      throw new BadRequestException(
        `operation must be one of: ${GENERATION_OPERATIONS.join(', ')}`
      );
    }
    return this._aiMediaService.listGenerationProviders(
      org.id,
      operation as GenerationOperation
    );
  }

  @Post('/designer-assistant/copy')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateDesignerCopy(
    @GetOrgFromRequest() org: Organization,
    @Body() body: GenerateDesignerCopyDto
  ) {
    return this._designerAssistant.generateCopy(org.id, body);
  }

  @Post('/designer-assistant/suggestions')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async getDesignerSuggestions(
    @GetOrgFromRequest() org: Organization,
    @Body() body: DesignerSuggestionsDto
  ) {
    return this._designerAssistant.getSuggestions(org.id, body);
  }

  /**
   * `mdi:rocket` -> the icon's raw SVG body.
   *
   * Insert > Stock Icon routed an Iconify pick through the image path, which
   * stored the API URL as a raster `src` — a 24x24 black square with no fill
   * control. An `icon` element wants the markup itself, and the resolver that
   * produces it (safeFetch + script-stripping + cache) is server-side, so the
   * editor asks for it here rather than reaching api.iconify.design directly
   * past the frontend's connect-src.
   */
  @Get('/icons/resolve')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  async resolveIcon(@Query('name') name: string) {
    // `?name=a&name=b` arrives as an array; the resolver takes a string.
    const requested = typeof name === 'string' ? name : '';
    return (await resolveIconifyIcon(requested)) || { body: null };
  }

  @Post('/video/function')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async videoFunction(
    @GetOrgFromRequest() org: Organization,
    @Body() body: VideoFunctionDto
  ) {
    if (body.functionName !== 'loadVoices') {
      throw new BadRequestException('Only loadVoices is supported');
    }
    const voices = await this._aiMediaService.listVoices(org.id, { provider: body.identifier });
    return {
      voices: voices.map((v) => ({
        id: v.id,
        name: v.label,
        preview_url: v.previewUrl,
      })),
    };
  }

  @Get('/generate-video/:type/allowed')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  async generateVideoAllowed(
    @GetOrgFromRequest() org: Organization,
    @Param('type') type: string
  ) {
    const categoryMap: Record<string, string> = {
      'text-to-video': 'text-to-video',
      'image-to-video': 'image-to-video',
      'video-to-video': 'video-to-video',
    };
    const category = categoryMap[type];
    if (!category) {
      throw new BadRequestException(`Unknown video type: ${type}`);
    }
    try {
      const resolved = await this._defaultsResolution.resolve('media', category, org.id);
      return { allowed: !!resolved };
    } catch {
      return { allowed: false };
    }
  }

  @Post('/generate-image')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateImage(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body('prompt') prompt: string,
    isPicturePrompt = false
  ) {
    const url = await this._generateImageUrl(org, prompt, isPicturePrompt, user?.id);
    const dataUrl = await this._aiMediaService.urlToBase64Image(url, org.id);
    return { output: dataUrl };
  }

  /**
   * Runs prompt validation, the optional low-reasoning rewrite, and generation.
   * The result carries the centrally stored File when available; callers retain
   * the download/save fallback so post-billing failures can be reported.
   */
  private async _generateImageResult(
    org: Organization,
    prompt: string,
    isPicturePrompt: boolean,
    userId?: string,
    storeArtifact = false
  ): Promise<ImageGenerationResult> {
    try {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        throw new BadRequestException('prompt must be a non-empty string');
      }
      let finalPrompt = prompt;
      // The low-reasoning rewrite exists to expand terse ideas; a prompt that
      // is already detailed only drifts off the user's specifics when
      // rewritten, so it goes to the image model verbatim.
      if (isPicturePrompt && prompt.length <= 120) {
        try {
          const rewritten = await this._aiDefaults.lowReasoningText(
            org.id,
            `Create a concise, vivid image-generation prompt from this idea: ${prompt}`
          );
          // Keep the original alongside the rewrite so details the LLM drops
          // still reach the image model.
          finalPrompt = `${rewritten}\nOriginal request: ${prompt}`;
        } catch (err) {
          // A missing/failing low-reasoning default must not fail the whole
          // request — fall back to the user's prompt as-is.
          this._logger.warn(
            `Image prompt rewrite failed, using the original prompt: ${(err as Error).message}`
          );
        }
      }
      return await this._aiDefaults.textToImageResult(
        org.id,
        finalPrompt,
        userId || storeArtifact
          ? { ...(userId ? { userId } : {}), ...(storeArtifact ? { storeArtifact: true } : {}) }
          : undefined,
      );
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  private async _generateImageUrl(
    org: Organization,
    prompt: string,
    isPicturePrompt: boolean,
    userId?: string
  ): Promise<string> {
    return (await this._generateImageResult(org, prompt, isPicturePrompt, userId)).image || '';
  }

  @Post('/generate-image-with-prompt')
  @ApiCreatedResponse({ type: GeneratedImageFileDto })
  // The route always persists the generated image, so the hosted storage meter
  // is part of the billing gate: an org with no storage headroom must be
  // refused here, before the provider call is billed and the artifact is
  // thrown away by the save-time quota check. MEDIA itself is never paywalled.
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.STORAGE],
    [AuthorizationActions.Create, Sections.MEDIA]
  )
  @RequirePermission('media', 'create')
  async generateImageFromText(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body('prompt') prompt: string
  ): Promise<GeneratedImageFileDto> {
    // The generated image is saved to platform/root storage (saveUrlToFile
    // writes through the platform base and no folder), so it is always a
    // hosted write. Refuse a capped org before the provider is billed.
    await this._storageService.assertHostedStorageHeadroom(org.id, null);
    // `_generateImageResult` is the billing boundary: once it resolves, the org
    // has paid for an image and every later failure must leave a durable
    // record for the requester instead of only a transient error.
    const generated = await this._generateImageResult(org, prompt, true, user?.id, true);
    if (generated.storageUncertain) {
      await this._notifyGeneratedImageNotSaved(org.id, user?.id, 'save-failed');
      throw new HttpException(
        'Generated image storage outcome could not be confirmed',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    let saved: { id: string; path: string; name: string } | undefined = generated.storedFile;
    if (!saved) {
      const url = generated.image || '';
      let output: string;
      try {
        output = await this._aiMediaService.urlToBase64Image(url, org.id);
      } catch (err) {
        await this._notifyGeneratedImageNotSaved(org.id, user?.id, 'download-failed');
        throw err;
      }
      try {
        saved = await this._aiMediaService.saveUrlToFile(org.id, output, 'generated');
      } catch (err) {
        const quotaRefusal =
          err instanceof HttpException && err.getStatus() === HttpStatus.PAYMENT_REQUIRED;
        await this._notifyGeneratedImageNotSaved(
          org.id,
          user?.id,
          quotaRefusal ? 'storage-quota' : 'save-failed'
        );
        throw err;
      }
    }
    try {
      // The caller may have closed the panel or navigated away while this
      // synchronous request was still running, so leave a durable in-app row
      // pointing at the paid output. A failed notification must not fail the
      // save that already happened.
      await this._notificationService.notifyGeneratedImageSaved(org.id, user.id, saved);
    } catch (err) {
      this._logger.warn(
        `Generated image notification failed: ${(err as Error).message}`
      );
    }
    return saved;
  }

  private async _notifyGeneratedImageNotSaved(
    orgId: string,
    userId: string | undefined,
    reason: 'storage-quota' | 'download-failed' | 'save-failed'
  ) {
    if (!userId) return;
    try {
      await this._notificationService.notifyGeneratedImageNotSaved(orgId, userId, reason);
    } catch (notifyErr) {
      // Never mask the generation/save failure because the notice failed.
      this._logger.warn(
        `Generated image loss notification failed: ${(notifyErr as Error).message}`
      );
    }
  }

  private async _canStoreVisibleArtifact(org: Organization): Promise<boolean> {
    try {
      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        'USER',
        [[AuthorizationActions.Create, Sections.STORAGE]]
      );
      return ability.can(AuthorizationActions.Create, Sections.STORAGE) &&
        await this._aiMediaService.hasHostedStorageHeadroom(org.id);
    } catch {
      return false;
    }
  }

  @Post('/remove-background')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async removeBackground(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RemoveBackgroundDto
  ) {
    const storeArtifact = body.storeArtifact !== false &&
      await this._canStoreVisibleArtifact(org);
    const { url, storedFile } = await this._aiMediaService.removeBackgroundResult(body.imageUrl, {
      orgId: org.id,
      storeArtifact,
      persistJobArtifact: body.storeArtifact,
    });
    return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
  }

  @Post('/inpaint')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async inpaint(
    @GetOrgFromRequest() org: Organization,
    @Body() body: InpaintImageDto
  ) {
    const storeArtifact = body.storeArtifact !== false &&
      await this._canStoreVisibleArtifact(org);
    const { url, storedFile } = await this._aiMediaService.inpaintImageResult(
      body.imageUrl,
      body.maskUrl,
      body.prompt,
      { orgId: org.id, storeArtifact, persistJobArtifact: body.storeArtifact }
    );
    return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
  }

  @Post('/magic-grab')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async magicGrab(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: MagicGrabImageDto
  ) {
    return this._aiMediaService.magicGrab(
      body.imageUrl,
      body.cutoutUrl,
      body.maskUrl,
      { orgId: org.id, userId: user?.id }
    );
  }

  @Post('/magic-grab/cleanup')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async cleanupMagicGrab(
    @GetOrgFromRequest() org: Organization,
    @Body() body: MagicGrabCleanupDto
  ) {
    await this._aiMediaService.cleanupMagicGrab(body.fileId, org.id);
    return { success: true };
  }

  @Post('/outpaint/page')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async outpaintPage(
    @GetOrgFromRequest() org: Organization,
    @Body() body: OutpaintPageImageDto
  ) {
    return {
      url: await this._aiMediaService.outpaintPage(
        body.imageUrl,
        body.maskUrl,
        body.prompt,
        { orgId: org.id }
      ),
    };
  }

  @Post('/outpaint')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async outpaint(
    @GetOrgFromRequest() org: Organization,
    @Body() body: OutpaintImageDto
  ) {
    return {
      url: await this._aiMediaService.outpaintImage(
        body.imageUrl,
        body.mode,
        body.prompt,
        { orgId: org.id, storeArtifact: false, persistJobArtifact: false }
      ),
    };
  }

  @Post('/outpaint/cleanup')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async cleanupOutpaint(
    @GetOrgFromRequest() org: Organization,
    @Body() body: OutpaintCleanupDto
  ) {
    await this._aiMediaService.cleanupOutpaint(body.fileId, org.id);
    return { success: true };
  }

  @Post('/upscale')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async upscale(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpscaleImageDto
  ) {
    const storeArtifact = body.storeArtifact !== false &&
      await this._canStoreVisibleArtifact(org);
    const { url, storedFile } = await this._aiMediaService.upscaleImageResult(body.imageUrl, {
      orgId: org.id,
      scale: body.scale,
      storeArtifact,
      persistJobArtifact: body.storeArtifact,
    });
    return { url, ...(storedFile ? { fileId: storedFile.id } : {}) };
  }

  @Post('/image-to-image')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async imageToImage(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: ImageToImageDto
  ) {
    const storeArtifact = await this._canStoreVisibleArtifact(org);
    try {
      const generated = await this._aiDefaults.imageToImageResult(org.id, body.prompt, body.imageUrl, {
        userId: user.id,
        storeArtifact,
      });
      return {
        url: generated.image || '',
        ...(generated.storedFile ? { fileId: generated.storedFile.id } : {}),
      };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/upscale-video')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async upscaleVideo(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: UpscaleVideoDto
  ) {
    try {
      const context = { ...(timelineContext(body) ?? {}), userId: user.id };
      const result = await this._aiDefaults.videoUpscale(org.id, body.videoUrl, context);
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/remove-video-background')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async removeVideoBackground(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: RemoveVideoBackgroundDto
  ) {
    try {
      const context = timelineContext(body);
      const result = await this._aiDefaults.videoBackground(org.id, body.videoUrl, {
        model: body.model,
        userId: user.id,
        ...(context ?? {}),
      });
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/video-to-video')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async videoToVideo(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: VideoToVideoDto
  ) {
    try {
      const context = { ...(timelineContext(body) ?? {}), userId: user.id };
      const result = await this._aiDefaults.videoToVideo(org.id, body.prompt, body.videoUrl, context);
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  /**
   * Trim-aware video-to-video: extracts [trimStartMs, trimEndMs] from the
   * source (re-encoding ffmpeg trim), stores the segment in tenant storage and
   * runs the standard video-to-video flow on it. Same billing policy, budget
   * ledger entry and job lifecycle as /media/video-to-video — the response is
   * the same { id, status: 'pending' } pair polled via GET /media/jobs/:id.
   */
  @Post('/video-segment-transform')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async videoSegmentTransform(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: VideoSegmentTransformDto
  ) {
    try {
      const result = await this._videoSegmentTransform.transformSegment(org.id, {
        ...body,
        userId: user.id,
      });
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/generate-music')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateMusic(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: GenerateMusicDto
  ) {
    try {
      const context = { ...(timelineContext(body) ?? {}), userId: user.id };
      const result = await this._aiDefaults.textToMusic(org.id, body.prompt, context);
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/generate-avatar')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateAvatar(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: GenerateAvatarDto
  ) {
    try {
      const context = timelineContext(body);
      const result = await this._aiDefaults.videoAvatar(org.id, body.script, {
        imageUrl: body.imageUrl,
        userId: user.id,
        ...(context ?? {}),
      });
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/generate-slide')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async generateSlide(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: GenerateSlideDto
  ) {
    try {
      // Images-only slideshow: the LLM slide breakdown needs a topic, so
      // substitute a default one — the supplied images ride along as the
      // reference imagery for the generated frames.
      const prompt =
        body.prompt?.trim() ||
        (body.imageUrls?.length
          ? 'A short slideshow showcasing the provided images.'
          : '');
      if (!prompt) {
        throw new BadRequestException('A prompt or at least one image is required');
      }
      const context = timelineContext(body);
      const result = await this._aiDefaults.imageSlide(org.id, prompt, body.imageUrls, {
        userId: user.id,
        fitMode: body.fitMode,
        aspect: body.aspect,
        width: body.width,
        height: body.height,
        ...(context ?? {}),
      });
      return { id: result, status: 'pending' };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/stock/download')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async triggerStockDownload(
    @GetOrgFromRequest() org: Organization,
    @Body('downloadLocation') downloadLocation: string
  ) {
    await this._stockMediaService.triggerDownload(downloadLocation);
    return { success: true };
  }

  @Get('/fonts')
  @CheckPolicies([AuthorizationActions.Read, Sections.BRANDS])
  @RequirePermission('brands', 'read')
  async listFonts(@GetOrgFromRequest() org: Organization, @Query('brandId') brandId?: string) {
    return this._brandsService.getCustomFonts(org.id, brandId === 'null' ? null : brandId);
  }

  @Post('/fonts/upload')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  @RequirePermission('brands', 'update')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async uploadFont(
    @GetOrgFromRequest() org: Organization,
    @UploadedFile() file: Express.Multer.File,
    @Body('brandId') brandId?: string,
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded');
    }
    return this._aiMediaService.uploadFont(org.id, file, brandId);
  }

  @Delete('/fonts/:fileId')
  @CheckPolicies([AuthorizationActions.Update, Sections.BRANDS])
  @RequirePermission('brands', 'update')
  async deleteFont(
    @GetOrgFromRequest() org: Organization,
    @Param('fileId') fileId: string,
    @Query('brandId') brandId?: string,
  ) {
    return this._brandsService.removeCustomFont(org.id, fileId, brandId);
  }

  @Get('/voices')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async listVoices(
    @GetOrgFromRequest() org: Organization,
    @Query('provider') provider?: string,
  ) {
    return this._aiMediaService.listVoicesCached(org.id, provider);
  }

  @Post('/text-to-speech')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async textToSpeech(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body('text') text: string,
    @Body('voice') voice?: string,
    @Body('instructions') instructions?: string,
    @Body('provider') provider?: string,
  ) {
    if (!text?.trim()) {
      throw new BadRequestException('Text is required');
    }
    return this._aiMediaService.textToSpeechAndSave(text, {
      orgId: org.id,
      userId: user.id,
      voice,
      instructions,
      provider,
    });
  }

  /**
   * Short spoken voiceover script for a topic, written by the org's
   * low-reasoning default — the Voiceover dialog's "Write script with AI"
   * button. The result lands in the dialog's textarea for the user to edit
   * before the (separately billed) TTS call.
   */
  @Post('/voiceover-script')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async voiceoverScript(
    @GetOrgFromRequest() org: Organization,
    @Body() body: VoiceoverScriptDto,
  ) {
    try {
      const script = await this._aiDefaults.lowReasoningText(
        org.id,
        `Write a short voiceover script (2-4 spoken sentences, no headings, no stage directions, plain words meant to be read aloud) about: ${body.topic}`
      );
      return { script: script.trim() };
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException({ error: err.message, category: err.category }, HttpStatus.CONFLICT);
      }
      throw err;
    }
  }

  @Post('/speech-to-text')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async speechToText(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body('audioUrl') audioUrl: string,
  ) {
    if (!audioUrl?.trim()) {
      throw new BadRequestException('audioUrl is required');
    }
    const audio = await this._downloadSpeechAudio(audioUrl);
    const text = await this._aiMediaService.speechToText(audio, {
      orgId: org.id,
      userId: user.id,
      // An explicit transcribe request also files the transcript under documents/;
      // storing it emits a persistent "ready in Files" notice (see storeTranscript).
      persistTranscript: true,
    });
    return { text };
  }

  @Post('/speech-to-text-words')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async speechToTextWords(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body('audioUrl') audioUrl: string,
  ) {
    if (!audioUrl?.trim()) {
      throw new BadRequestException('audioUrl is required');
    }
    const audio = await this._downloadSpeechAudio(audioUrl);
    return this._aiMediaService.speechToTextWords(audio, { orgId: org.id, userId: user.id });
  }

  private async _downloadSpeechAudio(audioUrl: string): Promise<Buffer> {
    const res = await safeFetch(audioUrl);
    if (!res.ok) {
      throw new HttpException('Could not fetch audio for transcription', 400);
    }

    // content-length is advisory (absent on chunked responses, spoofable), but
    // when present it lets us reject an oversized upload before reading it.
    const declaredLength = Number(res.headers.get('content-length') || 0);
    if (declaredLength > SPEECH_AUDIO_MAX_BYTES) {
      throw new HttpException(
        SPEECH_AUDIO_TOO_LARGE_MESSAGE,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }

    try {
      return await readResponseCapped(
        res,
        SPEECH_AUDIO_MAX_BYTES,
        SPEECH_AUDIO_TOO_LARGE_MESSAGE,
      );
    } catch (err) {
      if ((err as Error)?.message === SPEECH_AUDIO_TOO_LARGE_MESSAGE) {
        throw new HttpException(
          SPEECH_AUDIO_TOO_LARGE_MESSAGE,
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      throw err;
    }
  }

  @Post('/detect-focal-point')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async detectFocalPoint(
    @GetOrgFromRequest() org: Organization,
    @Body() body: DetectFocalPointDto,
  ) {
    return this._aiMediaService.detectFocalPoint(body.imageUrl, { orgId: org.id });
  }
}
