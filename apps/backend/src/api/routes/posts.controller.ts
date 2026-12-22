import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ParseCuidPipe } from '@postmill-ai/nestjs-libraries/pipes/parse-cuid.pipe';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { PostPauseService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-pause.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { Organization, User } from '@prisma/client';
import { GetPostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { CreatePostDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.post.dto';
import { ValidatePostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/validate.posts.dto';
import { BulkCreatePostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/bulk.create.posts.dto';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GeneratorDto } from '@postmill-ai/nestjs-libraries/dtos/generator/generator.dto';
import { CreateGeneratedPostsDto } from '@postmill-ai/nestjs-libraries/dtos/generator/create.generated.posts.dto';
import {
  AgentGraphService,
  GeneratorPictureStorageOptions,
} from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { rethrowProviderError } from '@postmill-ai/nestjs-libraries/ai/governance/rethrow-provider-error';
import { Request, Response } from 'express';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';
import { CreateTagDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.tag.dto';
import { CreateCommentDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.comment.dto';
import { SeparatePostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/separate.posts.dto';
import { ShouldShortlinkDto } from '@postmill-ai/nestjs-libraries/dtos/posts/should.shortlink.dto';
import { SetPostColorDto } from '@postmill-ai/nestjs-libraries/dtos/posts/set.post.color.dto';
import { ShortlinkActiveDto } from '@postmill-ai/nestjs-libraries/dtos/posts/shortlink-active.dto';
import { UpdateReleaseIdDto } from '@postmill-ai/nestjs-libraries/dtos/posts/update-release-id.dto';
import { ChangePostDateDto } from '@postmill-ai/nestjs-libraries/dtos/posts/change-post-date.dto';
import { ChangePostStatusDto } from '@postmill-ai/nestjs-libraries/dtos/posts/change.post.status.dto';
import { UpdatePostTagsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/update.post.tags.dto';
import { FindSlotDto } from '@postmill-ai/nestjs-libraries/dtos/posts/find-slot.dto';
import { UpdatePostMetadataDto } from '@postmill-ai/nestjs-libraries/dtos/posts/update-post-metadata.dto';
import { Throttle } from '@nestjs/throttler';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { PostDeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';

@ApiTags('Posts')
@Controller('/posts')
@UseGuards(OrgRbacGuard)
export class PostsController {
  constructor(
    private _postsService: PostsService,
    private _postPauseService: PostPauseService,
    private _agentGraphService: AgentGraphService,
    private _shortLinkService: ShortLinkService,
    private _postDeletionService: PostDeletionService,
    private _permissionsService: PermissionsService,
    private _rolesService: RolesService,
    private _aiMediaService: AiMediaService
  ) {}

  private async _generatorPictureStorageOptions(
    org: Organization,
    user: User
  ): Promise<GeneratorPictureStorageOptions> {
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
        return { storeArtifact: false, skipReason: 'media-permission' };
      }

      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        'USER',
        [[AuthorizationActions.Create, Sections.STORAGE]]
      );
      if (!ability.can(AuthorizationActions.Create, Sections.STORAGE)) {
        return { storeArtifact: false, skipReason: 'storage-plan' };
      }

      return (await this._aiMediaService.hasHostedStorageHeadroom(org.id))
        ? { storeArtifact: true }
        : { storeArtifact: false, skipReason: 'storage-quota' };
    } catch {
      return { storeArtifact: false, skipReason: 'storage-unavailable' };
    }
  }

  // Moves into the scheduled queue consume the monthly post allowance, but the
  // status/date decorators run before the body or post state is available. The
  // route policy uses the non-blocking Update action; a scheduled transition
  // that would consume capacity (including re-queuing a failed post) re-checks
  // Create here and answers the same 402 envelope as PoliciesGuard.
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

  @Get('/:id/statistics')
  async getStatistics(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.getStatistics(org.id, id);
  }

  @Get('/:id/missing')
  async getMissingContent(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.getMissingContent(org.id, id);
  }

  @Put('/:id/release-id')
  @RequirePermission('posts', 'update')
  async updateReleaseId(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: UpdateReleaseIdDto
  ) {
    return this._postsService.updateReleaseId(org.id, id, body.releaseId);
  }

  @Post('/:id/retry')
  @RequirePermission('posts', 'update')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async retryPost(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
  ) {
    return this._postsService.retryPost(org.id, id);
  }

  @Post('/should-shortlink')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async shouldShortlink(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ShouldShortlinkDto
  ) {
    return this._shortLinkService.shouldShortlink(org.id, body.messages);
  }

  // Member-safe list of the org's configured short-link providers + the active
  // one, for the composer's provider picker (the /settings/shortlinks routes are
  // admin-gated). Read-only — org-scoped by the guard, no extra permission.
  @Get('/shortlink-providers')
  async shortlinkProviders(@GetOrgFromRequest() org: Organization) {
    return this._shortLinkService.listSelectableProviders(org.id);
  }

  // Sets the org's active short-link provider from the composer. Gated to the
  // compose capability (posts:update), not admin — note this changes the active
  // provider org-wide.
  @Post('/shortlink-active')
  @RequirePermission('posts', 'update')
  async setShortlinkActive(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ShortlinkActiveDto
  ) {
    try {
      return await this._shortLinkService.setActiveProvider(
        org.id,
        body.identifier
      );
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Get('/:id/comments')
  @RequirePermission('comments', 'read')
  async getComments(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string
  ) {
    return { comments: await this._postsService.getComments(org.id, id) };
  }

  @Post('/:id/comments')
  @RequirePermission('comments', 'create')
  async createComment(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: CreateCommentDto
  ) {
    // Org scoping is passed to the service; post-ownership (404-on-null for a
    // post outside this org) is enforced on the service/repository path.
    return this._postsService.createComment(org.id, user.id, id, body.comment);
  }

  @Put('/:id/tags')
  @RequirePermission('posts', 'update')
  async updatePostTags(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: UpdatePostTagsDto
  ) {
    return this._postsService.updatePostTags(org.id, id, body.tags);
  }

  @Get('/tags')
  async getTags(@GetOrgFromRequest() org: Organization) {
    return { tags: await this._postsService.getTags(org.id) };
  }

  @Post('/tags')
  @RequirePermission('posts', 'update')
  async createTag(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTagDto
  ) {
    return this._postsService.createTag(org.id, body);
  }

  @Put('/tags/:id')
  @RequirePermission('posts', 'update')
  async editTag(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTagDto,
    @Param('id') id: string
  ) {
    return this._postsService.editTag(id, org.id, body);
  }

  @Delete('/tags/:id')
  @RequirePermission('posts', 'update')
  async deleteTag(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._postsService.deleteTag(id, org.id);
  }

  @Get('/')
  async getPosts(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsDto,
    @GetUserFromRequest() user: User,
  ) {
    return this._postsService.getPostsMinified(org.id, query, user.id);
  }

  @Get('/find-slot')
  async findSlot(
    @GetOrgFromRequest() org: Organization,
    @Query() query: FindSlotDto
  ) {
    const integrationIds = query.integrations
      ?.split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    return {
      date: await this._postsService.findFreeDateTime(org.id, {
        integrationIds:
          query.integrations === undefined ? undefined : integrationIds,
        timezone: query.tz,
      }),
    };
  }

  @Get('/find-slot/:id')
  async findSlotIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Query('tz') timezone?: string
  ) {
    return {
      date: await this._postsService.findFreeDateTime(org.id, {
        integrationIds: [id],
        timezone,
      }),
    };
  }

  @Get('/list')
  async getPostsList(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsListDto,
    @GetUserFromRequest() user: User,
  ) {
    return this._postsService.getPostsList(org.id, query, user.id);
  }

  @Get('/old')
  oldPosts(
    @GetOrgFromRequest() org: Organization,
    @Query('date') date: string,
    @Query('page') page?: string
  ) {
    return this._postsService.getOldPosts(org.id, date, this.parsePage(page));
  }

  @Get('/group/:group/debug-export')
  @RequirePermission('posts', 'manage')
  async getPostGroupDebugExport(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    return this._postsService.getPostGroupDebugExport(org.id, group);
  }

  @Get('/group/:group/deletion-capabilities')
  @ApiOperation({ summary: 'Check platform deletion support for every release in a post group' })
  @RequirePermission('posts', 'delete')
  getDeletionCapabilities(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    return this._postDeletionService.getCapabilities(org.id, group);
  }

  @Get('/group/:group')
  getPostsByGroup(@GetOrgFromRequest() org: Organization, @Param('group') group: string) {
    return this._postsService.getPostsByGroup(org.id, group);
  }

  // Parse + clamp an optional `page` query param (1..1000) into the options shape getOldPosts
  // accepts, so `/posts/old` (an unbounded per-org scan) can never be driven past a sane
  // ceiling. Returns `undefined` when absent so the service / repository fall back to page 1
  // with the default page size.
  private parsePage(page?: string): { page: number } | undefined {
    if (page === undefined) return undefined;
    const parsed = Number.parseInt(page, 10);
    if (Number.isNaN(parsed) || parsed < 1) return { page: 1 };
    return { page: Math.min(parsed, 1000) };
  }

  @Get('/pause')
  @RequirePermission('posts', 'read')
  getPauseStatus(@GetOrgFromRequest() org: Organization) {
    return this._postPauseService.getStatus(org.id);
  }

  @Post('/pause')
  @RequirePermission('posts', 'manage')
  pausePosts(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User
  ) {
    return this._postPauseService.pause(org.id, user.id);
  }

  @Post('/resume')
  @RequirePermission('posts', 'manage')
  resumePosts(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User
  ) {
    return this._postPauseService.resume(org.id, user.id);
  }

  @Get('/drafts/undated')
  getUndatedDrafts(@GetOrgFromRequest() org: Organization) {
    return this._postsService.getUndatedDrafts(org.id);
  }

  @Get('/:id')
  getPost(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string
  ) {
    return this._postsService.getPost(org.id, id);
  }

  @Post('/valid')
  async validatePosts(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ValidatePostsDto
  ) {
    return this._postsService.validatePosts(org.id, body?.posts || [], body?.type);
  }

  @Post('/')
  @RequirePermission('posts', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  @ApiHeader({
    name: 'x-idempotency-key',
    required: false,
    description:
      'Optional. A retry after an ambiguous failure should repeat the same key; the first create\'s result is replayed for 24h instead of creating another post group.',
  })
  async createPost(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CreatePostDto,
    @Headers('x-idempotency-key') idempotencyKey?: string
  ) {
    // Optional idempotency: a retry after an ambiguous client-side timeout
    // re-sends the same key and gets the first create's result instead of a
    // second post group (and a duplicate "post now" publish). Header-based so
    // there is no DTO/whitelist change; absent key → unchanged behaviour.
    return this._postsService.validateAndCreatePost(
      org.id,
      body,
      'WEB',
      false,
      user.id,
      idempotencyKey
    );
  }

  @Post('/generator/draft')
  @RequirePermission('posts', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  generatePostsDraft(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateGeneratedPostsDto
  ) {
    return this._postsService.generatePostsDraft(org.id, body);
  }

  @Post('/generator')
  @RequirePermission('posts', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async generatePosts(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: GeneratorDto,
    @Req() req: Request,
    @Res({ passthrough: false }) res: Response
  ) {
    // Gate/build the run BEFORE streaming so a budget (or other pre-flight) throw
    // is a clean status code, not a truncated NDJSON body.
    let stream: AsyncIterable<unknown>;
    try {
      const pictureStorage = body.isPicture
        ? await this._generatorPictureStorageOptions(org, user)
        : undefined;
      stream = await this._agentGraphService.start(
        org.id,
        body,
        user.id,
        pictureStorage
      );
    } catch (err: any) {
      // The org's own AI provider said no → the global filter answers 502
      // with the provider named, not a Postmill 500.
      rethrowProviderError(err);
      if (err instanceof BudgetExceeded) {
        // Same envelope as /copilot/chat so ai-error-display recognises it.
        res.status(429).json({ error: 'BudgetExceeded', message: err.message });
        return;
      }
      res.status(500).json({ error: err?.message ?? 'Generator failed to start' });
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    // Stop generating if the client (e.g. the wizard tab) disconnects.
    let clientGone = false;
    req.on('close', () => {
      clientGone = true;
    });

    try {
      for await (const event of stream) {
        if (clientGone || res.writableEnded || res.destroyed) break;
        res.write(JSON.stringify(event) + '\n');
      }
    } catch (err: any) {
      // A node throw mid-iteration (e.g. a configured output-guardrail block).
      // Emit a final error line instead of an abruptly truncated stream.
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          JSON.stringify({ error: err?.message ?? 'Generation failed' }) + '\n'
        );
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  @Delete('/:group/remote')
  @ApiOperation({ summary: 'Delete published releases from supported platforms and Postmill' })
  @RequirePermission('posts', 'delete')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  deletePostFromPlatforms(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('group') group: string
  ) {
    return this._postDeletionService.deleteRemote(org.id, group, user.id);
  }

  @Delete('/:group')
  @RequirePermission('posts', 'delete')
  deletePost(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string
  ) {
    return this._postsService.deletePost(org.id, group);
  }

  @Put('/group/:group/color')
  @RequirePermission('posts', 'update')
  setGroupColor(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string,
    @Body() body: SetPostColorDto
  ) {
    return this._postsService.setGroupColor(org.id, group, body.color || null);
  }

  @Put('/group/:group/date')
  @RequirePermission('posts', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.POSTS_PER_MONTH])
  async changeGroupDate(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string,
    @Body() body: ChangePostDateDto
  ) {
    const action = body.action ?? 'schedule';
    if (action === 'schedule') {
      const posts = await this._postsService.getPostRootsByGroup(org.id, group);
      if (posts.some((post) => post.state === 'ERROR')) {
        await this._assertPostScheduleAllowance(org);
      }
    }
    return this._postsService.changeGroupDate(org.id, group, body.date, action);
  }

  @Put('/:id/metadata')
  @RequirePermission('posts', 'update')
  updatePostMetadata(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: UpdatePostMetadataDto
  ) {
    return this._postsService.updatePostMetadata(org.id, id, body);
  }

  @Put('/:id/date')
  @RequirePermission('posts', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.POSTS_PER_MONTH])
  async changeDate(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: ChangePostDateDto
  ) {
    const action = body.action ?? 'schedule';
    if (action === 'schedule') {
      const post = await this._postsService.getPostById(id, org.id);
      if (post?.state === 'ERROR') {
        await this._assertPostScheduleAllowance(org);
      }
    }
    return this._postsService.changeDate(org.id, id, body.date, action);
  }

  // In-app status changes (post details) stay on the session-authenticated
  // surface. The public route is gated by the API entitlement, which Starter
  // orgs do not have, so the UI must never depend on it.
  @Put('/:id/status')
  @RequirePermission('posts', 'update')
  @CheckPolicies([AuthorizationActions.Update, Sections.POSTS_PER_MONTH])
  async changePostStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: ChangePostStatusDto
  ) {
    if (body.status === 'schedule') {
      await this._assertPostScheduleAllowance(org);
    }
    return this._postsService.changePostStatus(org.id, id, body.status);
  }

  @Post('/preflight')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async preflightCheck(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ValidatePostsDto
  ) {
    return this._postsService.preflightCheck(org.id, body);
  }

  @Post('/bulk')
  @RequirePermission('posts', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async bulkCreate(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BulkCreatePostsDto,
  ) {
    return this._postsService.bulkCreate(org.id, body);
  }

  @Post('/separate-posts')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async separatePosts(
    @GetOrgFromRequest() org: Organization,
    @Body() body: SeparatePostsDto
  ) {
    return this._postsService.separatePosts(body.content, body.len);
  }
}
