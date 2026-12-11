import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { z } from 'zod';
import { mapWithConcurrency } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { GuardrailService } from '@postmill-ai/nestjs-libraries/ai/governance/guardrail.service';
import { GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { isCuid } from '@postmill-ai/nestjs-libraries/pipes/parse-cuid.pipe';
import { GetInboxDto } from '@postmill-ai/nestjs-libraries/dtos/social-comments/get-inbox.dto';
import {
  CreateSavedReplyDto,
  UpdateSavedReplyDto,
} from '@postmill-ai/nestjs-libraries/dtos/social-comments/saved-reply.dto';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { Organization, User } from '@prisma/client';
import { isUUID } from 'class-validator';
import { OrgProviderConfigManager } from '@postmill-ai/nestjs-libraries/integrations/org-provider-config.manager';
import { SocialCommentsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.repository';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import dayjs from 'dayjs';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { BadBody, RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import {
  SocialProvider,
  SocialCommentDTO,
  ClientInformation,
} from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import { createHash } from 'crypto';
import { Post, Integration } from '@prisma/client';
import { DefaultsResolutionService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';

const CommentStatus = {
  NEEDS_REPLY: 'needs_reply',
  HANDLED: 'handled',
  IGNORED: 'ignored',
} as const;
type CommentStatus = (typeof CommentStatus)[keyof typeof CommentStatus];
export const VALID_COMMENT_STATUSES: readonly string[] = Object.values(CommentStatus);

export interface InboxFilterOptions {
  status?: string;
  assigneeId?: string;
  cursor?: string;
  cursorId?: string;
  unreadOnly?: boolean;
  // Multi-select: empty/absent = no filter; one or more ids = `where … { in: [...] }`.
  campaignIds?: string[];
  integrationIds?: string[];
  // Brand filter — joins through Post.brandId.
  brandIds?: string[];
  // Page size (1-50); absent → 50 (REST default). The MCP inbox tool threads a
  // smaller value so its nextCursor points at the last item it actually returns.
  limit?: number;
  sentiment?: 'positive' | 'neutral' | 'negative';
  priority?: 'high' | 'medium' | 'low';
  // Optional high-priority-first ordering for unresolved worklists.
  sortBy?: 'priority';
}

@Injectable()
export class SocialCommentsService {
  private readonly _logger = new Logger(SocialCommentsService.name);

  constructor(
    private _socialCommentsRepository: SocialCommentsRepository,
    private _postsService: PostsService,
    private _integrationManager: IntegrationManager,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService,
    private _orgProviderConfigManager: OrgProviderConfigManager,
    private _guardrails: GuardrailService,
    private _brands: BrandsService,
    @Optional()
    private _defaultsResolution?: DefaultsResolutionService,
    @Optional()
    private _aiModelProvider?: AIModelProvider,
  ) {}

  // The org's output guardrail is ALWAYS enforced on outward replies — enforcement
  // decided by the caller is not enforcement. It is a no-op for orgs with no output
  // chain. A block-mode chain throws GuardrailViolation → mapped to 422 so the HITL
  // card can show the reason instead of a raw 500 (3.1).
  private async _guardOutbound(
    message: string,
    org: Organization,
    user: User,
  ): Promise<string> {
    try {
      return await this._guardrails.checkOutput(message, {
        orgId: org.id,
        userId: user.id,
      });
    } catch (e) {
      if (e instanceof GuardrailViolation) {
        throw new UnprocessableEntityException(e.message);
      }
      throw e;
    }
  }

  // Optional idempotency for the two outward-dispatching reply routes. A client
  // (the agent HITL card, or any retry after an ambiguous timeout) sends the same
  // X-Idempotency-Key so a retry cannot double-dispatch an outward comment.
  //
  // Contract: the key is claimed with SET NX right before dispatch and RELEASED
  // if the dispatch throws — so a definite failure (provider error) is retryable,
  // while a *successful* dispatch keeps the key so an ambiguous
  // client-timeout-after-success still dedups. Guardrail validation runs BEFORE the
  // claim, so a blocked message never burns a slot. Best-effort throughout: a Redis
  // outage fails OPEN (proceeds without dedup), matching the shared
  // IdempotencyFactory. Absent key → always proceed (unchanged). (3.2)
  private async _withIdempotency<T>(
    orgId: string,
    key: string | undefined,
    dispatch: () => Promise<T>,
  ): Promise<T | { duplicate: true }> {
    if (!(await this._claimIdempotencyKey(orgId, key))) {
      return { duplicate: true };
    }
    try {
      return await dispatch();
    } catch (e) {
      // Dispatch failed → release the claim so a legitimate same-key retry can
      // re-attempt instead of getting a false "duplicate" success. (Residual: a DB
      // write failing right after a successful outward post could let one retry
      // re-post — inherent to receipt-time dedup; the shared response-replay
      // IdempotencyFactory is the fuller fix if this ever matters.)
      await this._releaseIdempotencyKey(orgId, key);
      throw e;
    }
  }

  private async _claimIdempotencyKey(
    orgId: string,
    key: string | undefined,
  ): Promise<boolean> {
    if (!key) return true;
    try {
      const res = await ioRedis.set(
        `idem:${orgId}:${key}`,
        '1',
        'EX',
        86400,
        'NX'
      );
      return res === 'OK';
    } catch (e) {
      // Redis outage → fail open (proceed without dedup), never fail the reply.
      return true;
    }
  }

  private async _releaseIdempotencyKey(
    orgId: string,
    key: string | undefined
  ) {
    if (!key) return;
    try {
      await ioRedis.del(`idem:${orgId}:${key}`);
    } catch {
      // best-effort — a stale key just expires at the 24h TTL
    }
  }

  /**
   * Parse and validate the raw inbox query DTO into the internal filter shape.
   * Moved from the controller so validation lives next to the repository contract.
   */
  parseInboxFilters(query: GetInboxDto): InboxFilterOptions {
    if (
      query.status &&
      !(VALID_COMMENT_STATUSES as readonly string[]).includes(query.status)
    ) {
      throw new BadRequestException(
        `Invalid status: ${query.status}. Must be one of: ${VALID_COMMENT_STATUSES.join(', ')}`
      );
    }

    if (query.assigneeId && !isCuid(query.assigneeId)) {
      throw new BadRequestException('Invalid assigneeId');
    }

    if (query.cursorId && !query.cursor) {
      throw new BadRequestException('cursorId requires cursor');
    }
    if (query.cursorId && !isUUID(query.cursorId)) {
      throw new BadRequestException('Invalid cursorId');
    }

    // integrationId/campaignId accept a single id or a comma-separated list
    // (multi-select filter). A lone value stays byte-for-byte compatible
    // (splits to a 1-element array).
    const campaignIds = query.campaignId
      ? query.campaignId
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    for (const id of campaignIds) {
      if (!isUUID(id)) throw new BadRequestException('Invalid campaignId');
    }

    const integrationIds = query.integrationId
      ? query.integrationId
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    for (const id of integrationIds) {
      if (!isCuid(id)) throw new BadRequestException('Invalid integrationId');
    }

    const brandIds = query.brandId
      ? query.brandId
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    for (const id of brandIds) {
      if (!isCuid(id)) throw new BadRequestException('Invalid brandId');
    }

    return {
      status: query.status,
      assigneeId: query.assigneeId,
      cursor: query.cursor,
      cursorId: query.cursorId,
      unreadOnly: query.unreadOnly,
      campaignIds,
      integrationIds,
      brandIds,
      limit: query.limit,
      sentiment: query.sentiment,
      priority: query.priority,
      sortBy: query.sortBy,
    };
  }

  // Guarded outward-dispatch wrappers used by the controller. The guardrail runs
  // deterministically before the idempotency claim, and idempotency wraps the
  // actual provider dispatch.
  async addComment(
    orgId: string,
    userId: string,
    postId: string,
    message: string,
    org: Organization,
    user: User,
    idempotencyKey?: string,
  ): Promise<SocialCommentDTO | { duplicate: true }> {
    const guarded = await this._guardOutbound(message, org, user);
    return this._withIdempotency(orgId, idempotencyKey, () =>
      this.replyToPost(orgId, userId, postId, guarded)
    );
  }

  async replyToCommentGuarded(
    orgId: string,
    userId: string,
    postId: string,
    commentId: string,
    message: string,
    org: Organization,
    user: User,
    idempotencyKey?: string,
  ): Promise<SocialCommentDTO | { duplicate: true }> {
    const guarded = await this._guardOutbound(message, org, user);
    return this._withIdempotency(orgId, idempotencyKey, () =>
      this.replyToComment(orgId, userId, postId, commentId, guarded)
    );
  }

  private async refreshTokenIfExpired(
    integration: { token: string; tokenExpiration?: Date | null; organizationId: string } & Integration,
    provider: SocialProvider
  ): Promise<{ token: string; integration: typeof integration }> {
    let token = integration.token;
    if (integration.tokenExpiration && dayjs(integration.tokenExpiration).isBefore(dayjs())) {
      const refreshed = await this._refreshIntegrationService.refresh(integration);
      if (!refreshed || !refreshed.accessToken) {
        await this._integrationService.disconnectChannel(integration.organizationId, integration);
        throw new BadRequestException('Token expired — please reconnect this channel');
      }
      token = refreshed.accessToken;
      if (provider.refreshWait) {
        await timer(10000);
      }
    }
    return { token, integration };
  }

  async getComments(orgId: string, userId: string, postId: string, cursor?: string, cursorId?: string) {
    if (cursorId && !cursor) throw new BadRequestException('cursorId requires cursor');
    if (cursorId && !isUUID(cursorId)) throw new BadRequestException('Invalid cursorId');

    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) throw new BadRequestException('Post not found');
    if (!post.releaseId || post.releaseId === 'missing') {
      return { comments: [], nextCursor: undefined, unreadCount: 0 };
    }

    const comments = await this._socialCommentsRepository.getComments(orgId, postId, cursor, 50, cursorId);
    const hasMore = comments.length > 50;
    const items = hasMore ? comments.slice(0, 50) : comments;
    const nextCursor = hasMore && items.length
      ? items[items.length - 1].platformCreatedAt.toISOString()
      : undefined;
    const nextCursorId = hasMore && items.length
      ? items[items.length - 1].id
      : undefined;
    const unreadCount = await this._socialCommentsRepository.getUnreadCount(userId, postId, orgId);

    return { comments: items, nextCursor, nextCursorId, unreadCount };
  }

  async replyToComment(orgId: string, userId: string, postId: string, commentId: string, message: string, retried = false): Promise<SocialCommentDTO> {
    const comment = await this._socialCommentsRepository.getCommentById(commentId, orgId);
    if (!comment || comment.postId !== postId) {
      throw new BadRequestException('Comment not found');
    }

    const post = await this._postsService.getPostById(postId, orgId);
    if (!post || !post.releaseId || post.releaseId === 'missing') {
      throw new BadRequestException('Post not found or missing release ID');
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (!provider?.replyToComment) {
      throw new BadRequestException('Comments not supported for this channel');
    }

    const { token } = await this.refreshTokenIfExpired(post.integration, provider);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      const result = await provider.replyToComment(
        post.integration.internalId,
        token,
        post.releaseId,
        comment.platformCommentId,
        message,
        post.integration,
        clientInformation,
        // The comment may live in a different chat from the post (Telegram
        // discussion groups), so let the provider route the reply from the
        // stored raw payload.
        { parentCommentRaw: comment.raw ?? undefined },
      );

      // Providers swallow API errors and return a fabricated DTO with an empty
      // platformCommentId. Don't persist that (it collides on the unique
      // (integrationId, platformCommentId) key) or report it as success.
      if (!result?.platformCommentId) {
        throw new BadRequestException('Failed to post reply — please try again');
      }

      await this._socialCommentsRepository.upsertComment({
        organizationId: orgId,
        postId,
        integrationId: comment.integrationId,
        platformCommentId: result.platformCommentId,
        parentPlatformCommentId: comment.platformCommentId,
        authorId: result.author.id,
        authorName: result.author.name,
        authorUsername: result.author.username,
        authorPicture: result.author.picture,
        content: result.content,
        likeCount: result.likeCount,
        replyCount: result.replyCount,
        likedByMe: result.likedByMe,
        isOwn: true,
        platformCreatedAt: result.createdAt ? new Date(result.createdAt) : undefined,
        raw: result.raw ? JSON.stringify(result.raw) : undefined,
      });

      return result;
    } catch (err: unknown) {
      if (err instanceof RefreshToken && !retried) {
        return this.replyToComment(orgId, userId, postId, commentId, message, true);
      }
      throw err;
    }
  }

  async likeComment(orgId: string, userId: string, postId: string, commentId: string, like: boolean, retried = false): Promise<{ liked: boolean; likeCount?: number }> {
    const comment = await this._socialCommentsRepository.getCommentById(commentId, orgId);
    if (!comment || comment.postId !== postId) {
      throw new BadRequestException('Comment not found');
    }

    const post = await this._postsService.getPostById(postId, orgId);
    if (!post || !post.releaseId || post.releaseId === 'missing') {
      throw new BadRequestException('Post not found or missing release ID');
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (!provider?.likeComment) {
      throw new BadRequestException('Comments not supported for this channel');
    }

    const { token } = await this.refreshTokenIfExpired(post.integration, provider);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      const result = await provider.likeComment(
        post.integration.internalId,
        token,
        post.releaseId,
        comment.platformCommentId,
        like,
        post.integration,
        clientInformation,
      );

      await this._socialCommentsRepository.upsertComment({
        organizationId: orgId,
        postId,
        integrationId: comment.integrationId,
        platformCommentId: comment.platformCommentId,
        authorId: comment.authorId,
        authorName: comment.authorName,
        authorUsername: comment.authorUsername ?? undefined,
        authorPicture: comment.authorPicture ?? undefined,
        content: comment.content,
        likeCount: result.likeCount ?? comment.likeCount,
        likedByMe: result.liked,
        platformCreatedAt: comment.platformCreatedAt,
      });

      return result;
    } catch (err: unknown) {
      if (err instanceof RefreshToken && !retried) {
        return this.likeComment(orgId, userId, postId, commentId, like, true);
      }
      throw err;
    }
  }

  async markAsRead(orgId: string, userId: string, postId: string) {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) {
      throw new BadRequestException('Post not found');
    }

    return this._socialCommentsRepository.upsertReadState(userId, postId, new Date());
  }

  async getUnreadCount(orgId: string, userId: string, postId: string) {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) {
      throw new BadRequestException('Post not found');
    }

    return {
      unreadCount: await this._socialCommentsRepository.getUnreadCount(userId, postId, orgId),
    };
  }

  async updateCommentStatus(
    orgId: string,
    userId: string,
    postId: string,
    commentId: string,
    status: string,
  ) {
    if (!status || !VALID_COMMENT_STATUSES.includes(status)) {
      throw new BadRequestException('Invalid comment status');
    }

    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) throw new BadRequestException('Post not found');

    const comment = await this._socialCommentsRepository.getCommentById(commentId, orgId);
    if (!comment || comment.postId !== postId) {
      throw new BadRequestException('Comment not found');
    }

    return this._socialCommentsRepository.updateCommentStatus(
      commentId,
      orgId,
      status,
      userId,
    );
  }

  async assignComment(
    orgId: string,
    userId: string,
    postId: string,
    commentId: string,
    assigneeId: string | null,
  ) {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) throw new BadRequestException('Post not found');

    const comment = await this._socialCommentsRepository.getCommentById(commentId, orgId);
    if (!comment || comment.postId !== postId) {
      throw new BadRequestException('Comment not found');
    }

    if (assigneeId) {
      const isMember = await this._socialCommentsRepository.isOrganizationMember(
        assigneeId,
        orgId,
      );
      if (!isMember) {
        throw new BadRequestException('Assignee must be a member of this organization');
      }
    }

    return this._socialCommentsRepository.assignComment(commentId, orgId, assigneeId);
  }

  async syncComments(orgId: string, post: Post & { integration: Integration }) {
    if (!post.releaseId || post.releaseId === 'missing') return;

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (
      (!provider?.fetchComments && !provider?.fetchCommentUpdates) ||
      provider.commentsCapabilities?.read === false
    ) {
      return;
    }

    let token = post.integration.token;
    if (
      post.integration.tokenExpiration &&
      dayjs(post.integration.tokenExpiration).isBefore(dayjs())
    ) {
      try {
        const refreshed = await this._refreshIntegrationService.refresh(post.integration);
        if (!refreshed || !refreshed.accessToken) {
          await this._integrationService.disconnectChannel(orgId, post.integration);
          return;
        }
        token = refreshed.accessToken;
        if (provider.refreshWait) {
          await timer(10000);
        }
      } catch {
        return;
      }
    }

    let cursor: string | undefined;
    let hasMore = true;
    let attempts = 0;
    const MAX_PAGES = 5;
    const syncedIds = new Set<string>();
    // Whether we fetched the post's full comment set. A truncated (MAX_PAGES) or
    // errored sweep leaves syncedIds partial and must NOT drive deletions.
    let fullySynced = true;

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    // Queue-backed sources (Telegram getUpdates) are bot-wide: reading them per
    // post acknowledges updates for every other post the first time one post
    // syncs. Drain once, persist every reply against its own post, then advance
    // the platform cursor. Reconciliation never runs for these sources.
    if (provider.fetchCommentUpdates) {
      await this._syncQueuedComments(
        orgId,
        post,
        provider,
        token,
        clientInformation
      );
      return;
    }

    while (hasMore && attempts < MAX_PAGES) {
      attempts++;
      try {
        const result = await provider.fetchComments(
          post.integration.internalId,
          token,
          post.releaseId,
          cursor,
          post.integration,
          clientInformation,
        );

        const comments = result.comments ?? [];

        if (!comments.length) {
          hasMore = false;
          continue;
        }

        for (const comment of comments) {
          syncedIds.add(comment.platformCommentId);
          await this._socialCommentsRepository.upsertComment({
            organizationId: orgId,
            postId: post.id,
            integrationId: post.integrationId,
            platformCommentId: comment.platformCommentId,
            parentPlatformCommentId: comment.parentPlatformCommentId,
            authorId: comment.author.id,
            authorName: comment.author.name,
            authorUsername: comment.author.username,
            authorPicture: comment.author.picture,
            content: comment.content,
            likeCount: comment.likeCount,
            replyCount: comment.replyCount,
            likedByMe: comment.likedByMe,
            platformCreatedAt: comment.createdAt ? new Date(comment.createdAt) : undefined,
            raw: comment.raw ? JSON.stringify(comment.raw) : undefined,
          });

          try {
            await this._webhooksService.dispatchEvent(orgId, 'comment.new', {
              postId: post.id,
              commentId: comment.platformCommentId,
              content: comment.content,
              authorName: comment.author.name,
              integrationId: post.integrationId,
            });
          } catch {
            // best-effort webhook dispatch
          }
        }

        cursor = result.nextCursor;
        if (!cursor) hasMore = false;
      } catch (err: unknown) {
        fullySynced = false;
        const detail = err instanceof RefreshToken || err instanceof BadBody
          ? err.message
          : undefined;
        this._logger.warn('Comment fetch failed; stored comments were not reconciled', {
          organizationId: orgId,
          integrationId: post.integration.id,
          providerIdentifier: post.integration.providerIdentifier,
          postId: post.id,
          errorName: err instanceof Error ? err.name : 'UnknownError',
          ...(detail ? { detail } : {}),
        });
        if (err instanceof RefreshToken) {
          break;
        }
        hasMore = false;
      }
    }

    // Exited with pages remaining → truncated, partial set.
    if (hasMore) fullySynced = false;

    // Reconcile on-platform deletions only when we have the authoritative full
    // set; otherwise we'd soft-delete comments we simply didn't page to. Queue
    // sources (Telegram) opt out entirely: an empty queue is not an empty list.
    if (fullySynced && provider.commentsCapabilities?.reconcileDeletions !== false) {
      const existing = await this._socialCommentsRepository.getActiveCommentIds(post.id, orgId);
      const toDelete = existing
        .filter((c) => !syncedIds.has(c.platformCommentId))
        .map((c) => c.id);
      await this._socialCommentsRepository.softDeleteCommentsByIds(toDelete, orgId);
    }

    const count = await this._socialCommentsRepository.countComments(post.id, orgId);
    await this._postsService.updateCommentCount(post.id, count, orgId);
  }

  /**
   * Durable cursor for a bot-wide comment queue. Keyed by the bot credential
   * (not the channel/integration) so every channel sharing one bot uses the same
   * offset; hashed so the secret never lands in Redis/logs. Under the platform
   * app every org shares one bot (and therefore one cursor), which is why a
   * drain dispatches comments across organizations — see `_syncQueuedComments`.
   */
  private _commentUpdateCursorKey(
    post: Post & { integration: Integration },
    clientInformation?: ClientInformation
  ): string {
    const botIdentity =
      clientInformation?.client_id ||
      clientInformation?.token ||
      post.integration.providerConfigId ||
      post.integration.id;
    const digest = createHash('sha256')
      .update(botIdentity)
      .digest('hex')
      .slice(0, 32);
    return `comments:update-cursor:${post.integration.providerIdentifier}:${digest}`;
  }

  // The chat a comment's message lives in, read from its stored raw payload
  // (`raw.chat.id`). This can differ from the chat an update was dispatched
  // under: a linked discussion-group comment is stored from the group's copy
  // but dispatched as the channel post it replies to. Fall back to the
  // dispatched chat for payloads that carry no chat.
  private _queuedCommentChatId(
    comment: SocialCommentDTO,
    fallbackChatId: string
  ): string {
    let raw = comment.raw;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        raw = undefined;
      }
    }
    const chatId =
      raw && typeof raw === 'object' ? raw.chat?.id : undefined;
    return chatId === undefined || chatId === null
      ? fallbackChatId
      : String(chatId);
  }

  private async _syncQueuedComments(
    orgId: string,
    post: Post & { integration: Integration },
    provider: SocialProvider,
    token: string,
    clientInformation?: ClientInformation
  ): Promise<void> {
    const cursorKey = this._commentUpdateCursorKey(post, clientInformation);

    let cursor: string | undefined;
    try {
      cursor = (await ioRedis.get(cursorKey)) ?? undefined;
    } catch {
      // A missing cursor only means Telegram replays its pending queue; the
      // upserts below are idempotent.
      cursor = undefined;
    }

    let result: Awaited<ReturnType<NonNullable<SocialProvider['fetchCommentUpdates']>>>;
    try {
      result = await provider.fetchCommentUpdates!(
        post.integration.internalId,
        token,
        post.integration,
        cursor,
        clientInformation
      );
    } catch (err: unknown) {
      const detail =
        err instanceof RefreshToken || err instanceof BadBody
          ? err.message
          : undefined;
      this._logger.warn('Comment update drain failed; stored comments were not reconciled', {
        organizationId: orgId,
        integrationId: post.integration.id,
        providerIdentifier: post.integration.providerIdentifier,
        postId: post.id,
        errorName: err instanceof Error ? err.name : 'UnknownError',
        ...(detail ? { detail } : {}),
      });
      return;
    }

    const updates = result.updates ?? [];
    // Message ids are only unique within a chat, and one bot can be shared by
    // many channels — including channels in other organizations. Resolve every
    // (chat, replied-to message) pair among *Telegram* integrations only, then
    // write each comment to its own post's organization.
    const chatIds = [...new Set(updates.map((u) => u.chatPlatformId).filter(Boolean))];
    // Either post release ids (top-level replies) or comment ids (nested
    // replies); the post lookup returns only the former.
    const repliedToIds = [...new Set(updates.map((u) => u.postPlatformId))];
    const targetPosts = await this._socialCommentsRepository.getPostsByCommentQueueTargets(
      post.integration.providerIdentifier,
      chatIds,
      repliedToIds
    );

    const targetKey = (chatId: string, releaseId: string) =>
      `${chatId}\u0000${releaseId}`;
    const targets = new Map<
      string,
      {
        id: string;
        organizationId: string;
        integrationId: string | null;
      }
    >();
    for (const target of targetPosts) {
      if (target.releaseId && target.integration?.token) {
        targets.set(targetKey(target.integration.token, target.releaseId), {
          id: target.id,
          organizationId: target.organizationId,
          integrationId: target.integrationId ?? null,
        });
      }
    }

    // A nested reply targets another comment, not the post. Resolve the stored
    // parent by (chat, platform comment id) so the reply can be stored as its
    // child instead of being dropped; `commentTargets` also carries comments
    // stored earlier in this same drain, because the parent may not be in the
    // database yet (Telegram delivers the queue oldest first).
    const unmatched = updates.filter(
      (u) => !targets.has(targetKey(u.chatPlatformId, u.postPlatformId))
    );
    const parentCommentIds = [
      ...new Set(unmatched.map((u) => u.postPlatformId).filter(Boolean)),
    ];
    const storedParents =
      await this._socialCommentsRepository.getCommentsByCommentQueueReplyTargets(
        post.integration.providerIdentifier,
        chatIds,
        parentCommentIds
      );
    const commentTargets = new Map<
      string,
      {
        postId: string;
        organizationId: string;
        integrationId: string | null;
      }
    >();
    for (const parent of storedParents) {
      commentTargets.set(
        targetKey(parent.chatPlatformId, parent.platformCommentId),
        {
          postId: parent.postId,
          organizationId: parent.organizationId,
          integrationId: parent.integrationId ?? null,
        }
      );
    }

    const affectedPosts = new Map<
      string,
      { postId: string; organizationId: string }
    >();
    for (const update of updates) {
      const comment = update.comment;
      let target = targets.get(
        targetKey(update.chatPlatformId, update.postPlatformId)
      );
      let parentPlatformCommentId = comment.parentPlatformCommentId;
      if (!target) {
        const parent = commentTargets.get(
          targetKey(update.chatPlatformId, update.postPlatformId)
        );
        if (!parent) {
          // Not a Postmill post or stored comment in that chat — deliberately
          // dropped, since the update carries no Postmill data. Every update we
          // can place is persisted before the cursor below acknowledges it.
          continue;
        }
        target = {
          id: parent.postId,
          organizationId: parent.organizationId,
          integrationId: parent.integrationId,
        };
        parentPlatformCommentId = update.postPlatformId;
      }

      const integrationId =
        target.integrationId ?? post.integrationId ?? post.integration.id;
      await this._socialCommentsRepository.upsertComment({
        organizationId: target.organizationId,
        postId: target.id,
        integrationId,
        platformCommentId: comment.platformCommentId,
        parentPlatformCommentId,
        authorId: comment.author.id,
        authorName: comment.author.name,
        authorUsername: comment.author.username,
        authorPicture: comment.author.picture,
        content: comment.content,
        likeCount: comment.likeCount,
        replyCount: comment.replyCount,
        likedByMe: comment.likedByMe,
        platformCreatedAt: comment.createdAt
          ? new Date(comment.createdAt)
          : undefined,
        raw: comment.raw ? JSON.stringify(comment.raw) : undefined,
      });
      // Key the same-drain parent by the chat its message actually lives in.
      // A linked discussion-group comment is dispatched under the channel post
      // it replies to, but the comment's own message (and every reply to it)
      // belongs to the group chat; keying by the dispatched chat would file the
      // group message id under the channel and lose the nested reply.
      commentTargets.set(
        targetKey(
          this._queuedCommentChatId(comment, update.chatPlatformId),
          comment.platformCommentId
        ),
        {
          postId: target.id,
          organizationId: target.organizationId,
          integrationId,
        }
      );
      affectedPosts.set(target.id, {
        postId: target.id,
        organizationId: target.organizationId,
      });

      try {
        await this._webhooksService.dispatchEvent(
          target.organizationId,
          'comment.new',
          {
            postId: target.id,
            commentId: comment.platformCommentId,
            content: comment.content,
            authorName: comment.author.name,
            integrationId,
          }
        );
      } catch {
        // best-effort webhook dispatch
      }
    }

    // Persisted before acknowledging: storing the cursor is what confirms this
    // batch to Telegram on the next read. A failure here only replays the batch.
    if (result.nextCursor) {
      try {
        await ioRedis.set(cursorKey, result.nextCursor, 'EX', 60 * 60 * 24 * 30);
      } catch {
        // Cursor persistence is best-effort; the next drain replays idempotently.
      }
    }

    for (const affected of affectedPosts.values()) {
      const count = await this._socialCommentsRepository.countComments(
        affected.postId,
        affected.organizationId
      );
      await this._postsService.updateCommentCount(
        affected.postId,
        count,
        affected.organizationId
      );
    }
  }

  private readonly _classificationSchema = z.object({
    comments: z.array(
      z.object({
        platformCommentId: z.string(),
        sentiment: z.enum(['positive', 'neutral', 'negative']),
        priority: z.enum(['high', 'medium', 'low']),
        confidence: z.number().min(0).max(1),
      })
    ),
  });

  /**
   * Classify unclassified, non-own comments on a post using the org's configured
   * low-reasoning AI default. The whole operation is best-effort: any failure is
   * logged and swallowed so sync can never fail because of classification.
   *
   * Idempotency comes from selecting only rows where sentiment IS NULL; a retry
   * will simply skip already-classified comments.
   */
  async classifyPostComments(orgId: string, post: Post & { integration: Integration }): Promise<void> {
    if (!this._defaultsResolution || !this._aiModelProvider) {
      return;
    }

    try {
      const resolved = await this._defaultsResolution.resolve('ai', 'low-reasoning', orgId);
      if (!resolved || !resolved.model) {
        return;
      }

      const candidates = await this._socialCommentsRepository.getUnclassifiedComments(
        orgId,
        post.id,
        100,
      );
      if (!candidates.length) {
        return;
      }

      const batches = this._buildClassificationBatches(candidates);
      const allResults: Array<{ id: string; sentiment: string; priority: string; sentimentConfidence: number }> = [];

      for (const batch of batches) {
        const result = await this._classifyBatch(orgId, resolved, post, batch);
        if (result) {
          for (const r of result) {
            const match = candidates.find((c) => c.platformCommentId === r.platformCommentId);
            if (match) {
              allResults.push({
                id: match.id,
                sentiment: r.sentiment,
                priority: r.priority,
                sentimentConfidence: r.confidence,
              });
            }
          }
        }
      }

      if (allResults.length) {
        await this._socialCommentsRepository.updateSentimentForIds(orgId, allResults);
      }
    } catch (err: unknown) {
      // Classification must never break sync.
      const message = err instanceof Error ? err.message : String(err);
      this._logger.warn(`classifyPostComments failed for post ${post.id}: ${message}`);
    }
  }

  private _buildClassificationBatches(
    comments: Array<{ id: string; platformCommentId: string; content: string }>,
    maxBatchSize = 25,
    maxCharsPerComment = 1000,
    maxCumulativeChars = 28000,
  ): Array<Array<{ id: string; platformCommentId: string; content: string }>> {
    const batches: Array<Array<{ id: string; platformCommentId: string; content: string }>> = [];
    let current: Array<{ id: string; platformCommentId: string; content: string }> = [];
    let currentChars = 0;

    for (const comment of comments) {
      const truncated = comment.content.slice(0, maxCharsPerComment);
      const commentChars = truncated.length;

      if (
        current.length >= maxBatchSize ||
        (currentChars + commentChars > maxCumulativeChars && current.length > 0)
      ) {
        batches.push(current);
        current = [];
        currentChars = 0;
      }

      current.push({ ...comment, content: truncated });
      currentChars += commentChars;
    }

    if (current.length) {
      batches.push(current);
    }

    return batches;
  }

  private async _classifyBatch(
    orgId: string,
    resolved: {
      providerId: string;
      version: string;
      model?: string;
    },
    post: Post & { integration: Integration },
    batch: Array<{ platformCommentId: string; content: string }>,
  ): Promise<Array<{ platformCommentId: string; sentiment: string; priority: string; confidence: number }> | null> {
    const prompt = this._buildClassificationPrompt(post, batch);

    const result = await this._aiModelProvider!.generateObjectWithModel(
      orgId,
      resolved.providerId,
      resolved.version,
      resolved.model,
      {
        system: `You are a comment triage assistant. Classify each comment for sentiment and priority.

Sentiment: positive, neutral, or negative.
Priority rubric:
- high: negative sentiment, question, complaint, urgency, or escalation signal
- medium: neutral engagement that still needs attention
- low: simple positive feedback that needs no action

Return valid JSON matching the requested schema.`,
        prompt,
        schema: this._classificationSchema,
      },
    );

    const parsed = this._classificationSchema.safeParse(result);
    if (!parsed.success) {
      return null;
    }

    return parsed.data.comments.map((c) => ({
      platformCommentId: c.platformCommentId,
      sentiment: c.sentiment,
      priority: c.priority,
      confidence: c.confidence,
    }));
  }

  private _buildClassificationPrompt(
    post: Post,
    batch: Array<{ platformCommentId: string; content: string }>,
  ): string {
    const postPreview = post.content?.slice(0, 500) ?? '';
    const commentsJson = JSON.stringify(
      batch.map((c) => ({
        platformCommentId: c.platformCommentId,
        content: c.content,
      }))
    );

    return `Post content:\n${postPreview}\n\nClassify the following comments:\n${commentsJson}`;
  }

  async syncInbox(orgId: string): Promise<{ synced: boolean; timestamp: string }> {
    await this._orgProviderConfigManager.ensureFresh(orgId);
    const since = dayjs().subtract(30, 'day').startOf('day').toDate();

    let cursor: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const posts = await this._socialCommentsRepository.getPublishedPostsForSync(
        orgId,
        since,
        cursor,
      );

      const syncable = posts.filter(
        (post) => post.releaseId && post.releaseId !== 'missing',
      );
      // Bounded concurrency (5) instead of serial — provider rate limits cap the width.
      await mapWithConcurrency(syncable, 5, async (post) => {
        try {
          await this.syncComments(orgId, post);
        } catch {
          // individual post sync errors are non-fatal
        }
      });

      hasMore = posts.length === 50;
      if (hasMore) {
        cursor = posts[posts.length - 1].id;
      }
    }

    return { synced: true, timestamp: new Date().toISOString() };
  }

  async getInbox(orgId: string, userId: string, filters: InboxFilterOptions) {
    const [inbox, aiSuggestionsEnabled] = await Promise.all([
      this._socialCommentsRepository.getInbox(orgId, userId, filters),
      this.areAiReplySuggestionsAvailable(orgId),
    ]);
    return {
      ...inbox,
      aiSuggestionsEnabled,
      comments: inbox.comments.map((comment) => ({
        ...comment,
        post: comment.post?.integration
          ? {
              ...comment.post,
              integration: {
                ...comment.post.integration,
                providerName: this._integrationManager.getSocialProviderName(
                  comment.post.integration.providerIdentifier
                ),
              },
            }
          : comment.post,
      })),
    };
  }

  /**
   * Whether the inbox may offer "Draft with AI". Hiding the action when the org
   * has no usable AI provider is the contract — an error toast after clicking is
   * not. Resolution is read-only and best-effort: any lookup failure means off.
   */
  async areAiReplySuggestionsAvailable(orgId: string): Promise<boolean> {
    if (!this._defaultsResolution) return false;
    try {
      const resolved = await this._defaultsResolution.resolve(
        'ai',
        'high-reasoning',
        orgId,
      );
      return !!resolved;
    } catch {
      return false;
    }
  }

  // ── Comment-sweep passthroughs (used by CommentsActivity, D1) ──

  getPublishedPostsForSync(orgId: string, since: Date, cursor?: string) {
    return this._socialCommentsRepository.getPublishedPostsForSync(
      orgId,
      since,
      cursor,
    );
  }

  getPostsWithRecentComments(orgId: string, since: Date, take = 50) {
    return this._socialCommentsRepository.getPostsWithRecentComments(
      orgId,
      since,
      take,
    );
  }

  findCommentsToPrune(orgId: string, cutoff: Date, take = 1000) {
    return this._socialCommentsRepository.findCommentsToPrune(orgId, cutoff, take);
  }

  softDeleteCommentsByIds(ids: string[], orgId: string) {
    return this._socialCommentsRepository.softDeleteCommentsByIds(ids, orgId);
  }

  getPostsForCommentDigest(orgId: string, cutoff: Date, take = 10) {
    return this._socialCommentsRepository.getPostsForCommentDigest(
      orgId,
      cutoff,
      take,
    );
  }

  // Count of synced comments across all posts in a campaign — backs the campaign
  // dashboard's "Comments" KPI (distinct from the platform-reported lastComments sum).
  async countCampaignComments(orgId: string, campaignId: string): Promise<number> {
    return this._socialCommentsRepository.countByCampaign(orgId, campaignId);
  }

  async bulkMarkRead(commentIds: string[], orgId: string, userId?: string) {
    return this._socialCommentsRepository.bulkMarkRead(
      commentIds,
      orgId,
      userId,
    );
  }

  // ── Saved replies ──────────────────────────────────────────────────────────

  async getSavedReplies(orgId: string, brandId?: string) {
    if (brandId) await this._assertBrandInOrg(orgId, brandId);
    return this._socialCommentsRepository.getSavedReplies(orgId, brandId);
  }

  async createSavedReply(
    orgId: string,
    userId: string,
    data: CreateSavedReplyDto,
  ) {
    if (data.brandId) await this._assertBrandInOrg(orgId, data.brandId);
    return this._socialCommentsRepository.createSavedReply(orgId, userId, data);
  }

  async updateSavedReply(
    orgId: string,
    id: string,
    data: UpdateSavedReplyDto,
  ) {
    const existing = await this._socialCommentsRepository.getSavedReply(
      id,
      orgId,
    );
    if (!existing) throw new BadRequestException('Saved reply not found');
    if (data.brandId) await this._assertBrandInOrg(orgId, data.brandId);
    return this._socialCommentsRepository.updateSavedReply(id, orgId, data);
  }

  async deleteSavedReply(orgId: string, id: string) {
    const existing = await this._socialCommentsRepository.getSavedReply(
      id,
      orgId,
    );
    if (!existing) throw new BadRequestException('Saved reply not found');
    return this._socialCommentsRepository.deleteSavedReply(id, orgId);
  }

  async useSavedReply(orgId: string, id: string) {
    const existing = await this._socialCommentsRepository.getSavedReply(
      id,
      orgId,
    );
    if (!existing) throw new BadRequestException('Saved reply not found');
    return this._socialCommentsRepository.incrementSavedReplyUsage(id, orgId);
  }

  private async _assertBrandInOrg(orgId: string, brandId: string) {
    const brand = await this._brands.getBrand(orgId, brandId);
    if (!brand) throw new BadRequestException('Brand not found');
  }

  async getInboxUnreadCount(orgId: string) {
    const count = await this._socialCommentsRepository.getInboxUnreadCount(orgId);
    return { unreadCount: count };
  }

  async replyToPost(orgId: string, userId: string, postId: string, message: string, retried = false): Promise<SocialCommentDTO> {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post || !post.releaseId || post.releaseId === 'missing') {
      throw new BadRequestException('Post not found or missing release ID');
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (!provider?.replyToComment) {
      throw new BadRequestException('Comments not supported for this channel');
    }

    const { token } = await this.refreshTokenIfExpired(post.integration, provider);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      const result = await provider.replyToComment(
        post.integration.internalId,
        token,
        post.releaseId,
        post.releaseId,
        message,
        post.integration,
        clientInformation,
      );

      // See replyToComment: a fabricated empty-id DTO means the provider call
      // failed; surface it rather than persisting a bogus comment.
      if (!result?.platformCommentId) {
        throw new BadRequestException('Failed to post reply — please try again');
      }

      await this._socialCommentsRepository.upsertComment({
        organizationId: orgId,
        postId,
        integrationId: post.integrationId,
        platformCommentId: result.platformCommentId,
        parentPlatformCommentId: undefined,
        authorId: result.author.id,
        authorName: result.author.name,
        authorUsername: result.author.username,
        authorPicture: result.author.picture,
        content: result.content,
        likeCount: result.likeCount,
        replyCount: result.replyCount,
        likedByMe: result.likedByMe,
        isOwn: true,
        platformCreatedAt: result.createdAt ? new Date(result.createdAt) : undefined,
        raw: result.raw ? JSON.stringify(result.raw) : undefined,
      });

      try {
        await this._webhooksService.dispatchEvent(orgId, 'comment.reply', {
          postId,
          commentId: result.platformCommentId,
          content: result.content,
          authorName: result.author.name,
        });
      } catch {
        // best-effort webhook dispatch
      }

      return result;
    } catch (err: unknown) {
      if (err instanceof RefreshToken && !retried) {
        return this.replyToPost(orgId, userId, postId, message, true);
      }
      throw err;
    }
  }
}
