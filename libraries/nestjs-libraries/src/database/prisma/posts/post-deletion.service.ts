import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreationMethod, Integration, Post } from '@prisma/client';
import { PostsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { runWithVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors/refresh-token.error';
import { BadBodyError } from '@postmill-ai/nestjs-libraries/inngest/errors/bad-body.error';
import { SocialRateLimitError } from '@postmill-ai/provider-kernel';
import { SocialProvider } from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  isLegacyLinkedinCommentId,
  LEGACY_LINKEDIN_COMMENT_DELETE_REASON,
} from '@postmill-ai/provider-kernel/domains/social-legacy-comments';
import type { Dispatcher } from 'undici';

export type RemoteDeletionErrorCode =
  | 'reconnect_required'
  | 'permission_denied'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'provider_rejected'
  | 'manual_cleanup_required'
  | 'manual_cleanup_required_telegram'
  | 'unknown';

export type RemoteDeletionReasonCode =
  | 'no_releases'
  | 'missing_release_id'
  | 'recurring_series'
  | 'unsupported_provider'
  | 'legacy_comment_id';

export type RemoteDeletionChannel = {
  integrationId: string;
  providerIdentifier: string;
  providerVersion: string;
  channelName: string;
  releaseCount: number;
  supported: boolean;
  reason?: string;
  reasonCode?: RemoteDeletionReasonCode;
};

export type RemoteDeletionPreview = {
  group: string;
  canDelete: boolean;
  releaseCount: number;
  channels: RemoteDeletionChannel[];
};

type ReleaseResult = {
  postId: string;
  releaseId?: string;
  releaseURL?: string | null;
  status: 'deleted' | 'already_deleted' | 'failed';
  code?: RemoteDeletionErrorCode;
  message?: string;
};

type ReleaseTarget = {
  releaseId: string;
  releaseURL?: string | null;
};

type ChannelResult = RemoteDeletionChannel & {
  status: 'deleted' | 'already_deleted' | 'partial' | 'failed';
  releases: ReleaseResult[];
};

export type RemoteDeletionResult = {
  outcome: 'deleted' | 'partial' | 'failed' | 'already_deleted';
  localDeleted: boolean;
  channels: ChannelResult[];
};

type PostWithIntegration = Post & { integration: Integration };

type ChannelRefreshState = { attempted: boolean };

class RemoteDeletionError extends Error {
  constructor(public readonly code: RemoteDeletionErrorCode, message: string) {
    super(message);
  }
}

const ERROR_MESSAGES: Record<RemoteDeletionErrorCode, string> = {
  reconnect_required: 'Reconnect this channel, then retry deletion',
  permission_denied: 'The connected account does not have permission to delete this content',
  rate_limited: 'The platform rate limit was reached; retry later',
  provider_unavailable: 'The platform is temporarily unavailable; retry later',
  provider_rejected: 'The platform rejected the deletion request',
  manual_cleanup_required:
    'Earlier stories from this post were published before Postmill kept their IDs. Remove them in Facebook.',
  manual_cleanup_required_telegram:
    'This Telegram album was published before Postmill kept every message ID. Remove the remaining photos or videos in Telegram.',
  unknown: 'The platform deletion could not be completed',
};

const TIMEOUT_ERROR_NAMES = new Set([
  'TimeoutError',
  'AbortError',
  'ConnectTimeoutError',
  'HeadersTimeoutError',
  'BodyTimeoutError',
]);

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const TIMED_OUT_MESSAGE = /\btimed out after \d+\s?ms\b/i;

// Provider SDKs and transports do not agree on how a timeout is reported:
// native aborts are named TimeoutError/AbortError, undici uses timeout codes,
// and SocialAbstract.fetchRaw rethrows the abort as a plain Error whose message
// says it timed out. Treat all of them as a temporary provider outage.
function isTransportTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
  };
  return (
    (typeof candidate.name === 'string' &&
      TIMEOUT_ERROR_NAMES.has(candidate.name)) ||
    (typeof candidate.code === 'string' &&
      TIMEOUT_ERROR_CODES.has(candidate.code)) ||
    (typeof candidate.message === 'string' &&
      TIMED_OUT_MESSAGE.test(candidate.message))
  );
}

