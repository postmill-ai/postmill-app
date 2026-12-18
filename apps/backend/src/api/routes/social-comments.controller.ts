import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, Post, Put, Query, UseFilters } from '@nestjs/common';
import { ParseCuidPipe } from '@postmill-ai/nestjs-libraries/pipes/parse-cuid.pipe';
import { ParseUuidPipe } from '@postmill-ai/nestjs-libraries/pipes/parse-uuid.pipe';
import { SocialCommentsService } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import {
  LikeCommentDto,
  ReplyCommentDto,
} from '@postmill-ai/nestjs-libraries/dtos/social-comments/social.comment.dto';
import { GetInboxDto } from '@postmill-ai/nestjs-libraries/dtos/social-comments/get-inbox.dto';
import { BulkMarkReadDto } from '@postmill-ai/nestjs-libraries/dtos/social-comments/bulk-mark-read.dto';
import { UpdateCommentStatusDto } from '@postmill-ai/nestjs-libraries/dtos/social-comments/update-comment-status.dto';
import { AssignCommentDto } from '@postmill-ai/nestjs-libraries/dtos/social-comments/assign-comment.dto';
import {
  CreateSavedReplyDto,
  UpdateSavedReplyDto,
} from '@postmill-ai/nestjs-libraries/dtos/social-comments/saved-reply.dto';
import { Organization, User } from '@prisma/client';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { ApiOperation } from '@nestjs/swagger';
import { NotEnoughScopesFilter } from '@postmill-ai/nestjs-libraries/integrations/integration.missing.scopes';

@Controller('/posts')
@UseFilters(new NotEnoughScopesFilter())
export class SocialCommentsController {
  constructor(private _socialCommentsService: SocialCommentsService) {}

  @Get('/inbox')
  @RequirePermission('comments', 'read')
  async getInbox(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Query() query: GetInboxDto,
  ) {
    const filters = this._socialCommentsService.parseInboxFilters(query);
    return this._socialCommentsService.getInbox(org.id, user.id, filters, !!user.isSuperAdmin);
  }

  /**
   * Org-wide "mark handled": inbox status is shared by the whole team, so this
   * sets `status = handled` for the listed comments in the caller's org. Only
   * comments still in `needs_reply` change; `ignored`/`handled` ones are left
   * as they are. Returns `{ count }` of comments actually updated.
   */
  @Post('/inbox/bulk-read')
  @RequirePermission('comments', 'update')
  @ApiOperation({
    summary: 'Mark inbox comments handled (org-wide)',
    description:
      'Org-wide "mark handled" — inbox status is shared by the whole team, not per user. Sets status to `handled` for the listed comments in the caller\'s organization, but only for comments still in `needs_reply`; comments already `ignored` or `handled` keep their status. Returns `{ count }` of comments updated.',
  })
  async bulkMarkRead(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: BulkMarkReadDto,
  ) {
    return this._socialCommentsService.bulkMarkRead(
      body.commentIds,
      org.id,
      user.id,
    );
  }

  // ── Saved replies ──────────────────────────────────────────────────────────
  // Canned replies the team can insert (and edit before sending) from the inbox
  // composer. Optional brandId scopes one to a brand; brand-scoped and org-wide
  // replies are offered together.

  @Get('/inbox/saved-replies')
  @RequirePermission('comments', 'read')
  async getSavedReplies(
    @GetOrgFromRequest() org: Organization,
    @Query('brandId') brandId?: string,
  ) {
    return this._socialCommentsService.getSavedReplies(org.id, brandId);
  }

  @Post('/inbox/saved-replies')
  @RequirePermission('comments', 'create')
  async createSavedReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CreateSavedReplyDto,
  ) {
    return this._socialCommentsService.createSavedReply(org.id, user.id, body);
  }

  @Put('/inbox/saved-replies/:id')
  @RequirePermission('comments', 'update')
  async updateSavedReply(
    @Param('id', ParseUuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpdateSavedReplyDto,
  ) {
    return this._socialCommentsService.updateSavedReply(org.id, id, body);
  }

  @Delete('/inbox/saved-replies/:id')
  @RequirePermission('comments', 'delete')
  async deleteSavedReply(
    @Param('id', ParseUuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._socialCommentsService.deleteSavedReply(org.id, id);
  }

  @Post('/inbox/saved-replies/:id/use')
  @RequirePermission('comments', 'update')
  async useSavedReply(
    @Param('id', ParseUuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._socialCommentsService.useSavedReply(org.id, id);
  }

  @Get('/inbox/unread-count')
  @RequirePermission('comments', 'read')
  async getInboxUnreadCount(
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._socialCommentsService.getInboxUnreadCount(org.id);
  }

  @Post('/inbox/sync')
  @RequirePermission('comments', 'update')
  async syncInbox(
    @GetOrgFromRequest() org: Organization,
  ) {
    return this._socialCommentsService.syncInbox(org.id);
  }

  @Get('/:id/social-comments')
  @RequirePermission('comments', 'read')
  async getComments(
    @Param('id', ParseCuidPipe) id: string,
    @Query('cursor') cursor: string | undefined,
    @Query('cursorId') cursorId: string | undefined,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.getComments(org.id, user.id, id, cursor, cursorId);
  }

  @Post('/:id/social-comments')
  @RequirePermission('comments', 'create')
  async addComment(
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: ReplyCommentDto,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.addComment(
      org.id,
      user.id,
      id,
      body.message,
      org,
      user,
      idempotencyKey,
    );
  }

  @Post('/:id/social-comments/:commentId/reply')
  @RequirePermission('comments', 'create')
  async replyToComment(
    @Param('id', ParseCuidPipe) id: string,
    @Param('commentId', ParseUuidPipe) commentId: string,
    @Body() body: ReplyCommentDto,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.replyToCommentGuarded(
      org.id,
      user.id,
      id,
      commentId,
      body.message,
      org,
      user,
      idempotencyKey,
    );
  }

  @Post('/:id/social-comments/:commentId/like')
  @RequirePermission('comments', 'update')
  async likeComment(
    @Param('id', ParseCuidPipe) id: string,
    @Param('commentId', ParseUuidPipe) commentId: string,
    @Body() body: LikeCommentDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.likeComment(org.id, user.id, id, commentId, body.like);
  }

  @Post('/:id/social-comments/read')
  @RequirePermission('comments', 'update')
  async markAsRead(
    @Param('id', ParseCuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.markAsRead(org.id, user.id, id);
  }

  @Post('/:id/social-comments/:commentId/status')
  @RequirePermission('comments', 'update')
  async updateCommentStatus(
    @Param('id', ParseCuidPipe) id: string,
    @Param('commentId', ParseUuidPipe) commentId: string,
    @Body() body: UpdateCommentStatusDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.updateCommentStatus(org.id, user.id, id, commentId, body.status);
  }

  @Post('/:id/social-comments/:commentId/assign')
  @RequirePermission('comments', 'update')
  async assignComment(
    @Param('id', ParseCuidPipe) id: string,
    @Param('commentId', ParseUuidPipe) commentId: string,
    @Body() body: AssignCommentDto,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.assignComment(org.id, user.id, id, commentId, body.assigneeId ?? null);
  }

  @Get('/:id/social-comments/unread-count')
  @RequirePermission('comments', 'read')
  async getUnreadCount(
    @Param('id', ParseCuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
  ) {
    return this._socialCommentsService.getUnreadCount(org.id, user.id, id);
  }
}
