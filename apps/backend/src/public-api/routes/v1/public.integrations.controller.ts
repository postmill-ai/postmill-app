import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { CustomFileValidationPipe } from '@postmill-ai/nestjs-libraries/upload/custom.upload.validation';
import {
  checkUploadLimit,
  UPLOAD_LIMITS,
} from '@postmill-ai/nestjs-libraries/upload/upload-limits';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { parseQualified } from '@postmill-ai/provider-kernel';
import { Throttle } from '@nestjs/throttler';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Integration, Organization, User } from '@prisma/client';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { ChannelOAuthGuard } from '@postmill-ai/backend/services/auth/rbac/channel-oauth.guard';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import {
  encodePublicPostsCursor,
  parseLegacyPublicPostsOffset,
} from '@postmill-ai/nestjs-libraries/database/prisma/posts/public.posts.cursor';
import { CreatePostDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.post.dto';
import { FileInterceptor } from '@nestjs/platform-express';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { GetPostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.dto';
import { ChangePostStatusDto } from '@postmill-ai/nestjs-libraries/dtos/posts/change.post.status.dto';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { UploadDto } from '@postmill-ai/nestjs-libraries/dtos/file/upload.dto';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { GetNotificationsDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/get.notifications.dto';
import { Readable } from 'stream';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import { URL_IMPORT_MEDIA_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';
import { CapabilityNotAvailable } from '@postmill-ai/nestjs-libraries/ai/governance/errors';

// J2 — hard cap for the public `/posts` list (default page size == max).
const PUBLIC_POSTS_MAX_LIMIT = 100;

// Public v1 contract for POST /generate-video and GET /generate-video/:id —
// the media-job-native shape (aligned with the authenticated GET /media/jobs/:id
// surface). `artifactUrl` is the finished media URL only when status is
// 'completed'; `error` carries the failure reason only on a 'failed' job.
interface GenerateVideoJobResponse {
  id: string | null;
  status: 'pending' | 'completed' | 'failed';
  artifactUrl: string | null;
  provider: string | null;
  error: string | null;
  /**
   * Whether the selected provider honoured the required `output` orientation.
   * `false` for source/avatar-driven providers whose geometry is fixed by the
   * input (D-ID, Tavus, Higgsfield, Stability image-to-video, Reel.Farm) and
   * providers with no aspect/size parameter (MiniMax). `null` for legacy jobs
   * created before the orientation decision was recorded.
   */
  outputOrientationApplied: boolean | null;
}

import * as Sentry from '@sentry/nestjs';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { getValidationSchemas } from '@postmill-ai/nestjs-libraries/chat/validation.schemas.helper';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  AiDefaultsService,
  DefaultNotConfiguredError,
} from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import {
  AiMediaService,
  videoOrientationAppliedFromInputJson,
  type VideoGenerationResult,
} from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import {
  VIDEO_GENERATION_TYPES,
  VideoDto,
} from '@postmill-ai/nestjs-libraries/dtos/videos/video.dto';
import { VideoFunctionDto } from '@postmill-ai/nestjs-libraries/dtos/videos/video.function.dto';
import { UpdateReleaseIdDto } from '@postmill-ai/nestjs-libraries/dtos/posts/update-release-id.dto';
import { splitReleaseUrls } from '@postmill-ai/helpers/utils/release.urls';
import { TriggerIntegrationToolDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/trigger-integration-tool.dto';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { runWithVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

@ApiTags('Public API')
@ApiSecurity('api-key')
@ApiBearerAuth('bearer')
@Controller('/public/v1')
export class PublicIntegrationsController {
  constructor(
    private _integrationService: IntegrationService,
    private _postsService: PostsService,
    private _fileService: FileService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _storageService: StorageService,
    private _aiDefaults: AiDefaultsService,
    private _aiMediaService: AiMediaService,
    private _permissionsService: PermissionsService,
    private _channelEgressService?: ChannelEgressService,
  ) {}

  // Status changes to draft stay free at the monthly post cap; promoting back
  // into the scheduled queue consumes the allowance. The route policy runs
  // before the body is read, so scheduled transitions re-check Create here and
  // answer the same 402 envelope as PoliciesGuard.
  private async _assertPostScheduleAllowance(org: Organization) {
    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.POSTS_PER_MONTH]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.POSTS_PER_MONTH)) {
      throw new SubscriptionException({
        section: Sections.POSTS_PER_MONTH,
        action: AuthorizationActions.Create,
      });
    }
  }

  // The object is already stored when saveFile runs; on any post-write failure
  // (its own 402 quota re-check, a DB error) delete it best-effort so the bytes
  // are not left unmetered, then surface the original error.
  private async _saveOrRemove(
    orgId: string,
    adapter: IStorageAdapter,
    getFile: { originalname: string; path: string },
    size: number,
  ) {
    try {
      return await this._fileService.saveFile(
        orgId,
        getFile.originalname,
        getFile.path,
        undefined,
        undefined,
        size,
      );
    } catch (error) {
      await adapter.removeFile(getFile.path).catch(() => undefined);
      throw error;
    }
  }

  private _runWithChannelEgress<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration, operation)
      : operation();
  }

  @Post('/upload')
  @RequirePermission('media', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional. Repeats with the same key within 24h replay the first response instead of re-uploading.',
  })
  @ApiResponse({ status: 201, description: 'The saved file record.' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: UPLOAD_LIMITS.maxBytes },
    })
  )
  async uploadSimple(
    @GetOrgFromRequest() org: Organization,
    // The pipe must be bound to the FILE param, never via @UsePipes: method-scoped
    // pipes also run on custom param decorators (createParamDecorator assigns a
    // string paramtype, which Nest's isPipeable() accepts), so the file-only
    // validation would reject `org` and 400 every upload. The pipe also rejects a
    // missing file, so no separate `!file` guard is reachable here.
    @UploadedFile(new CustomFileValidationPipe()) file: Express.Multer.File
  ) {
    Sentry.metrics.count('public_api-request', 1);

    // Check before writing: an over-quota upload must not leave an orphaned object.
    await this._storageService.assertWithinQuota(org.id, file.size);
    const adapter = await this._storageService.getLocalAdapterForOrg(org.id);
    const getFile = await adapter.uploadFile(file);
    return this._saveOrRemove(org.id, adapter, getFile, file.size);
  }

  @Post('/upload-from-url')
  @RequirePermission('media', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async uploadsFromUrl(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UploadDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const response = await safeFetch(body.url);
    if (!response.ok) {
      throw new HttpException({ msg: 'Failed to fetch URL' }, 400);
    }
    const tooLarge = `File size exceeds the maximum allowed size of ${UPLOAD_LIMITS.maxBytes} bytes.`;
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > UPLOAD_LIMITS.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpException({ msg: tooLarge }, 400);
    }

    let buffer: Buffer;
    try {
      buffer = await readResponseCapped(
        response,
        UPLOAD_LIMITS.maxBytes,
        tooLarge,
      );
    } catch (error) {
      if (error instanceof Error && error.message === tooLarge) {
        throw new HttpException({ msg: tooLarge }, 400);
      }
      throw error;
    }

    const detected = await fromBuffer(buffer);
    // URL import formats (including legacy AVIF/BMP), plus TIFF which is
    // converted to PNG below.
    if (
      !detected ||
      (!URL_IMPORT_MEDIA_MIME_TYPES.has(detected.mime) &&
        detected.mime !== 'image/tiff')
    ) {
      throw new HttpException({ msg: 'Unsupported file type.' }, 400);
    }
    let mimetype = detected.mime;
    let ext = detected.ext;
    let bytes = buffer;
    if (mimetype === 'image/tiff') {
      try {
        const png = await convertTiffToPng(bytes);
        bytes = png.data;
        mimetype = 'image/png';
        ext = 'png';
      } catch {
        throw new HttpException({ msg: 'Unsupported file type.' }, 400);
      }
    }
    const limitCheck = checkUploadLimit({ size: bytes.length, mimetype });
    if (!limitCheck.ok) {
      throw new HttpException({ msg: limitCheck.reason }, 400);
    }

    // Check before writing: an over-quota import must not leave an orphaned object.
    await this._storageService.assertWithinQuota(org.id, bytes.length);
    const adapter = await this._storageService.getLocalAdapterForOrg(org.id);
    const getFile = await adapter.uploadFile({
      buffer: bytes,
      mimetype,
      size: bytes.length,
      path: '',
      fieldname: '',
      destination: '',
      stream: new Readable(),
      filename: '',
      originalname: `upload.${ext}`,
      encoding: '',
    });

    return this._saveOrRemove(org.id, adapter, getFile, bytes.length);
  }

  @Get('/find-slot')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async findSlot(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    return {
      date: await this._postsService.findFreeDateTime(org.id, {
        integrationIds: undefined,
      }),
    };
  }

  @Get('/find-slot/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async findSlotIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return {
      date: await this._postsService.findFreeDateTime(org.id, {
        integrationIds: id ? [id] : undefined,
      }),
    };
  }

  @Get('/posts')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  @ApiResponse({
    status: 200,
    description:
      'Posts in the requested publish-date window, capped at `limit` (default/max 100). ' +
      '`cursor` is the legacy numeric offset for the next page and is null on the last page or when paging with `nextCursor`; ' +
      '`nextCursor` is the opaque keyset cursor for the next page and is null on the last page.',
  })
  async getPosts(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    // The repository returns at most `limit + 1` entries: the requested page
    // plus one lookahead row used to tell whether a next page exists.
    const result = await this._postsService.getPosts(org.id, query, {
      complete: true,
    });
    const all = result.filter((post) => post.integration);

    // J2 — bound the previously-unbounded array: always the paged shape, capped
    // at the hard max when no paging params are sent.
    const limit = query.limit ?? PUBLIC_POSTS_MAX_LIMIT;
    const page = all.slice(0, limit);
    const posts = page.map((post) => {
      const releaseURLs = splitReleaseUrls(post.releaseURL);
      // Multi-destination posts store a comma-joined releaseURL. Keep the
      // singular field a usable URL and expose the full list additively.
      if (!releaseURLs.length) return post;
      return { ...post, releaseURL: releaseURLs[0], releaseURLs };
    });

    const hasMore = all.length > limit;
    // Keep the v1.6.0 numeric offset in `cursor` for existing clients and
    // expose the opaque keyset position additively as `nextCursor`. A page
    // fetched with `nextCursor` has no reliable offset, so leave `cursor` null
    // rather than returning a misleading page-size value.
    const cursor =
      query.nextCursor == null && hasMore && page.length
        ? (parseLegacyPublicPostsOffset(query.cursor) ?? 0) + page.length
        : null;
    const nextCursor =
      hasMore && page.length
        ? encodePublicPostsCursor(page[page.length - 1])
        : null;

    return {
      posts,
      cursor,
      nextCursor,
      // comments,
    };
  }

  @Post('/posts')
  @RequirePermission('posts', 'create')
  @ApiHeader({
    name: 'idempotency-key',
    required: false,
    description:
      'Optional. Repeats with the same key within 24h replay the first response instead of creating a duplicate post.',
  })
  @ApiResponse({ status: 201, description: 'The created post group.' })
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.API],
    [AuthorizationActions.Create, Sections.POSTS_PER_MONTH]
  )
  async createPost(
    @GetOrgFromRequest() org: Organization,
    @Body() rawBody: CreatePostDto,
    @Headers('idempotency-key') idempotencyKey?: string
  ) {
    Sentry.metrics.count('public_api-request', 1);

    const creationMethod =
      rawBody.creationMethod === 'CLI' || rawBody.creationMethod === 'API'
        ? rawBody.creationMethod
        : 'API';

    // 4.2d — reject scheduling/publishing onto a disabled or refresh-needed
    // channel at create time (the publish would otherwise fail later). Drafts
    // are allowed so the user can reconnect before promoting.
    if (rawBody.type !== 'draft') {
      for (const p of rawBody.posts || []) {
        const integrationId = p?.integration?.id;
        if (!integrationId) {
          continue;
        }
        const channel = await this._integrationService.getIntegrationById(
          org.id,
          integrationId
        );
        if (channel && (channel.disabled || channel.refreshNeeded)) {
          throw new HttpException(
            {
              msg: `Channel ${channel.name} is disconnected or needs reauthentication. Reconnect it before scheduling.`,
            },
            400
          );
        }
      }
    }

    return this._postsService.validateAndCreatePost(
      org.id,
      rawBody,
      creationMethod,
      true,
      undefined,
      idempotencyKey,
    );
  }

  @Delete('/posts/:id')
  @RequirePermission('posts', 'delete')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional. Repeats with the same key within 24h replay the first response.',
  })
  async deletePost(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const getPostById = await this._postsService.getPost(org.id, id);
    // 4.2b — an unknown/foreign id resolves to null; reading `.group` would 500.
    if (!getPostById?.group) {
      throw new HttpException({ msg: 'Post not found' }, 404);
    }
    return this._postsService.deletePost(org.id, getPostById.group);
  }

  @Delete('/posts/group/:group')
  @RequirePermission('posts', 'delete')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  deletePostByGroup(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.deletePost(org.id, group);
  }

  @Get('/is-connected')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async getActiveIntegrations(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    return {
      connected: await this._integrationService.hasActiveIntegration(org.id),
    };
  }

  @Get('/integrations')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async listIntegration(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    return (await this._integrationService.getIntegrationsList(org.id)).map(
      (integration) => ({
        id: integration.id,
        name: integration.name,
        identifier: integration.providerIdentifier,
        picture: integration.picture,
        disabled: integration.disabled,
        profile: integration.profile,
      })
    );
  }

  @Get('/social/:integration')
  @UseGuards(ChannelOAuthGuard)
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.API],
    [AuthorizationActions.Create, Sections.CHANNEL]
  )
  @ApiQuery({
    name: 'version',
    required: false,
    description:
      'Provider version (e.g. "v1"). Required — either pass the provider id qualified as "providerId@version" in the path, or send this query param. A bare, unversioned id 404s.',
  })
  @ApiQuery({
    name: 'refresh',
    required: false,
    description:
      'Optional id of an existing channel to reconnect. Omit it for a fresh connection: no reconnect state is created, and a fresh connection never runs the reconnect flow.',
  })
  @ApiResponse({
    status: 410,
    description:
      'Gone — the requested provider version has been retired. The body includes { providerId, version, latestActive }.',
  })
  async getIntegrationUrl(
    @Param('integration') integration: string,
    @Query('refresh') refresh: string | undefined,
    @GetOrgFromRequest() org: Organization,
    @Query('version') version?: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    // The provider must be addressed with an explicit version — either a
    // qualified id ("providerId@version") in the path or the ?version= query
    // param. A bare, unversioned id is not resolved to a latest version; like
    // an unknown version, it 404s.
    const { providerId, version: qualifiedVersion } = parseQualified(integration);
    const requestedVersion = qualifiedVersion ?? version;

    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(providerId)
    ) {
      throw new HttpException({ msg: 'Integration not allowed' }, 400);
    }

    if (!requestedVersion) {
      throw new HttpException(
        { msg: 'Integration version not available' },
        404
      );
    }

    // Pin to the requested version through the kernel resolution path; an
    // unknown version resolves to undefined → 404.
    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        providerId,
        requestedVersion
      );
    if (!integrationProvider) {
      throw new HttpException(
        { msg: 'Integration version not available' },
        404
      );
    }

    if (integrationProvider.externalUrl) {
      throw new HttpException(
        {
          msg: 'This integration requires an external URL and is not supported via the public API',
        },
        400
      );
    }

    // 'direct' channels (Bluesky & co.) connect with ACCOUNT credentials entered
    // in the connect form — there is no developer app, so requiring org/env
    // credentials would make them unconnectable. Mirror the internal connect
    // route: those providers take the optional path and still reach
    // generateAuthUrl. Resolve credentials outside the catch so a genuine
    // ProviderNotConfiguredError keeps its typed 409 rather than becoming a 500.
    const needsAppCredentials =
      !integrationProvider.externalUrl &&
      integrationProvider.setupDescriptor?.authType !== 'direct';
    const clientInformation = needsAppCredentials
      ? await this._integrationManager.requireClientInformation(
          providerId,
          org.id
        )
      : await this._integrationManager.getClientInformation(
          providerId,
          org.id
        );

    try {
      const { codeVerifier, state, url } =
        await integrationProvider.generateAuthUrl(clientInformation);

      if (refresh) {
        await ioRedis.set(`refresh:${state}`, refresh, 'EX', 3600);
      }

      await ioRedis.set(`organization:${state}`, org.id, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);

      return { url };
    } catch (err) {
      throw new HttpException({ msg: 'Failed to generate auth URL' }, 500);
    }
  }

  @Get('/notifications')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async getNotifications(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetNotificationsDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._notificationService.getNotificationsPaginatedForOrg(
      org.id,
      query.page ?? 0
    );
  }

  @Post('/generate-video')
  @RequirePermission('media', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async generateVideo(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: VideoDto
  ): Promise<GenerateVideoJobResponse> {
    Sentry.metrics.count('public_api-request', 1);

    // Validate the operation before the source-URL branches: otherwise an
    // unknown type carrying imageUrl/videoUrl would start a paid job instead of
    // returning the documented 400. The DTO's @IsIn also enforces this at the
    // HTTP boundary; this guard covers direct/non-HTTP callers too.
    if (!(VIDEO_GENERATION_TYPES as readonly string[]).includes(body.type)) {
      throw new HttpException(
        {
          error: `Unsupported video type "${body.type}". Expected one of: ${VIDEO_GENERATION_TYPES.join(', ')}.`,
        },
        400
      );
    }

    const params = body.customParams || {};
    const prompt = typeof params.prompt === 'string' ? params.prompt : '';
    const hasSourceUrl = (value: unknown): value is string =>
      typeof value === 'string' && value.trim().length > 0;

    // The source URL is not a provider param here: it decides which operation
    // runs. Without it the media resolver falls back to text-to-video (or hands
    // a source-less job to a video-to-video adapter), so reject before any
    // provider is invoked or charged.
    if (body.type === 'image-to-video' && !hasSourceUrl(params.imageUrl)) {
      throw new HttpException(
        { error: 'image-to-video requires a non-empty customParams.imageUrl.' },
        400,
      );
    }
    if (body.type === 'video-to-video' && !hasSourceUrl(params.videoUrl)) {
      throw new HttpException(
        { error: 'video-to-video requires a non-empty customParams.videoUrl.' },
        400,
      );
    }

    let result: VideoGenerationResult;
    try {
      if (body.type === 'image-to-video' || params.imageUrl) {
        result = await this._aiDefaults.imageToVideoResult(
          org.id,
          prompt,
          params.imageUrl as string,
          { orientation: body.output, userId: user?.id },
        );
      } else if (body.type === 'video-to-video' || params.videoUrl) {
        result = await this._aiDefaults.videoToVideoResult(
          org.id,
          prompt,
          params.videoUrl as string,
          { orientation: body.output, userId: user?.id },
        );
      } else if (body.type === 'text-to-video') {
        result = await this._aiDefaults.textToVideoResult(org.id, prompt, {
          orientation: body.output,
          userId: user?.id,
        });
      } else {
        // Unreachable after the operation guard above; kept as a defensive
        // rejection so a future branch change can never silently start a
        // text-to-video job the caller did not request.
        throw new HttpException(
          {
            error: `Unsupported video type "${body.type}". Expected one of: ${VIDEO_GENERATION_TYPES.join(', ')}.`,
          },
          400,
        );
      }
    } catch (err) {
      if (err instanceof DefaultNotConfiguredError) {
        throw new HttpException(
          { error: err.message, category: err.category },
          409,
        );
      }
      throw err;
    }

    // Public contract (v1): the media-job-native shape, aligned with the
    // authenticated `GET /media/jobs/:id` surface.
    //   - `id`         : the AIMediaJob id when a job was queued; null on a
    //                    synchronous completion (no job row exists).
    //   - `status`     : 'completed' when a finished URL is available
    //                    synchronously (image / data: / url fallback), 'pending'
    //                    when a job was queued — poll
    //                    `GET /public/v1/generate-video/:id` until terminal.
    //   - `artifactUrl`: the finished media URL when completed; null while pending.
    //   - `provider`   : the media provider that ran the job; null here (only
    //                    known on the job row, exposed by the poll route).
    //   - `error`      : failure reason on a failed job; null here.
    //   - `outputOrientationApplied`: whether the selected provider honoured
    //                    the required `output` orientation.
    const artifact = result.artifact;
    const looksLikeUrl =
      typeof artifact === 'string' &&
      (artifact.startsWith('http') || artifact.startsWith('data:'));

    if (looksLikeUrl) {
      return {
        id: null,
        status: 'completed',
        artifactUrl: artifact,
        provider: null,
        error: null,
        outputOrientationApplied: result.orientationApplied,
      };
    }

    return {
      id: artifact,
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
      outputOrientationApplied: result.orientationApplied,
    };
  }

  // Public, API-key-reachable poll route for the async /generate-video job above.
  // Same media-job-native contract as the POST response. `status` is one of
  // 'pending' | 'completed' | 'failed' — 'completed' and 'failed' are BOTH
  // terminal, so a client looping `while (status === 'pending')` stops on failure
  // instead of polling a dead job forever. `artifactUrl` carries the finished
  // media URL on completion, `error` the failure reason on a failed job.
  @Get('/generate-video/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async getGenerateVideoJob(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ): Promise<GenerateVideoJobResponse> {
    Sentry.metrics.count('public_api-request', 1);

    const job = await this._aiMediaService.getJob(id, org.id);
    if (!job || job.organizationId !== org.id) {
      throw new HttpException('Job not found', 404);
    }

    const completed = job.status === 'completed';
    const failed = job.status === 'failed';
    return {
      id: job.id,
      status: completed ? 'completed' : failed ? 'failed' : 'pending',
      artifactUrl: completed ? job.artifactUrl || null : null,
      provider: job.provider,
      error: failed ? job.error || null : null,
      outputOrientationApplied: videoOrientationAppliedFromInputJson(
        job.inputJson
      ),
    };
  }

  @Post('/video/function')
  @RequirePermission('media', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async videoFunction(
    @GetOrgFromRequest() org: Organization,
    @Body() body: VideoFunctionDto
  ) {
    Sentry.metrics.count('public_api-request', 1);

    if (body.functionName !== 'loadVoices') {
      throw new HttpException(
        `Function ${body.functionName} not supported`,
        400,
      );
    }

    try {
      const voices = await this._aiMediaService.listVoices(org.id, {
        provider: body.identifier,
      });
      return {
        voices: voices.map((v) => ({
          id: v.id,
          name: v.label,
          preview_url: v.previewUrl,
        })),
      };
    } catch (error) {
      if (
        error instanceof CapabilityNotAvailable ||
        error instanceof DefaultNotConfiguredError
      ) {
        throw new HttpException(error.message, 409);
      }
      throw error;
    }
  }

  @Delete('/integrations/:id')
  @RequirePermission('channels', 'delete')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async deleteChannel(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    await this._postsService.deletePostsForChannel(org.id, id);

    return this._integrationService.deleteChannel(org.id, id);
  }

  @Get('/integration-settings/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async getIntegrationSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const loadIntegration = await this._integrationService.getIntegrationById(
      org.id,
      id
    );

    if (!loadIntegration) {
      throw new HttpException({ msg: 'Integration not found' }, 404);
    }

    const verified =
      JSON.parse(loadIntegration.additionalSettings || '[]')?.find(
        (p: any) => p?.title === 'Verified'
      )?.value || false;

    const integration = this._integrationManager.getSocialIntegrationUnchecked(
      loadIntegration.providerIdentifier
    )!;

    if (!integration) {
      return {
        output: { rules: '', maxLength: 0, settings: {}, tools: [] as any[] },
      };
    }

    const maxLength = integration.maxLength(verified);
    const schemas = !integration.dto
      ? false
      : getValidationSchemas()[integration.dto.name];
    const tools = this._integrationManager.getAllTools();
    const rules = this._integrationManager.getAllRulesDescription();

    return {
      output: {
        rules: rules[integration.identifier],
        maxLength,
        settings: !schemas ? 'No additional settings required' : schemas,
        tools: tools[integration.identifier],
      },
    };
  }

  @Get('/posts/:id/missing')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async getMissingContent(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.getMissingContent(org.id, id);
  }

  @Put('/posts/:id/status')
  @RequirePermission('posts', 'update')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.API],
    [AuthorizationActions.Update, Sections.POSTS_PER_MONTH]
  )
  async changePostStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ChangePostStatusDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    if (body.status === 'schedule') {
      await this._assertPostScheduleAllowance(org);
    }
    return this._postsService.changePostStatus(org.id, id, body.status);
  }

  @Put('/posts/:id/release-id')
  @RequirePermission('posts', 'update')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async updateReleaseId(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateReleaseIdDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.updateReleaseId(org.id, id, body.releaseId);
  }

  // The /public/v1/analytics/* routes (overview, campaign/:id, anomalies, and
  // the full analytics surface) live in PublicAnalyticsV1Controller — the ONE
  // analytics home after the /analytics/v2 unification.

  @Post('/integration-trigger/:id')
  @RequirePermission('channels', 'update')
  @CheckPolicies([AuthorizationActions.Create, Sections.API])
  async triggerIntegrationTool(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: TriggerIntegrationToolDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const getIntegration = await this._integrationService.getIntegrationById(
      org.id,
      id
    );

    if (!getIntegration) {
      throw new HttpException({ msg: 'Integration not found' }, 404);
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        getIntegration.providerIdentifier
      )!;

    if (!integrationProvider) {
      throw new HttpException({ msg: 'Integration provider not found' }, 404);
    }

    const tools = this._integrationManager.getAllTools();
    if (
      // @ts-ignore
      !tools[integrationProvider.identifier]?.some(
        (p: any) => p.methodName === body.methodName
      )
    ) {
      throw new HttpException({ msg: 'Tool not found' }, 400);
    }

    // Resolve credentials from the channel's bound OrgProviderConfiguration —
    // the same funnel posting uses — so tools such as Discord's channel list
    // authenticate as the bot bound to this channel, not the org's primary app.
    const clientInformation = await this._integrationManager
      .requireClientInformation?.(
        getIntegration.providerIdentifier,
        org.id,
        getIntegration.providerConfigId
      )
      .catch(() => undefined);

    // Resolve the method before entering the egress closure: the dynamic lookup
    // must stay next to the validated tool list so it is not an unvalidated
    // dynamic dispatch inside the callback.
    const method = (integrationProvider as unknown as Record<string, unknown>)[
      body.methodName
    ];
    if (typeof method !== 'function') {
      throw new HttpException({ msg: 'Tool not found' }, 400);
    }

    // Dynamic tool dispatch is an out-of-publish provider call, so scope it to
    // the channel's VPN exit (undefined = direct egress). The retry after a
    // token refresh re-enters the same dispatcher.
    const vpnDispatcher = await this._channelEgressService?.resolve(
      getIntegration
    );

    // 4.2c — cap the token-refresh retries. A provider that keeps throwing
    // RefreshToken (or a refresh that keeps returning a token that still fails)
    // must not spin forever; give up and 502 after a bounded number of attempts.
    const MAX_REFRESH_RETRIES = 2;
    for (let attempt = 0; attempt <= MAX_REFRESH_RETRIES; attempt++) {
      try {
        const result = await runWithVpnDispatcher(vpnDispatcher, () =>
          method.call(
            integrationProvider,
            getIntegration.token,
            body.data || {},
            getIntegration.internalId,
            getIntegration,
            clientInformation
          )
        );

        return { output: result };
      } catch (err) {
        if (err instanceof RefreshToken) {
          // Retries exhausted — stop looping and surface a 502 instead of
          // spinning forever on a token that never becomes valid.
          if (attempt >= MAX_REFRESH_RETRIES) {
            throw new HttpException(
              { msg: 'Integration tool failed after token refresh retries' },
              502
            );
          }

          const data = await runWithVpnDispatcher(vpnDispatcher, () =>
            this._refreshIntegrationService.refresh(getIntegration)
          );

          if (!data) {
            await this._integrationService.disconnectChannel(
              org.id,
              getIntegration
            );
            throw new HttpException(
              { msg: 'Channel disconnected due to expired token' },
              401
            );
          }

          const { accessToken } = data;

          if (accessToken) {
            getIntegration.token = accessToken;

            if (integrationProvider.refreshWait) {
              await timer(10000);
            }

            continue;
          }
        }
        throw new HttpException({ msg: 'Unexpected error' }, 500);
      }
    }

    // Unreachable in practice (every iteration returns or throws), but keeps the
    // method's return type total and guards against a future edit to the loop.
    throw new HttpException(
      { msg: 'Integration tool failed after token refresh retries' },
      502
    );
  }
}