@Injectable()
export class PostDeletionService {
  private readonly _logger = new Logger(PostDeletionService.name);

  constructor(
    private readonly _postsRepository: PostsRepository,
    private readonly _postsService: PostsService,
    private readonly _integrationManager: IntegrationManager,
    private readonly _refreshIntegrationService: RefreshIntegrationService,
    private readonly _integrationService: IntegrationService,
    private readonly _channelEgressService: ChannelEgressService,
    private readonly _auditService: AuditService
  ) {}

  async getCapabilities(orgId: string, group: string): Promise<RemoteDeletionPreview> {
    const posts = await this._loadGroup(orgId, group);
    return this._buildPreview(group, posts);
  }

  async deleteRemote(
    orgId: string,
    group: string,
    userId: string
  ): Promise<RemoteDeletionResult> {
    const posts = await this._loadGroup(orgId, group);
    if (posts.every((post) => !!post.deletedAt)) {
      return { outcome: 'already_deleted', localDeleted: true, channels: [] };
    }

    const preview = this._buildPreview(group, posts);
    if (!preview.canDelete) {
      throw new ConflictException({
        code: 'REMOTE_DELETE_UNSUPPORTED',
        channels: preview.channels,
      });
    }

    const channels: ChannelResult[] = [];
    for (const channel of preview.channels) {
      if (channel.releaseCount === 0) continue;
      const integration = posts.find(
        (post) => post.integrationId === channel.integrationId
      )!.integration;
      const provider = this._integrationManager.getSocialIntegrationUnchecked(
        channel.providerIdentifier,
        channel.providerVersion
      )!;
      const dispatcher = await this._channelEgressService.resolve(integration);
      const releases: ReleaseResult[] = [];
      // One token refresh per channel: a group can publish several releases
      // (thread root, replies, multi-subreddit posts) from the same channel.
      // Refreshing per release would rotate the stored refresh token again for
      // every post, so later releases could fail after the first rotation.
      const refreshState: ChannelRefreshState = { attempted: false };

      for (const post of posts.filter(
        (candidate) =>
          candidate.integrationId === channel.integrationId &&
          !candidate.deletedAt
      )) {
        if (this._isLegacyLinkedinComment(post, channel.providerIdentifier)) {
          releases.push({ postId: post.id, status: 'already_deleted' });
          continue;
        }
        const postReleases = this._releasesForPost(post);
        for (const release of postReleases) {
          releases.push(
            await this._deleteRelease(
              post,
              posts,
              provider,
              dispatcher,
              integration,
              refreshState,
              release
            )
          );
        }
        if (postReleases.length > 0) {
          const manualCleanup = this._manualCleanupResult(post);
          if (manualCleanup) releases.push(manualCleanup);
        }
      }

      const failed = releases.filter((release) => release.status === 'failed').length;
      const deleted = releases.filter((release) => release.status === 'deleted').length;
      channels.push({
        ...channel,
        status:
          failed === 0
            ? deleted > 0
              ? 'deleted'
              : 'already_deleted'
            : deleted + releases.filter((release) => release.status === 'already_deleted').length > 0
              ? 'partial'
              : 'failed',
        releases,
      });
    }

    const releases = channels.flatMap((channel) => channel.releases);
    const failedCount = releases.filter((release) => release.status === 'failed').length;
    if (failedCount > 0) {
      const outcome = releases.every((release) => release.status === 'failed')
        ? 'failed'
        : 'partial';
      await this._recordAudit(orgId, userId, group, outcome, releases);
      return { outcome, localDeleted: false, channels };
    }

    const local = await this._postsService.deletePost(orgId, group);
    if (local.error) {
      throw new Error('Local post deletion did not match the group');
    }

    await this._recordAudit(orgId, userId, group, 'deleted', releases);
    return { outcome: 'deleted', localDeleted: true, channels };
  }

