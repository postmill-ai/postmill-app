import {
  BadRequestException,
  ConflictException,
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
import {
  acquireLockWithOwner,
  releaseLock,
} from '@postmill-ai/nestjs-libraries/redis/redis-lock';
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
import { getCommentRetentionCutoff } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.retention';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import dayjs from 'dayjs';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { BadBody, NotEnoughScopes, RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import {
  ClientInformation,
  SocialProvider,
  SocialCommentDTO,
  SocialCommentUpdate,
} from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  redactError,
  SocialCommentAmbiguousError,
  SocialCommentPartialError,
  SocialRateLimitError,
  splitReleaseIds,
} from '@postmill-ai/provider-kernel';
import { createHash } from 'crypto';
import { Post, Integration, SocialComment } from '@prisma/client';
import { DefaultsResolutionService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import {
  isLegacyLinkedinCommentId,
  LEGACY_LINKEDIN_COMMENT_LIKE_ERROR,
} from '@postmill-ai/provider-kernel/domains/social-legacy-comments';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';

const CommentStatus = {
  NEEDS_REPLY: 'needs_reply',
  HANDLED: 'handled',
  IGNORED: 'ignored',
} as const;
type CommentStatus = (typeof CommentStatus)[keyof typeof CommentStatus];
export const VALID_COMMENT_STATUSES: readonly string[] = Object.values(CommentStatus);

// Stable machine-readable code for "this channel can't reply to comments".
// The approval cards in the agent UI map it to a translated message instead of
// surfacing the server's English text (KAN-925).
export const COMMENT_REPLY_UNSUPPORTED_CODE = 'comment_reply_unsupported';

// A provider rejected the access token before any reply write, and the forced
// refresh after that rejection failed. It is a typed 400 so the reply
// idempotency layer recognizes it as a definite pre-dispatch failure and
// releases the key for a same-key retry after reconnecting.
export class ChannelReconnectRequiredException extends BadRequestException {
  constructor(
    message = 'Token expired — please reconnect this channel'
  ) {
    super(message);
    this.name = 'ChannelReconnectRequiredException';
  }
}

// A provider result without a platform id cannot prove the outward reply was
// not created. Tell the person to check the channel before retrying instead of
// inviting a retry that could publish a duplicate.
const UNCONFIRMED_REPLY_MESSAGE =
  'The channel did not confirm whether the reply was posted. Check the post before trying again to avoid posting a duplicate.';

// A bot-wide update queue has one consumer cluster-wide: polling and storing
// the cursor is wrapped in a short distributed lease so two replicas cannot
// read and persist the same getUpdates batch. Long enough to cover five pages
// plus the database writes for a full batch; crashes release it by expiry.
const QUEUED_COMMENT_LEASE_TTL_SECONDS = 300;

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
    @Optional()
    private _channelEgressService?: ChannelEgressService,
    @Optional()
    private _rolesService?: RolesService,
  ) {}

  // Inbox replies (and the token refresh they can trigger) are channel egress,
  // so they must use the channel VPN exactly like publishing does.
  private _runWithChannelEgress<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration, operation)
      : operation();
  }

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

  private _tryParseJson(value: string | null | undefined): any {
    if (!value) return undefined;
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  // Discord is addressed by guild (`internalId`) everywhere else, but its
  // comment endpoints need a channel id. Prefer the channel the comment itself
  // lives in (thread comments carry `channel_id`), then the post's target
  // channel, and only then fall back to the integration id. Every other
  // provider keeps using `integration.internalId`.
  private _commentTargetId(
    post: Post & { integration: Integration },
    comment?: { raw?: string | null },
  ): string {
    if (post.integration.providerIdentifier !== 'discord') {
      return post.integration.internalId;
    }

    const rawChannelId = this._tryParseJson(comment?.raw)?.channel_id;
    if (typeof rawChannelId === 'string' && rawChannelId) {
      return rawChannelId;
    }

    const settingsChannel = this._tryParseJson(post.settings)?.channel;
    if (typeof settingsChannel === 'string' && settingsChannel) {
      return settingsChannel;
    }

    return post.integration.internalId;
  }

  // Optional idempotency for the two outward-dispatching reply routes. A client
  // (the agent HITL card, or any retry after an ambiguous timeout) sends the same
  // X-Idempotency-Key so a retry cannot double-dispatch an outward comment.
  //
  // Contract: the key is claimed with SET NX right before dispatch, storing the
  // request fingerprint alongside a `pending`/`completed` state. Reusing a key
  // for a different route, post, parent comment, or message is a 409 conflict;
  // only an exact fingerprint match may replay the stored receipt. The claim is
  // RELEASED only when a failure is proven to have happened before the outward
  // write (pre-dispatch validation/auth/rate-limit, or a definite provider 4xx
  // rejection), so those remain retryable. Once the provider write succeeds the
  // key is kept even if subsequent local persistence throws — the outward reply
  // already exists, so a same-key retry must replay the stored receipt instead of
  // publishing a duplicate. When an adapter reports an ambiguous write
  // (`SocialCommentAmbiguousError`) the claim is also kept and the original
  // check-before-retrying guidance is stored so a retry gets the same response
  // without dispatching a second public comment. The receipt is written right
  // after dispatch and upgrades the claim record to the serialized result; if
  // that write itself fails the pending record still blocks a second dispatch.
  // Guardrail validation runs BEFORE the claim, so a blocked message never burns
  // a slot. Best-effort throughout: a Redis outage fails OPEN (proceeds without
  // dedup), matching the shared IdempotencyFactory. Absent key → always proceed
  // (unchanged). (3.2)
  private _idempotencyFingerprint(
    route: 'add-comment' | 'reply-to-comment',
    postId: string,
    message: string,
    commentId?: string,
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          route,
          postId,
          commentId: commentId ?? null,
          message,
        })
      )
      .digest('hex');
  }
  private async _withIdempotency<T>(
    orgId: string,
    key: string | undefined,
    fingerprint: string,
    dispatch: (
      onOutboundWritten: (
        result: T,
        meta?: { results?: T[]; partialError?: string }
      ) => Promise<void>,
      onOutboundDispatch: () => void
    ) => Promise<T>,
  ): Promise<T | { duplicate: true }> {
    if (!(await this._claimIdempotencyKey(orgId, key, fingerprint))) {
      const record = await this._readIdempotencyRecord<T>(orgId, key);
      if (!record) {
        return { duplicate: true };
      }
      if (record.fingerprint !== fingerprint) {
        throw new ConflictException(
          'This idempotency key was already used for a different request'
        );
      }
      // An ambiguous write keeps the claim and replays the original
      // check-before-retrying guidance instead of issuing a second comment.
      if (record.ambiguousError) {
        throw new SocialCommentAmbiguousError(
          record.ambiguousError.identifier,
          record.ambiguousError.message,
          record.ambiguousError.status
        );
      }
      if (record.status !== 'completed' || record.result === undefined) {
        // Same operation is still in flight; don't dispatch it a second time.
        return { duplicate: true };
      }
      // A retry after the outward write succeeded gets the original response
      // instead of a bare `duplicate` so the client can resolve its card.
      // A partial fan-out/failed persistence receipt must keep surfacing the
      // partial failure rather than pretending the retry completed cleanly.
      if (record.partialError) {
        throw new UnprocessableEntityException(record.partialError);
      }
      return record.result;
    }
    let outboundWritten = false;
    let dispatchStarted = false;
    const onOutboundDispatch = () => {
      dispatchStarted = true;
    };
    const onOutboundWritten = async (
      result: T,
      meta?: { results?: T[]; partialError?: string }
    ) => {
      outboundWritten = true;
      await this._recordIdempotencyReceipt(
        orgId,
        key,
        fingerprint,
        result,
        meta
      );
    };
    try {
      return await dispatch(onOutboundWritten, onOutboundDispatch);
    } catch (e) {
      if (outboundWritten) {
        throw e;
      }
      const ambiguous = this._asAmbiguousCommentError(e);
      if (ambiguous) {
        await this._recordIdempotencyAmbiguous(
          orgId,
          key,
          fingerprint,
          ambiguous
        );
        throw ambiguous;
      }
      // Release only for failures proven to be before the provider write.
      // Anything else after dispatch started may already have created a public
      // comment, so keep the claim to block a duplicate retry.
      if (!dispatchStarted || this._isDefinitePreDispatchFailure(e)) {
        await this._releaseIdempotencyKey(orgId, key);
      }
      throw e;
    }
  }

  // Adapters that report a lost/malformed response carry a distinct
  // check-before-retrying message. Keep recognizing those messages on older
  // BadBodyError/generic errors so an un-upgraded provider still cannot cause a
  // duplicate write through a same-key retry.
  private _asAmbiguousCommentError(
    err: unknown
  ): SocialCommentAmbiguousError | undefined {
    if (err instanceof SocialCommentAmbiguousError) {
      return err;
    }
    if (
      err instanceof Error &&
      /did not confirm whether|may have posted|response could not be confirmed|outcome could not be confirmed/i.test(
        err.message
      )
    ) {
      const candidate = err as Error & {
        identifier?: unknown;
        status?: unknown;
      };
      return new SocialCommentAmbiguousError(
        typeof candidate.identifier === 'string' && candidate.identifier
          ? candidate.identifier
          : 'provider',
        err.message,
        typeof candidate.status === 'number' ? candidate.status : undefined
      );
    }
    return undefined;
  }

  private _isDefinitePreDispatchFailure(err: unknown): boolean {
    if (
      err instanceof ChannelReconnectRequiredException ||
      err instanceof SocialRateLimitError ||
      err instanceof RefreshToken ||
      err instanceof NotEnoughScopes
    ) {
      return true;
    }
    if (err instanceof BadBody) {
      const status = (err as { status?: unknown }).status;
      // A definite 4xx provider rejection happened before any write; a 5xx
      // (or unclassified BadBody) may have followed a mutation.
      return typeof status === 'number' && status >= 400 && status < 500;
    }
    // BadRequestException/UnprocessableEntityException may be raised after the
    // provider call (for example an empty platformCommentId); they are only
    // retryable when dispatch had not started yet.
    return false;
  }

  private async _claimIdempotencyKey(
    orgId: string,
    key: string | undefined,
    fingerprint: string,
  ): Promise<boolean> {
    if (!key) return true;
    try {
      const res = await ioRedis.set(
        `idem:${orgId}:${key}`,
        JSON.stringify({ status: 'pending', fingerprint }),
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

  // Persist the original provider response under the idempotency key so a
  // same-key retry after a post-dispatch persistence failure can be answered
  // without re-publishing. The claim record is replaced string-for-string with
  // the same fingerprint, so the key never lapses between claim and receipt.
  private async _recordIdempotencyReceipt<T>(
    orgId: string,
    key: string | undefined,
    fingerprint: string,
    result: T,
    meta?: { results?: T[]; partialError?: string },
  ) {
    if (!key) return;
    const receipt: {
      status: 'completed';
      fingerprint: string;
      result: T;
      results?: T[];
      partialError?: string;
    } = { status: 'completed', fingerprint, result };
    if (meta?.results?.length) {
      receipt.results = meta.results;
    }
    if (meta?.partialError) {
      receipt.partialError = meta.partialError;
    }
    try {
      await ioRedis.set(
        `idem:${orgId}:${key}`,
        JSON.stringify(receipt),
        'EX',
        86400
      );
    } catch {
      // best-effort — the pending record still blocks a second dispatch, the
      // retry just cannot replay the original response.
    }
  }

  private async _recordIdempotencyAmbiguous(
    orgId: string,
    key: string | undefined,
    fingerprint: string,
    error: SocialCommentAmbiguousError
  ) {
    if (!key) return;
    const record = {
      status: 'completed' as const,
      fingerprint,
      ambiguousError: {
        identifier: error.identifier,
        message: error.message,
        ...(error.status !== undefined ? { status: error.status } : {}),
      },
    };
    try {
      await ioRedis.set(
        `idem:${orgId}:${key}`,
        JSON.stringify(record),
        'EX',
        86400
      );
    } catch {
      // best-effort — the pending claim still blocks a second dispatch, the
      // retry just cannot replay the original guidance.
    }
  }

  private async _readIdempotencyRecord<T>(
    orgId: string,
    key: string | undefined,
  ): Promise<
    | {
        status?: 'pending' | 'completed';
        fingerprint?: string;
        result?: T;
        results?: T[];
        partialError?: string;
        ambiguousError?: {
          identifier: string;
          message: string;
          status?: number;
        };
      }
    | undefined
  > {
    if (!key) return undefined;
    try {
      const stored = await ioRedis.get(`idem:${orgId}:${key}`);
      // Legacy claim markers ('1') carry no operation fingerprint; keep the
      // historical duplicate response rather than dispatching again.
      if (!stored || !stored.startsWith('{')) return undefined;
      const parsed = JSON.parse(stored) as {
        status?: 'pending' | 'completed';
        fingerprint?: string;
        result?: T;
        results?: T[];
        partialError?: string;
        ambiguousError?: {
          identifier?: unknown;
          message?: unknown;
          status?: unknown;
        };
      };
      if (!parsed || typeof parsed !== 'object') {
        return undefined;
      }
      const parsedAmbiguous = parsed.ambiguousError;
      const ambiguousError =
        parsedAmbiguous &&
        typeof parsedAmbiguous === 'object' &&
        typeof parsedAmbiguous.message === 'string' &&
        parsedAmbiguous.message
          ? {
              identifier:
                typeof parsedAmbiguous.identifier === 'string'
                  ? parsedAmbiguous.identifier
                  : 'provider',
              message: parsedAmbiguous.message,
              ...(typeof parsedAmbiguous.status === 'number'
                ? { status: parsedAmbiguous.status }
                : {}),
            }
          : undefined;
      return {
        ...(parsed.status === 'pending' || parsed.status === 'completed'
          ? { status: parsed.status }
          : {}),
        ...(typeof parsed.fingerprint === 'string'
          ? { fingerprint: parsed.fingerprint }
          : {}),
        ...(parsed.result !== undefined ? { result: parsed.result } : {}),
        ...(Array.isArray(parsed.results) ? { results: parsed.results } : {}),
        ...(typeof parsed.partialError === 'string' && parsed.partialError
          ? { partialError: parsed.partialError }
          : {}),
        ...(ambiguousError ? { ambiguousError } : {}),
      };
    } catch {
      return undefined;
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

    // assigneeId is a User.id, and users use Prisma `@default(uuid())` — not a
    // cuid. Validate it as a UUID so the inbox filter accepts real teammates
    // while malformed identifiers still get a 400.
    if (query.assigneeId && !isUUID(query.assigneeId)) {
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
    const fingerprint = this._idempotencyFingerprint(
      'add-comment',
      postId,
      guarded
    );
    return this._withIdempotency(
      orgId,
      idempotencyKey,
      fingerprint,
      (onOutboundWritten, onOutboundDispatch) =>
        this.replyToPost(
          orgId,
          userId,
          postId,
          guarded,
          false,
          onOutboundWritten,
          onOutboundDispatch
        )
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
    const fingerprint = this._idempotencyFingerprint(
      'reply-to-comment',
      postId,
      guarded,
      commentId
    );
    return this._withIdempotency(
      orgId,
      idempotencyKey,
      fingerprint,
      (onOutboundWritten, onOutboundDispatch) =>
        this.replyToComment(
          orgId,
          userId,
          postId,
          commentId,
          guarded,
          false,
          onOutboundWritten,
          onOutboundDispatch
        )
    );
  }

  // `comment.reply` fires for both outward reply paths — a reply to the post
  // (top-level) and a reply to an existing comment (threaded). Best-effort: a
  // webhook outage must never fail the already-published reply.
  private async _dispatchCommentReply(
    orgId: string,
    postId: string,
    result: SocialCommentDTO,
  ): Promise<void> {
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
  }

  // `forceRefresh` is set by the one-shot retry after a provider rejects a
  // token whose stored expiry is absent or still in the future: the expiry-only
  // check would otherwise return the same revoked token and the retry would
  // fail identically. Forcing the refresh makes the retry use a new access
  // token, or surface the reconnect requirement when refresh fails.
  private async refreshTokenIfExpired(
    integration: { token: string; tokenExpiration?: Date | null; organizationId: string } & Integration,
    provider: SocialProvider,
    forceRefresh = false
  ): Promise<{ token: string; integration: typeof integration }> {
    let token = integration.token;
    if (
      forceRefresh ||
      (integration.tokenExpiration && dayjs(integration.tokenExpiration).isBefore(dayjs()))
    ) {
      let refreshed: Awaited<ReturnType<RefreshIntegrationService['refresh']>>;
      try {
        refreshed = await this._runWithChannelEgress(integration, () =>
          this._refreshIntegrationService.refresh(integration)
        );
      } catch (err) {
        if (!forceRefresh) {
          throw err;
        }
        // The provider rejected the token before any write, and the forced
        // refresh after that rejection also failed. Keep the failure definite
        // so the reply idempotency claim is released.
        throw new ChannelReconnectRequiredException();
      }
      if (!refreshed || !refreshed.accessToken) {
        await this._integrationService.disconnectChannel(integration.organizationId, integration);
        throw new ChannelReconnectRequiredException();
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
      return { comments: [], nextCursor: undefined, unreadCount: 0, canLike: false, canReply: false };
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

    return { comments: items, nextCursor, nextCursorId, unreadCount, canLike: this.canLikeComments(post.integration), canReply: this.canReplyToComments(post.integration) };
  }

  // Capability check shared by the agent tool (before it drafts) and the two
  // dispatch paths (before they call the provider). A channel can expose a
  // replyToComment method yet still advertise `commentsCapabilities.reply: false`
  // (e.g. Dev.to, whose Forem API has no public write route) — both signals must
  // agree before a reply is possible.
  async getCommentReplyCapability(
    orgId: string,
    postId: string
  ): Promise<{ canReply: boolean; channelName: string }> {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post) throw new BadRequestException('Post not found');

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );

    return {
      canReply:
        !post.integration.commentsRefreshNeeded &&
        this._canReplyWithProvider(provider),
      channelName: this._integrationManager.getSocialProviderName(
        post.integration.providerIdentifier,
        { provider, fallback: post.integration.name ?? undefined }
      ),
    };
  }

  private _canReplyWithProvider(provider?: SocialProvider): boolean {
    return (
      !!provider?.replyToComment &&
      provider.commentsCapabilities?.reply !== false
    );
  }

  private _assertReplySupported(provider?: SocialProvider): void {
    if (this._canReplyWithProvider(provider)) return;
    throw new BadRequestException({
      message: 'Replying to comments is not supported for this channel',
      code: COMMENT_REPLY_UNSUPPORTED_CODE,
    });
  }

  async replyToComment(orgId: string, userId: string, postId: string, commentId: string, message: string, retried = false, onOutboundWritten?: (result: SocialCommentDTO) => Promise<void>, onOutboundDispatch?: () => void): Promise<SocialCommentDTO> {
    const comment = await this._socialCommentsRepository.getCommentById(commentId, orgId);
    if (!comment || comment.postId !== postId) {
      throw new BadRequestException('Comment not found');
    }

    const post = await this._postsService.getPostById(postId, orgId);
    if (!post || !post.releaseId || post.releaseId === 'missing') {
      throw new BadRequestException('Post not found or missing release ID');
    }

    if (post.integration.commentsRefreshNeeded) {
      throw new NotEnoughScopes(
        'This channel needs to be reconnected before you can reply to comments.'
      );
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    this._assertReplySupported(provider);

    const { token } = await this.refreshTokenIfExpired(post.integration, provider, retried);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      onOutboundDispatch?.();
      const result = await this._runWithChannelEgress(
        post.integration,
        () =>
          provider.replyToComment(
            this._commentTargetId(post, comment),
            token,
            post.releaseId,
            comment.platformCommentId,
            message,
            post.integration,
            clientInformation,
            JSON.parse(post.settings || '{}'),
            // The comment may live in a different chat from the post (Telegram
            // discussion groups), so let the provider route the reply from the
            // stored raw payload.
            { parentCommentRaw: comment.raw ?? undefined },
          )
      );

      // Providers may swallow API errors and return a fabricated DTO with an
      // empty platformCommentId. Don't persist that (it collides on the unique
      // (integrationId, platformCommentId) key) or report it as success — and
      // don't invite a blind retry that could duplicate a reply that did post.
      if (!result?.platformCommentId) {
        throw new BadRequestException(UNCONFIRMED_REPLY_MESSAGE);
      }

      // The public reply now exists on the provider. Record the receipt before
      // local persistence so a failure from here on cannot make a same-key retry
      // publish it again.
      await onOutboundWritten?.(result);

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

      await this._dispatchCommentReply(orgId, postId, result);

      return result;
    } catch (err: unknown) {
      if (err instanceof RefreshToken && !retried) {
        return this.replyToComment(
          orgId,
          userId,
          postId,
          commentId,
          message,
          true,
          onOutboundWritten,
          onOutboundDispatch
        );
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

    const legacyLinkedinComment =
      (post.integration.providerIdentifier === 'linkedin' ||
        post.integration.providerIdentifier === 'linkedin-page') &&
      isLegacyLinkedinCommentId(comment.platformCommentId);

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (provider?.commentsCapabilities?.like !== true) {
      throw new BadRequestException('Liking comments is not supported for this channel');
    }
    if (!provider?.likeComment) {
      if (legacyLinkedinComment) {
        throw new BadRequestException({
          code: 'legacy_linkedin_comment_id',
          message: LEGACY_LINKEDIN_COMMENT_LIKE_ERROR,
        });
      }
      throw new BadRequestException('Comments not supported for this channel');
    }

    const { token } = await this.refreshTokenIfExpired(post.integration, provider, retried);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      const platformCommentId = legacyLinkedinComment
        ? await this.resolveLegacyLinkedinCommentId(
            comment,
            post.integration,
            post.releaseId,
            provider,
            token,
            clientInformation
          )
        : comment.platformCommentId;
      const result = await this._runWithChannelEgress(
        post.integration,
        () =>
          provider.likeComment(
            this._commentTargetId(post, comment),
            token,
            post.releaseId,
            platformCommentId,
            like,
            post.integration,
            clientInformation,
          )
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

  private async resolveLegacyLinkedinCommentId(
    comment: SocialComment,
    integration: Integration,
    postId: string,
    provider: SocialProvider,
    token: string,
    clientInformation: ClientInformation | undefined
  ): Promise<string> {
    if (!comment.isOwn || !provider.fetchComments) {
      throw this.legacyLinkedinLikeRefusal();
    }

    const authorIds = new Set([
      comment.authorId,
      `urn:li:person:${comment.authorId}`,
      `urn:li:organization:${comment.authorId}`,
    ]);
    const matches = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 5; page++) {
      const result = await this._runWithChannelEgress(integration, () =>
        provider.fetchComments(
          integration.internalId,
          token,
          postId,
          cursor,
          integration,
          clientInformation
        )
      );

      if (result.complete === false) {
        throw this.legacyLinkedinLikeRefusal();
      }

      for (const remote of result.comments ?? []) {
        const sameAuthor =
          authorIds.has(remote.author.id) ||
          remote.author.username === comment.authorId;
        if (
          sameAuthor &&
          remote.content === comment.content &&
          remote.platformCommentId &&
          !isLegacyLinkedinCommentId(remote.platformCommentId)
        ) {
          matches.add(remote.platformCommentId);
        }
      }

      if (!result.nextCursor || seenCursors.has(result.nextCursor)) {
        break;
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }

    if (matches.size !== 1) {
      throw this.legacyLinkedinLikeRefusal();
    }

    return matches.values().next().value!;
  }

  private legacyLinkedinLikeRefusal() {
    return new BadRequestException({
      code: 'legacy_linkedin_comment_id',
      message: LEGACY_LINKEDIN_COMMENT_LIKE_ERROR,
    });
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

  // A synced comment authored by the connected account itself must never show
  // up as unread incoming work. Match the provider's platform author id against
  // the integration's platform id; LinkedIn reports the author as an actor URN
  // (`urn:li:person:<id>` / `urn:li:organization:<id>`) while internalId is the
  // bare id. When a provider can only expose the author's handle (Threads), the
  // channel profile is the fallback. Providers whose own author id genuinely
  // differs from internalId (Discord stores the guild id) assert ownership on
  // the DTO instead — see `SocialCommentDTO.isOwn`.
  private _isOwnComment(
    comment: SocialCommentDTO,
    integration: Integration,
  ): boolean {
    const authorId = (comment.author?.id || '').trim();
    const internalId = (integration.internalId || '').trim();

    if (authorId && internalId) {
      if (authorId === internalId) return true;

      // Reddit fullnames carry a `t2_` prefix; the integration stores the bare
      // base-36 account id returned by `/api/v1/me`.
      if (
        integration.providerIdentifier === 'reddit' &&
        authorId === `t2_${internalId}`
      ) {
        return true;
      }

      if (integration.providerIdentifier.startsWith('linkedin')) {
        const actor = integration.providerIdentifier === 'linkedin-page'
          ? `urn:li:organization:${internalId}`
          : `urn:li:person:${internalId}`;
        if (authorId.toLowerCase() === actor.toLowerCase()) return true;
      }

      // TikTok's authenticate strips dashes from the open_id it stores.
      if (integration.providerIdentifier === 'tiktok') {
        if (authorId.replace(/-/g, '') === internalId.replace(/-/g, '')) return true;
      }
    }

    const normalizeHandle = (value?: string) =>
      (value || '').trim().replace(/^@/, '').toLowerCase();
    // Only Threads replies expose a handle but no usable author id. WordPress
    // and Slack also put free text in `username`, so a guest commenter who
    // types the channel's name must never be marked own (and `isOwn` is
    // one-way, so a wrong match could not be corrected by a later sync).
    if (integration.providerIdentifier !== 'threads') return false;
    const profile = normalizeHandle(integration.profile || undefined);
    const username = normalizeHandle(comment.author?.username);
    return !!profile && profile === username;
  }

  async syncComments(orgId: string, post: Post & { integration: Integration }): Promise<string[]> {
    if (!post.releaseId || post.releaseId === 'missing') return [];

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    if (
      (!provider?.fetchComments && !provider?.fetchCommentUpdates) ||
      provider.commentsCapabilities?.read === false
    ) {
      return [];
    }

    // Everything this sync knows about the provider is read after this point.
    // Reconciliation must never delete a row created or updated afterwards, so
    // a reply posted through the inbox while the fetch is in flight survives.
    const snapshotAt = new Date();
    const newCommentIds: string[] = [];
    let token = post.integration.token;
    if (
      post.integration.tokenExpiration &&
      dayjs(post.integration.tokenExpiration).isBefore(dayjs())
    ) {
      try {
        const refreshed = await this._runWithChannelEgress(
          post.integration,
          () => this._refreshIntegrationService.refresh(post.integration)
        );
        if (!refreshed || !refreshed.accessToken) {
          await this._integrationService.disconnectChannel(orgId, post.integration);
          return newCommentIds;
        }
        token = refreshed.accessToken;
        if (provider.refreshWait) {
          await timer(10000);
        }
      } catch {
        return newCommentIds;
      }
    }

    let cursor: string | undefined;
    let hasMore = true;
    let attempts = 0;
    const MAX_PAGES = 5;
    const syncedIds = new Set<string>();

    // Some providers read comments through a time-bounded API (X's Recent
    // Search only covers the last seven days). A conversation older than that
    // window can never be fully enumerated, so a successful — even empty —
    // response is not proof that stored comments were deleted. Keep the newest
    // hour of the window out of the destructive path as a safety margin for
    // clock skew: history is only reconciled when the whole conversation is
    // verifiably inside the provider's coverage.
    const readWindowDays = provider.commentsCapabilities?.readWindowDays;
    const readWindowBoundary =
      typeof readWindowDays === 'number' && readWindowDays > 0
        ? dayjs().subtract(readWindowDays, 'day').add(1, 'hour')
        : undefined;
    const publishDate = post.publishDate ? dayjs(post.publishDate) : undefined;
    const outsideReadWindow =
      !!readWindowBoundary &&
      (!publishDate || !publishDate.isValid() || publishDate.isBefore(readWindowBoundary));

    // Whether we fetched the post's full comment set. A truncated (MAX_PAGES),
    // errored, or time-window-limited sweep leaves syncedIds partial and must
    // NOT drive deletions.
    let fullySynced = !outsideReadWindow;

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
      return this._syncQueuedComments(
        orgId,
        post,
        provider,
        token,
        clientInformation
      );
    }

    // Comments older than the retention window are owned by the prune sweep.
    // They can still be returned by the platform for posts inside POST_DAYS_BACK,
    // so syncing them would re-create or restore rows the prune just removed and
    // repeat the churn on every sweep (KAN-1420).
    const retentionCutoff = getCommentRetentionCutoff();

    while (hasMore && attempts < MAX_PAGES) {
      attempts++;
      try {
        const result = await this._runWithChannelEgress(
          post.integration,
          () =>
            provider.fetchComments(
              this._commentTargetId(post),
              token,
              post.releaseId,
              cursor,
              post.integration,
              clientInformation,
              JSON.parse(post.settings || '{}'),
            )
        );

        // A provider may return the comments it could fetch while reporting
        // that the thread traversal was incomplete (pagination/depth/budget).
        // Keep those rows, but never reconcile deletions against a partial set.
        if (result.complete === false) fullySynced = false;

        const comments = result.comments ?? [];
        cursor = result.nextCursor;

        if (!comments.length) {
          // An empty page is only authoritative when the provider has no next
          // page; otherwise keep paging instead of ending the listing early
          // (which would let reconciliation soft-delete unfetched comments).
          if (!cursor) hasMore = false;
          continue;
        }

        // Novelty is keyed by the row's unique (integrationId, platformCommentId),
        // not by postId: a thread reply can be fetched by several posts of the
        // same channel and the row belongs to whichever post synced first. Query
        // per page so a later page sees ids upserted by an earlier one. The query
        // intentionally has no deletedAt filter: a soft-deleted row that comes
        // back is not a new comment either.
        const knownCommentIds = new Set(
          (
            await this._socialCommentsRepository.getKnownCommentIds(
              post.integrationId,
              comments.map((comment) => comment.platformCommentId),
              orgId,
            )
          ).map((comment) => comment.platformCommentId)
        );

        for (const comment of comments) {
          // Adapters that can prove ownership on their own (e.g. a Bluesky
          // thread follow-up carrying the connected account's DID) mark the
          // DTO. Own comments are stored but are not incoming work, so they
          // must not fire `comment.new`.
          const isOwn =
            comment.isOwn === true || this._isOwnComment(comment, post.integration);
          const platformCreatedAt = comment.createdAt
            ? new Date(comment.createdAt)
            : undefined;
          // Mark as seen so reconciliation does not mistake a retention-expired
          // row for an on-platform deletion, but do not persist it.
          syncedIds.add(comment.platformCommentId);
          if (platformCreatedAt && platformCreatedAt < retentionCutoff) {
            continue;
          }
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
            isOwn: isOwn || undefined,
            platformCreatedAt,
            raw: comment.raw ? JSON.stringify(comment.raw) : undefined,
          }, { restoreDeleted: true });

          // Our own replies are not incoming work: they must not fire the
          // comment.new webhook (classification already excludes isOwn rows).
          if (isOwn) continue;

          if (!knownCommentIds.has(comment.platformCommentId)) {
            newCommentIds.push(comment.platformCommentId);
            knownCommentIds.add(comment.platformCommentId);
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
        }

        if (!cursor) hasMore = false;
      } catch (err: unknown) {
        fullySynced = false;
        if (err instanceof NotEnoughScopes) {
          // Missing history scopes pause comment sync for this channel only.
          // Do NOT mark the channel refreshNeeded: that would also stop
          // scheduled publishing. A reconnect clears this flag.
          await this._integrationService.commentsRefreshNeeded(
            orgId,
            post.integration.id
          );
          await this._integrationManager.invalidateIntegrationListCache(orgId);
        }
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
    //
    // Only top-level comments are reconciled. Most platform comment listings
    // (Hashnode's `post.comments` included) enumerate top-level comments and not
    // their replies, so a stored reply missing from `syncedIds` is not evidence
    // that it was deleted on the platform. Soft-deleting it would hide a reply
    // we just posted (a reply row is written locally with its parent id and is
    // never returned by a top-level-only sweep).
    if (fullySynced && provider.commentsCapabilities?.reconcileDeletions !== false) {
      const existing = await this._socialCommentsRepository.getActiveCommentIds(
        post.id,
        orgId,
        snapshotAt,
      );
      // Some adapters anchor a direct comment to the post id instead of leaving
      // its parent empty (Slack, Telegram, the Mastodon-API and Misskey-API
      // families, Bluesky). Those rows are still top-level for reconciliation;
      // only rows whose parent is another comment id are replies we must keep.
      const isReconcilable = (c: { parentPlatformCommentId?: string | null }) =>
        !c.parentPlatformCommentId || c.parentPlatformCommentId === post.releaseId;
      const toDelete = existing
        .filter((c) => isReconcilable(c) && !syncedIds.has(c.platformCommentId))
        .map((c) => c.id);
      await this._socialCommentsRepository.softDeleteCommentsByIds(
        toDelete,
        orgId,
        snapshotAt,
      );
    }

    const count = await this._socialCommentsRepository.countComments(post.id, orgId);
    await this._postsService.updateCommentCount(post.id, count, orgId);
    return newCommentIds;
  }

  /**
   * Durable cursor for a bot-wide comment queue. Keyed by the bot credential
   * (not the channel/integration) so every channel sharing one bot uses the same
   * offset; hashed so the secret never lands in Redis/logs. Under the platform
   * app every org shares one bot (and therefore one cursor), which is why a
   * drain dispatches comments across organizations — see `_syncQueuedComments`.
   */
  private _queuedBotToken(
    clientInformation?: ClientInformation,
    fallbackIdentity?: string
  ): string | undefined {
    return (
      clientInformation?.client_id ||
      clientInformation?.token ||
      fallbackIdentity ||
      undefined
    );
  }

  private _commentUpdateCursorKey(
    providerIdentifier: string,
    clientInformation?: ClientInformation,
    fallbackIdentity?: string
  ): string {
    const botIdentity =
      this._queuedBotToken(clientInformation, fallbackIdentity) ||
      '__missing-credential__';
    const digest = createHash('sha256')
      .update(botIdentity)
      .digest('hex')
      .slice(0, 32);
    return `comments:update-cursor:${providerIdentifier}:${digest}`;
  }

  /**
   * The bot-wide queue cursor stored by the last drain. The connect dialog
   * polls the same queue, so it resumes from here instead of re-reading (and
   * re-acknowledging) updates this bot's comment sweeps already consumed.
   */
  async getQueuedCommentCursor(
    providerIdentifier: string,
    clientInformation?: ClientInformation,
    fallbackIdentity?: string
  ): Promise<string | undefined> {
    const cursorKey = this._commentUpdateCursorKey(
      providerIdentifier,
      clientInformation,
      fallbackIdentity
    );
    try {
      return (await ioRedis.get(cursorKey)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Persist replies drained by another consumer of the bot queue (the Telegram
   * connect dialog) through the same target resolution and cursor key as
   * `_syncQueuedComments`. Reading `getUpdates` past a page acknowledges it, so
   * the connect poll hands replies here before it may move on.
   */
  async persistQueuedCommentReplies(
    providerIdentifier: string,
    updates: SocialCommentUpdate[],
    nextCursor: string | undefined,
    clientInformation?: ClientInformation,
    _providerConfigId?: string | null,
    fallbackIdentity?: string
  ): Promise<void> {
    const cursorKey = this._commentUpdateCursorKey(
      providerIdentifier,
      clientInformation,
      fallbackIdentity
    );
    await this._persistQueuedUpdates(
      providerIdentifier,
      updates,
      nextCursor,
      cursorKey,
      {
        providerToken: this._queuedBotToken(
          clientInformation,
          fallbackIdentity
        ),
      }
    );
  }

  /**
   * Serialize a bot-wide queue operation (poll + persistence) across replicas
   * with a Redis lease keyed by the hashed bot credential. Returns `null` when
   * another replica holds the lease so the caller can skip this tick instead of
   * reading the same unacknowledged updates.
   */
  async runQueuedCommentExclusive<T>(
    providerIdentifier: string,
    clientInformation: ClientInformation | undefined,
    task: () => Promise<T>,
    fallbackIdentity?: string
  ): Promise<T | null> {
    const lockKey = `${this._commentUpdateCursorKey(
      providerIdentifier,
      clientInformation,
      fallbackIdentity
    )}:lease`;
    let owner: string | null = null;
    try {
      owner = await acquireLockWithOwner(
        lockKey,
        QUEUED_COMMENT_LEASE_TTL_SECONDS
      );
    } catch {
      // Redis unavailable: proceed unlocked rather than dropping comment sync.
      // The atomic comment insert still prevents duplicate webhooks.
      this._logger.warn(
        'Queued comment lease unavailable; proceeding without cross-replica serialization',
        { providerIdentifier }
      );
      owner = '';
    }
    if (owner === null) {
      return null;
    }
    try {
      return await task();
    } finally {
      if (owner) {
        try {
          await releaseLock(lockKey, owner);
        } catch {
          this._logger.warn('Queued comment lease release failed', {
            providerIdentifier,
          });
        }
      }
    }
  }

  private async _syncQueuedComments(
    orgId: string,
    post: Post & { integration: Integration },
    provider: SocialProvider,
    token: string,
    clientInformation?: ClientInformation
  ): Promise<string[]> {
    const cursorKey = this._commentUpdateCursorKey(
      post.integration.providerIdentifier,
      clientInformation,
      post.integration.providerConfigId || post.integration.id
    );

    const newCommentIds = await this.runQueuedCommentExclusive(
      post.integration.providerIdentifier,
      clientInformation,
      async () => {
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
          return [];
        }

        return this._persistQueuedUpdates(
          post.integration.providerIdentifier,
          result.updates ?? [],
          result.nextCursor,
          cursorKey,
          {
            fallbackIntegrationId: post.integrationId ?? post.integration.id,
            newCommentOrgId: orgId,
            providerToken: this._queuedBotToken(clientInformation),
          }
        );
      },
      post.integration.providerConfigId || post.integration.id
    );

    return newCommentIds ?? [];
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

  /**
   * Shared write path for a bot-wide queue drain. Callers own the cursor: this
   * only resolves each (chat, replied-to message) pair to a post and writes the
   * comment, webhook and comment count, then stores `nextCursor` when every
   * write succeeded. Storing the cursor is what confirms the batch to Telegram,
   * so it must happen after the comments are committed.
   *
   * Each caller is the batch's only consumer: whoever persists a reply also
   * dispatches its `comment.new` webhook, because the stored cursor then skips
   * it in every later drain.
   *
   * Message ids are only unique within a chat, and one bot can be shared by
   * many channels — including channels in other organizations. Resolution
   * therefore runs across every Telegram integration on the drained chats and
   * each comment is written with its own post's `organizationId`.
   */
  private async _persistQueuedUpdates(
    providerIdentifier: string,
    updates: SocialCommentUpdate[],
    nextCursor: string | undefined,
    cursorKey: string,
    options: {
      fallbackIntegrationId?: string;
      newCommentOrgId?: string;
      providerToken?: string;
    } = {}
  ): Promise<string[]> {
    const newCommentIds: string[] = [];
    if (!updates.length) {
      // A settled page with no replies only advances the cursor (the connect
      // poll persists its progress so another replica resumes there).
      await this._storeCommentUpdateCursor(cursorKey, nextCursor);
      return newCommentIds;
    }

    const chatIds = [...new Set(updates.map((u) => u.chatPlatformId).filter(Boolean))];
    const releaseIds = [...new Set(updates.map((u) => u.postPlatformId))];
    // Scope both target lookups to every integration whose resolved bot token
    // is the drained token: integrations bound to any config row holding the
    // same decrypted clientId, plus unbound integrations when it is the env
    // token. Unknown token stays unscoped (undefined).
    const candidateIntegrationIds =
      await this._socialCommentsRepository.getCommentQueueIntegrationIds(
        providerIdentifier,
        options.providerToken
      );
    const targetPosts = await this._socialCommentsRepository.getPostsByCommentQueueTargets(
      providerIdentifier,
      chatIds,
      releaseIds,
      candidateIntegrationIds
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
        const entry = {
          id: target.id,
          organizationId: target.organizationId,
          integrationId: target.integrationId ?? null,
        };
        // An album post stores a compound release id ('42,43'), while a reply
        // targets one of its message ids.
        for (const releaseId of splitReleaseIds(target.releaseId)) {
          targets.set(targetKey(target.integration.token, releaseId), entry);
        }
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
    const storedParents = parentCommentIds.length
      ? await this._socialCommentsRepository.getCommentsByCommentQueueReplyTargets(
          providerIdentifier,
          chatIds,
          parentCommentIds,
          candidateIntegrationIds
        )
      : [];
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
    const knownByPost = new Map<string, Set<string>>();
    const canReportCreated =
      typeof this._socialCommentsRepository.upsertCommentWithCreated ===
      'function';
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
        target.integrationId ?? options.fallbackIntegrationId;
      if (!integrationId) {
        // A comment row always belongs to an integration; without one there is
        // nothing to attribute it to.
        continue;
      }

      const commentData = {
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
      };

      let created: boolean;
      if (canReportCreated) {
        const result =
          await this._socialCommentsRepository.upsertCommentWithCreated(
            commentData
          );
        created = result?.created === true;
      } else {
        // Fallback for lightweight test doubles that only implement the
        // original upsertComment contract.
        let knownCommentIds = knownByPost.get(target.id);
        if (!knownCommentIds) {
          knownCommentIds = new Set(
            (
              await this._socialCommentsRepository.getKnownCommentIds(
                integrationId,
                updates.map((update) => update.comment.platformCommentId),
                target.organizationId
              )
            ).map((existing) => existing.platformCommentId)
          );
          knownByPost.set(target.id, knownCommentIds);
        }
        await this._socialCommentsRepository.upsertComment(commentData);
        created = !knownCommentIds.has(comment.platformCommentId);
        knownCommentIds.add(comment.platformCommentId);
      }

      affectedPosts.set(target.id, {
        postId: target.id,
        organizationId: target.organizationId,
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

      // The atomic insert outcome is the single-consumer gate: only the replica
      // whose insert created the row announces it, so a duplicate getUpdates
      // delivery (or a lease that expired mid-batch) can never fire the
      // external comment.new webhook twice.
      if (!created) {
        continue;
      }
      if (
        !options.newCommentOrgId ||
        target.organizationId === options.newCommentOrgId
      ) {
        newCommentIds.push(comment.platformCommentId);
      }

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

    // Persisted last, before acknowledging: storing the cursor is what confirms
    // this batch to Telegram on the next read. A count failure must reject
    // before the cursor advances so the retry repairs the stale count.
    await this._storeCommentUpdateCursor(cursorKey, nextCursor);
    return newCommentIds;
  }

  /**
   * Persisted cursor for a bot-wide queue. Only called after every reply in the
   * batch has been written; a failure here simply replays the batch, because
   * the platform offset only advances once the stored cursor comes back.
   */
  private async _storeCommentUpdateCursor(
    cursorKey: string,
    nextCursor: string | undefined
  ): Promise<void> {
    if (!nextCursor) {
      return;
    }
    try {
      await ioRedis.set(cursorKey, nextCursor, 'EX', 60 * 60 * 24 * 30);
    } catch {
      // Cursor persistence is best-effort; the next drain replays idempotently.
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

  async getInbox(
    orgId: string,
    userId: string,
    filters: InboxFilterOptions,
    isSuperAdmin = false
  ) {
    const canReadTeam =
      (await this._rolesService?.canReadTeam(orgId, userId, isSuperAdmin)) ?? false;
    const [inbox, aiSuggestionsEnabled] = await Promise.all([
      this._socialCommentsRepository.getInbox(orgId, userId, filters, canReadTeam),
      this.areAiReplySuggestionsAvailable(orgId),
    ]);
    return {
      ...inbox,
      aiSuggestionsEnabled,
      comments: inbox.comments.map((comment) => ({
        ...comment,
        canLike: this.canLikeComments(comment.post?.integration),
        canReply: this.canReplyToComments(comment.post?.integration),
        handledBy: comment.handledBy && !canReadTeam
          ? { id: comment.handledBy.id, profile: comment.handledBy.profile }
          : comment.handledBy,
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

  findCommentsToPrune(orgId: string, cutoff: Date, take = 1000) {
    return this._socialCommentsRepository.findCommentsToPrune(orgId, cutoff, take);
  }

  softDeleteCommentsByIds(ids: string[], orgId: string) {
    return this._socialCommentsRepository.softDeleteCommentsByIds(ids, orgId);
  }

  getPostsForCommentDigest(orgId: string, cutoff: Date) {
    return this._socialCommentsRepository.getPostsForCommentDigest(orgId, cutoff);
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

  /**
   * Likes are only offered when the channel's provider can act on them on the
   * platform. A provider that declares `like: false` must never surface a
   * control whose click can only fabricate local state or fail at the API.
   */
  private canLikeComments(integration?: {
    providerIdentifier?: string;
    providerVersion?: string | null;
  } | null): boolean {
    if (!integration?.providerIdentifier) return false;
    const provider = this._integrationManager.getSocialIntegrationUnchecked?.(
      integration.providerIdentifier,
      integration.providerVersion ?? undefined,
    );
    return provider?.commentsCapabilities?.like === true;
  }

  private canReplyToComments(integration?: {
    providerIdentifier?: string;
    providerVersion?: string | null;
    commentsRefreshNeeded?: boolean;
  } | null): boolean {
    if (!integration?.providerIdentifier) return false;
    // Comment sync is paused until reconnect: hide reply actions on the
    // surfaces that derive capability from the API, matching the endpoint
    // guard in replyToComment/replyToPost.
    if (integration.commentsRefreshNeeded) return false;
    const provider = this._integrationManager.getSocialIntegrationUnchecked?.(
      integration.providerIdentifier,
      integration.providerVersion ?? undefined,
    );
    return provider?.commentsCapabilities?.reply !== false;
  }

  private async _assertBrandInOrg(orgId: string, brandId: string) {
    const brand = await this._brands.getBrand(orgId, brandId);
    if (!brand) throw new BadRequestException('Brand not found');
  }

  async getInboxUnreadCount(orgId: string) {
    const count = await this._socialCommentsRepository.getInboxUnreadCount(orgId);
    return { unreadCount: count };
  }

  async replyToPost(orgId: string, userId: string, postId: string, message: string, retried = false, onOutboundWritten?: (result: SocialCommentDTO, meta?: { results?: SocialCommentDTO[]; partialError?: string }) => Promise<void>, onOutboundDispatch?: () => void): Promise<SocialCommentDTO> {
    const post = await this._postsService.getPostById(postId, orgId);
    if (!post || !post.releaseId || post.releaseId === 'missing') {
      throw new BadRequestException('Post not found or missing release ID');
    }

    if (post.integration.commentsRefreshNeeded) {
      throw new NotEnoughScopes(
        'This channel needs to be reconnected before you can reply to comments.'
      );
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      post.integration.providerIdentifier,
      post.integration.providerVersion ?? undefined
    );
    this._assertReplySupported(provider);

    const { token } = await this.refreshTokenIfExpired(post.integration, provider, retried);

    const clientInformation = await this._integrationManager.requireClientInformation(
      post.integration.providerIdentifier,
      post.integration.organizationId,
      post.integration.providerConfigId
    ).catch(() => undefined);

    try {
      // A top-level comment belongs to the post, not to a comment. Providers
      // with a dedicated root-comment operation use it; the rest treat the
      // published post id as the reply target (valid on platforms whose reply
      // endpoint accepts the post itself).
      const targetId = this._commentTargetId(post);
      let results: SocialCommentDTO[];
      let partialFailure: string | undefined;
      try {
        onOutboundDispatch?.();
        const providerResult = await this._runWithChannelEgress(
          post.integration,
          () =>
            provider.createComment
              ? provider.createComment(
                  targetId,
                  token,
                  post.releaseId,
                  message,
                  post.integration,
                  clientInformation,
                )
              : provider.replyToComment!(
                  targetId,
                  token,
                  post.releaseId,
                  post.releaseId,
                  message,
                  post.integration,
                  clientInformation,
                  JSON.parse(post.settings || '{}'),
                )
        );
        results = Array.isArray(providerResult)
          ? providerResult
          : [providerResult];
      } catch (err: unknown) {
        // A fan-out that created some comments before a later target failed
        // still carries the created DTOs so they are persisted and recorded.
        if (err instanceof SocialCommentPartialError) {
          results = err.comments;
          partialFailure = err.message;
        } else {
          throw err;
        }
      }

      // A root-comment provider may fan a compound release id out to multiple
      // platform targets; keep every created comment instead of only the first.
      const created = results.filter(
        (result): result is SocialCommentDTO => !!result?.platformCommentId
      );
      const hasMissingId = results.some((result) => !result?.platformCommentId);

      if (!created.length) {
        if (partialFailure) {
          throw new UnprocessableEntityException(partialFailure);
        }
        // A single empty-id DTO is how several providers report a swallowed
        // failure, and a response without an id cannot confirm a public reply
        // exists. Tell the user to check the channel rather than retrying
        // blindly, which could publish a duplicate.
        throw new BadRequestException(UNCONFIRMED_REPLY_MESSAGE);
      }

      if (hasMissingId && !partialFailure) {
        partialFailure =
          `The reply was posted to ${created.length} of ${results.length} targets, ` +
          'but one result was missing its comment id. Check the post before trying again.';
      }
      if (partialFailure) {
        partialFailure = redactError(partialFailure, 500);
      }

      const [result] = created;
      const outboundMeta = (partialError?: string) => {
        if (created.length === 1 && !partialError) {
          return undefined;
        }
        return {
          results: created,
          ...(partialError ? { partialError } : {}),
        };
      };

      // See replyToComment: the outward write is done, so a same-key retry must
      // replay this receipt rather than publish a duplicate. Record every
      // created target before local persistence can fail partway through.
      await onOutboundWritten?.(result, outboundMeta(partialFailure));

      try {
        for (const createdComment of created) {
          await this._socialCommentsRepository.upsertComment({
            organizationId: orgId,
            postId,
            integrationId: post.integrationId,
            platformCommentId: createdComment.platformCommentId,
            parentPlatformCommentId: undefined,
            authorId: createdComment.author.id,
            authorName: createdComment.author.name,
            authorUsername: createdComment.author.username,
            authorPicture: createdComment.author.picture,
            content: createdComment.content,
            likeCount: createdComment.likeCount,
            replyCount: createdComment.replyCount,
            likedByMe: createdComment.likedByMe,
            isOwn: true,
            platformCreatedAt: createdComment.createdAt
              ? new Date(createdComment.createdAt)
              : undefined,
            raw: createdComment.raw ? JSON.stringify(createdComment.raw) : undefined,
          });

          await this._dispatchCommentReply(orgId, postId, createdComment);
        }
      } catch (persistErr: unknown) {
        // The outward writes succeeded, so keep the claim and make the stored
        // receipt expose the partial local failure on a same-key retry.
        const persistenceMessage =
          'The reply was posted, but saving it locally failed partway through. Refresh the post before trying again.';
        const receiptError = partialFailure
          ? `${partialFailure} Saving the reply locally also failed.`
          : persistenceMessage;
        // Preserve the established single-reply KAN-1155 receipt; only a
        // multi-target fan-out needs the extra partial-failure marker.
        if (created.length > 1 || partialFailure) {
          await onOutboundWritten?.(result, outboundMeta(receiptError));
        }
        throw persistErr;
      }

      if (partialFailure) {
        throw new UnprocessableEntityException(partialFailure);
      }

      return result;
    } catch (err: unknown) {
      if (err instanceof RefreshToken && !retried) {
        return this.replyToPost(
          orgId,
          userId,
          postId,
          message,
          true,
          onOutboundWritten,
          onOutboundDispatch
        );
      }
      throw err;
    }
  }
}