  private async _loadGroup(orgId: string, group: string) {
    const posts = (await this._postsRepository.getPostsByGroupIncludingDeleted(
      orgId,
      group
    )) as PostWithIntegration[];
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }
    if (posts.some((post) => post.creationMethod === CreationMethod.IMPORT)) {
      throw new BadRequestException('Imported posts are read-only');
    }
    return posts;
  }

  private _buildPreview(
    group: string,
    posts: PostWithIntegration[]
  ): RemoteDeletionPreview {
    const integrationIds = [
      ...new Set(
        posts
          .filter((post) => post.integrationId && post.integration)
          .map((post) => post.integrationId)
      ),
    ];
    const channels = integrationIds.map((integrationId): RemoteDeletionChannel => {
      const integrationPosts = posts.filter(
        (post) => post.integrationId === integrationId
      );
      const integration = integrationPosts[0].integration;
      const releases = integrationPosts
        .filter((post) => !post.deletedAt)
        .flatMap((post) => this._releasesForPost(post));
      const missingRelease = integrationPosts.some(
        (post) =>
          !post.deletedAt &&
          post.state === 'PUBLISHED' &&
          this._releasesForPost(post).length === 0
      );
      const recurring = integrationPosts.some(
        (post) =>
          !post.deletedAt &&
          post.intervalInDays !== null &&
          post.intervalInDays !== undefined
      );
      const legacyComment =
        !this._hasLiveRoot(integrationPosts) &&
        integrationPosts.some((post) =>
          this._isLegacyLinkedinComment(post, integration.providerIdentifier)
        );
      const provider = this._integrationManager.getSocialIntegrationUnchecked(
        integration.providerIdentifier,
        integration.providerVersion ?? 'v1'
      );
      const supported =
        !missingRelease &&
        !recurring &&
        !legacyComment &&
        (releases.length === 0 || !!provider?.deletePost);
      const reasonCode: RemoteDeletionReasonCode | undefined = supported
        ? undefined
        : recurring
          ? 'recurring_series'
          : legacyComment
            ? 'legacy_comment_id'
            : missingRelease
              ? 'missing_release_id'
              : releases.length === 0
                ? 'no_releases'
                : 'unsupported_provider';

      return {
        integrationId,
        providerIdentifier: integration.providerIdentifier,
        providerVersion: integration.providerVersion ?? 'v1',
        channelName: integration.name,
        releaseCount: releases.length,
        supported,
        reasonCode,
        reason: supported
          ? undefined
          : recurring
            ? 'Delete everywhere is unavailable for recurring series because earlier occurrences may still be online'
            : legacyComment
              ? LEGACY_LINKEDIN_COMMENT_DELETE_REASON
              : missingRelease
                ? 'A published release has no platform ID'
                : releases.length === 0
                  ? 'No published releases are available to delete'
                  : 'Platform deletion is unavailable for this channel version',
      };
    });

    return {
      group,
      canDelete:
        channels.some((channel) => channel.releaseCount > 0) &&
        channels.every((channel) => channel.supported),
      releaseCount: channels.reduce((total, channel) => total + channel.releaseCount, 0),
      channels,
    };
  }

  private _hasReleaseId(post: Post) {
    return !!post.releaseId && post.releaseId !== 'missing';
  }

  private _hasLiveRoot(posts: Post[]) {
    return posts.some(
      (post) => !post.parentPostId && !post.deletedAt && this._hasReleaseId(post)
    );
  }

  private _isLegacyLinkedinComment(
    post: Post,
    providerIdentifier: string
  ): boolean {
    return (
      !post.deletedAt &&
      !!post.parentPostId &&
      (providerIdentifier === 'linkedin' ||
        providerIdentifier === 'linkedin-page') &&
      isLegacyLinkedinCommentId(post.releaseId)
    );
  }

  private _releasesForPost(post: Post): ReleaseTarget[] {
    const releases: ReleaseTarget[] = [];
    if (this._hasReleaseId(post)) {
      releases.push({
        releaseId: post.releaseId!,
        releaseURL: post.releaseURL,
      });
    }

    for (const release of this._parseAdditionalReleases(post.additionalReleases)) {
      if (release.releaseId === 'missing') continue;
      if (releases.some((existing) => existing.releaseId === release.releaseId)) {
        continue;
      }
      releases.push(release);
    }

    return releases;
  }

  private _parseAdditionalReleases(value: unknown): ReleaseTarget[] {
    if (!Array.isArray(value)) return [];
    const releases: ReleaseTarget[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const releaseId =
        typeof record.postId === 'string'
          ? record.postId
          : typeof record.releaseId === 'string'
            ? record.releaseId
            : '';
      if (!releaseId) continue;
      releases.push({
        releaseId,
        releaseURL:
          typeof record.releaseURL === 'string' ? record.releaseURL : null,
      });
    }
    return releases;
  }

  /**
   * A multi-object publish from before release retention only stored the final
   * platform id. The missing ids cannot be recovered, so report the post as
   * partially deleted instead of claiming the whole group was removed.
   *
   * Keep the media-count check provider-independent so later fixes (for example
   * Telegram albums) only need to add their provider/format condition here.
   */
  private _manualCleanupResult(post: PostWithIntegration): ReleaseResult | null {
    if (
      post.state !== 'PUBLISHED' ||
      !this._hasReleaseId(post) ||
      this._parseAdditionalReleases(post.additionalReleases).length > 0 ||
      this._mediaCount(post.image) <= 1
    ) {
      return null;
    }

    if (post.integration.providerIdentifier === 'telegram') {
      // An album published before Postmill retained every message id stored
      // only the first message. The sibling ids cannot be guessed safely, so
      // keep the local post and ask for the rest to be removed in Telegram.
      if (post.releaseId!.includes(',')) {
        return null;
      }
      return {
        postId: post.id,
        releaseId: post.releaseId!,
        releaseURL: post.releaseURL,
        status: 'failed',
        code: 'manual_cleanup_required_telegram',
        message: ERROR_MESSAGES.manual_cleanup_required_telegram,
      };
    }

    const settings = this._parseSettings(post.settings);
    if (
      post.integration.providerIdentifier !== 'facebook' ||
      settings.post_type !== 'story'
    ) {
      return null;
    }

    return {
      postId: post.id,
      releaseId: post.releaseId!,
      releaseURL: post.releaseURL,
      status: 'failed',
      code: 'manual_cleanup_required',
      message: ERROR_MESSAGES.manual_cleanup_required,
    };
  }

  private _mediaCount(image: string | null): number {
    if (!image) return 0;
    try {
      const media = JSON.parse(image);
      return Array.isArray(media) ? media.length : 0;
    } catch {
      return 0;
    }
  }

  private async _deleteRelease(
    post: PostWithIntegration,
    posts: PostWithIntegration[],
    provider: SocialProvider,
    dispatcher: Dispatcher | undefined,
    integration: Integration,
    refreshState: ChannelRefreshState,
    release: ReleaseTarget,
    canRetry = true
  ): Promise<ReleaseResult> {
    try {
      const result = await runWithVpnDispatcher(dispatcher, async () => {
        await this._refreshChannelTokenIfNeeded(integration, refreshState);

        const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
          integration,
          await this._integrationManager.requireClientInformation(
            integration.providerIdentifier,
            integration.organizationId,
            integration.providerConfigId
          ).catch(() => undefined)
        );
        const parentReleaseId = post.parentPostId
          ? posts.find((candidate) => candidate.id === post.parentPostId)?.releaseId ??
            undefined
          : undefined;
        const rootReleaseId = posts.find(
          (candidate) =>
            candidate.integrationId === post.integrationId && !candidate.parentPostId
        )?.releaseId ?? undefined;

        return provider.deletePost!(
          integration.internalId,
          integration.token,
          {
            id: post.id,
            releaseId: release.releaseId,
            parentReleaseId,
            rootReleaseId,
            settings: this._parseSettings(post.settings),
            releaseURL: release.releaseURL,
          },
          integration,
          clientInformation
        );
      });

      return {
        postId: post.id,
        releaseId: release.releaseId,
        releaseURL: release.releaseURL,
        status: result.status,
      };
    } catch (error) {
      if (
        canRetry &&
        !refreshState.attempted &&
        (error instanceof RefreshTokenError ||
          (this._errorStatus(error) === 401 && !!post.integration.refreshToken))
      ) {
        try {
          await runWithVpnDispatcher(dispatcher, () =>
            this._refreshChannelToken(integration, refreshState)
          );
        } catch (refreshError) {
          const code = this._errorCode(refreshError);
          return {
            postId: post.id,
            releaseId: release.releaseId,
            releaseURL: release.releaseURL,
            status: 'failed',
            code,
            message: ERROR_MESSAGES[code],
          };
        }
        return this._deleteRelease(
          post,
          posts,
          provider,
          dispatcher,
          integration,
          refreshState,
          release,
          false
        );
      }
      const code = this._errorCode(error);
      this._logger.warn(
        `Remote deletion failed for post ${post.id} (${integration.providerIdentifier}): ${code}`
      );
      return {
        postId: post.id,
        releaseId: release.releaseId,
        releaseURL: release.releaseURL,
        status: 'failed',
        code,
        message: ERROR_MESSAGES[code],
      };
    }
  }

  private async _refreshChannelTokenIfNeeded(
    integration: Integration,
    refreshState: ChannelRefreshState
  ): Promise<void> {
    if (refreshState.attempted) return;
    if (
      integration.tokenExpiration &&
      integration.tokenExpiration.getTime() <= Date.now()
    ) {
      await this._refreshChannelToken(integration, refreshState);
    }
  }

  private async _refreshChannelToken(
    integration: Integration,
    refreshState: ChannelRefreshState
  ): Promise<void> {
    refreshState.attempted = true;
    const refreshed = await this._refreshIntegrationService.refresh(integration);
    if (!refreshed) {
      throw new RemoteDeletionError(
        'reconnect_required',
        ERROR_MESSAGES.reconnect_required
      );
    }
    if (!refreshed.accessToken) {
      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration
      );
      throw new RemoteDeletionError(
        'reconnect_required',
        ERROR_MESSAGES.reconnect_required
      );
    }
    integration.token = refreshed.accessToken;
    if (refreshed.refreshToken) {
      integration.refreshToken = refreshed.refreshToken;
    }
    if (refreshed.expiresIn) {
      integration.tokenExpiration = new Date(
        Date.now() + refreshed.expiresIn * 1000
      );
    }
  }

  private _parseSettings(settings: string | null) {
    if (!settings) return {};
    try {
      return JSON.parse(settings);
    } catch {
      return {};
    }
  }

  private _errorStatus(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const candidate = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      response?: { status?: unknown; statusCode?: unknown };
    };
    return [
      candidate.status,
      candidate.statusCode,
      candidate.code,
      candidate.response?.status,
      candidate.response?.statusCode,
    ].find((value): value is number => typeof value === 'number');
  }

  private _errorCode(error: unknown): RemoteDeletionErrorCode {
    if (error instanceof RemoteDeletionError) return error.code;
    if (error instanceof SocialRateLimitError) return 'rate_limited';
    if (error instanceof RefreshTokenError) return 'reconnect_required';
    const status = this._errorStatus(error);
    if (status === 401) return 'reconnect_required';
    if (status === 403) return 'permission_denied';
    if (status === 429) return 'rate_limited';
    if (status && status >= 500) return 'provider_unavailable';
    if (error instanceof BadBodyError) return 'provider_rejected';
    if (isTransportTimeout(error)) {
      return 'provider_unavailable';
    }
    return 'unknown';
  }

  private async _recordAudit(
    orgId: string,
    userId: string,
    group: string,
    outcome: 'deleted' | 'partial' | 'failed',
    releases: ReleaseResult[]
  ) {
    try {
      await this._auditService.record({
        orgId,
        userId,
        action: 'post.remote-delete',
        resource: 'post-group',
        resourceId: group,
        metadata: {
          outcome,
          releaseCount: releases.length,
          deletedCount: releases.filter((release) => release.status === 'deleted').length,
          alreadyDeletedCount: releases.filter(
            (release) => release.status === 'already_deleted'
          ).length,
          failedCount: releases.filter((release) => release.status === 'failed').length,
        },
      });
    } catch {
      this._logger.warn(`Failed to audit remote deletion for group ${group}`);
    }
  }
}
