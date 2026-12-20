import {
  BadRequestException,
  ConflictException,
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { PostValidationException } from '@postmill-ai/nestjs-libraries/errors/post-validation.exception';
import { PARENT_COMMENT_ANALYTICS_PROVIDER_IDS } from '@postmill-ai/provider-kernel';
import { isSafePublicHttpsUrl } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { PostsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import { CreatePostDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.post.dto';
import { UpdatePostMetadataDto } from '@postmill-ai/nestjs-libraries/dtos/posts/update-post-metadata.dto';
import { sanitizeProviderSettings } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/sanitize.settings';
import { ValidatePostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/validate.posts.dto';
import { BulkCreatePostsDto, BulkCreatePostRowDto } from '@postmill-ai/nestjs-libraries/dtos/posts/bulk.create.posts.dto';
import dayjs from 'dayjs';
import { createHash, randomInt } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { CampaignsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.repository';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { effectivePlanLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import {
  Integration,
  Post,
  CreationMethod,
  Prisma,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { shuffle } from 'lodash';
import { CreateGeneratedPostsDto } from '@postmill-ai/nestjs-libraries/dtos/generator/create.generated.posts.dto';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import type { PostRelease } from '@postmill-ai/provider-kernel';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import isoWeek from 'dayjs/plugin/isoWeek';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';
import { isShortLinkUrl } from '@postmill-ai/nestjs-libraries/short-linking/short-link-url';
import { CreateTagDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.tag.dto';
import {
  minifyPostsList,
  minifyPosts,
} from '@postmill-ai/helpers/utils/posts.list.minify';
import sharp from 'sharp';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { isStoragePathWithinPrefixes } from '@postmill-ai/nestjs-libraries/upload/storage-path';
import { Readable } from 'stream';
import { OpenaiService } from '@postmill-ai/nestjs-libraries/openai/openai.service';
dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(isoWeek);
import * as Sentry from '@sentry/nestjs';
import { RagService } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { appendUtmToUrl } from '@postmill-ai/nestjs-libraries/utils/utm';
import { AnalyticsData } from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  postAnalyticsFailureKey,
  postAnalyticsFailureTtlSeconds,
} from '@postmill-ai/nestjs-libraries/analytics/post-analytics.cache';
import { normalizeMetric, pickPostCounters, POST_COUNTER_METRICS } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import {
  hasPostableMediaExtension,
  POSTABLE_MEDIA_EXTENSIONS,
} from '@postmill-ai/helpers/upload-limits.client';
import { stripLinks } from '@postmill-ai/helpers/utils/strip.links';
import { readOrFetch } from '@postmill-ai/helpers/utils/read.or.fetch';
import {
  isHttpMediaUrl,
  resolveUploadPath,
  toPublicUploadUrl,
} from '@postmill-ai/helpers/utils/media.path';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { weightedLength } from '@postmill-ai/helpers/utils/count.length';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';

type PostWithConditionals = Post & {
  integration?: Integration;
  childrenPost: Post[];
};

// Calendar enrichment asks for the latest counters, so it uses a fixed window
// (matching the default post-detail window) rather than Date.now().
const CALENDAR_ANALYTICS_DAYS = 30;

// Post-creation idempotency: one composer submit that is retried after an
// ambiguous 502/504 must not mint a second group (or publish twice). The
// completed response is replayed for the same route+org+key for a bounded day.
const CREATE_IDEMPOTENCY_TTL_SECONDS = 86400;
// An in-flight claim is held for a short time so a process that dies mid-create
// (or a restart) does not block the key for the full completed-response TTL.
const CREATE_IDEMPOTENCY_PENDING_TTL_SECONDS = 900;
const CREATE_IDEMPOTENCY_MAX_KEY_LENGTH = 200;

type CreateIdempotencyRoute = 'posts' | 'campaign-drafts';

type CreateIdempotencyRecord = {
  status: 'pending' | 'completed';
  fingerprint: string;
  result?: any[];
};

export interface FindFreeDateTimeOptions {
  integrationIds?: string[];
  timezone?: string;
}

export interface CreatePostOptions {
  /**
   * Campaign copy only: drop a media item that no longer resolves to an owned
   * File row instead of failing the whole draft. Callers that write a post
   * from user input must not set this.
   */
  onUnresolvedMedia?: (item: any) => void;
}

const LEGACY_POSTING_TIMES = [120, 400, 700];
const LOCAL_DAYTIME_POSTING_TIMES = [560, 850, 1140];

const isLegacyPostingSchedule = (times: number[]) =>
  times.length === LEGACY_POSTING_TIMES.length &&
  LEGACY_POSTING_TIMES.every((time) => times.includes(time));

type PreflightFinding = {
  code: string;
  severity: 'block' | 'check';
  integrationId: string;
  providerIdentifier: string;
  field?: string;
  params: Record<string, unknown>;
};

const isMissingMediaProviderError = (message: string) =>
  /should have at least one media|requires at least one (?:media|image)|need one media|requires one item|no video\s*\/\s*images selected|requires a video file|attach a video or an image|must attached exactly one media file/i.test(
    message
  );

const isMediaProviderError = (message: string) =>
  /\b(?:media|images?|videos?|attachments?|mp4|carousel|thumbnails?)\b|requires one item/i.test(
    message
  );

@Injectable()
export class PostsService {
  constructor(
    private _postRepository: PostsRepository,
    // layering: sanctioned leaf-read of AnalyticsRepository (AnalyticsService → PostsService, routing up would cycle)
    private _analyticsRepository: AnalyticsRepository,
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _fileService: FileService,
    private _shortLinkService: ShortLinkService,
    private _openaiService: OpenaiService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _ragService: RagService,
    private _storageService: StorageService,
    // layering: sanctioned leaf-read of CampaignsRepository (CampaignsService → PostsService, routing up would cycle)
    private _campaignsRepository: CampaignsRepository,
    private _auditService: AuditService,
    @Inject(forwardRef(() => SubscriptionService))
    private _subscriptionService: SubscriptionService,
    private _brandsService: BrandsService,
    private _notificationService: NotificationService,
    private _channelEgressService?: ChannelEgressService,
  ) {}

  // Live post-analytics fetches (and the refresh they can trigger) are channel
  // egress, so they must use the channel VPN exactly like publishing does.
  private _runWithChannelEgress<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration, operation)
      : operation();
  }

  private _assertNotImported(post?: Pick<Post, 'creationMethod'> | null) {
    if (post?.creationMethod === CreationMethod.IMPORT) {
      throw new BadRequestException('Imported posts are read-only');
    }
  }

  private async _assertGroupNotImported(orgId: string, group: string) {
    const posts = await this._postRepository.getPostsByGroup(orgId, group);
    posts.forEach((post) => this._assertNotImported(post));
  }

  searchForMissingThreeHoursPosts() {
    return this._postRepository.searchForMissingThreeHoursPosts();
  }

  // KAN-1084: rows past the automatic recovery window become retryable ERROR.
  flagAgedOutQueueAsError() {
    return this._postRepository.flagAgedOutQueueAsError();
  }

  flagAgedOutPublishingAsError() {
    return this._postRepository.flagAgedOutPublishingAsError();
  }

  // 0.7 follow-up + KAN-948: recover posts orphaned in the PUBLISHING claim
  // without re-queueing ones that may already have published (see repository).
  recoverStalePublishing() {
    return this._postRepository.recoverStalePublishing();
  }

  updatePost(
    id: string,
    postId: string,
    releaseURL: string,
    orgId: string,
    settings?: Record<string, any>,
    additionalReleases?: PostRelease[]
  ) {
    return this._postRepository.updatePost(
      id,
      postId,
      releaseURL,
      orgId,
      settings,
      additionalReleases
    );
  }

  updatePostSettings(id: string, settings: string, orgId: string) {
    return this._postRepository.updatePostSettings(id, settings, orgId);
  }

  savePartialPost(
    id: string,
    releaseId: string,
    releaseURL: string,
    orgId: string
  ) {
    return this._postRepository.savePartialPost(
      id,
      releaseId,
      releaseURL,
      orgId
    );
  }

  async getMissingContent(
    orgId: string,
    postId: string,
    forceRefresh = false
  ): Promise<{ id: string; url: string }[]> {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.releaseId !== 'missing') {
      return [];
    }

    // Unchecked lookup: analytics/missing-content operate on an already-connected
    // channel and must keep working even if the provider was later disabled for
    // new connections (the gated getSocialIntegration would throw a 404 here).
    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        post.integration.providerIdentifier,
        post.integration.providerVersion ?? undefined
      );

    if (!integrationProvider?.missing) {
      return [];
    }

    const getIntegration = post.integration!;

    if (
      dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) ||
      forceRefresh
    ) {
      const data = await this._runWithChannelEgress(getIntegration, () =>
        this._refreshIntegrationService.refresh(getIntegration)
      );
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return [];
      }
    }

    try {
      return await this._runWithChannelEgress(getIntegration, () =>
        integrationProvider.missing(
          getIntegration.internalId,
          getIntegration.token
        )
      );
    } catch (e) {
      Logger.warn(`getMissingContent error: ${(e as Error)?.message}`);
      if (e instanceof RefreshTokenError && !forceRefresh) {
        return this.getMissingContent(orgId, postId, true);
      }
    }

    return [];
  }

  async getPostById(postId: string, orgId: string) {
    return this._postRepository.getPostById(postId, orgId);
  }

  async getPostRootsByGroup(orgId: string, group: string) {
    return this._postRepository.getPostRootsByGroup(orgId, group);
  }

  updateCommentCount(postId: string, count: number, orgId: string) {
    return this._postRepository.updateCommentCount(postId, count, orgId);
  }

  async updateReleaseId(orgId: string, postId: string, releaseId: string) {
    this._assertNotImported(
      await this._postRepository.getPostById(postId, orgId)
    );
    return this._postRepository.updateReleaseId(postId, orgId, releaseId);
  }

  async checkPostAnalytics(
    orgId: string,
    postId: string,
    date: number,
    forceRefresh = false
  ): Promise<AnalyticsData[] | { missing: true }> {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || !post.releaseId) {
      return [];
    }

    if (post.releaseId === 'missing') {
      return { missing: true };
    }

    // Comment-object thread children cannot be queried as posts. Analytics is
    // always empty for them, so skip the provider call entirely (Facebook keeps
    // these ids in comment sync, where `GET /{comment-id}/comments` returns the
    // replies, but `/insights` does not accept comment ids).
    if (
      post.parentPostId &&
      PARENT_COMMENT_ANALYTICS_PROVIDER_IDS.includes(
        post.integration.providerIdentifier
      )
    ) {
      return [];
    }

    // Unchecked lookup: see getMissingContent above — keep analytics working for
    // already-connected channels whose provider was later disabled.
    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        post.integration.providerIdentifier,
        post.integration.providerVersion ?? undefined
      );

    if (!integrationProvider?.postAnalytics) {
      return [];
    }

    const getIntegration = post.integration!;
    const cacheKey = `integration:${orgId}:${post.id}:${date}`;
    const failureKey = postAnalyticsFailureKey(orgId, post.id, date);
    const markFailed = async () => {
      try {
        await ioRedis.set(
          failureKey,
          '1',
          'EX',
          postAnalyticsFailureTtlSeconds()
        );
      } catch {
        // Best-effort backoff marker; a Redis outage must not break the read.
      }
    };

    if (!forceRefresh && (await ioRedis.get(failureKey))) {
      return [];
    }

    if (
      dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) ||
      forceRefresh
    ) {
      let data: any;
      try {
        data = await this._runWithChannelEgress(getIntegration, () =>
          this._refreshIntegrationService.refresh(getIntegration)
        );
      } catch (e) {
        Logger.warn(
          `checkPostAnalytics refresh error: ${(e as Error)?.message}`
        );
        await markFailed();
        return [];
      }
      if (!data) {
        await markFailed();
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        await markFailed();
        return [];
      }
    }

    const getIntegrationData = await ioRedis.get(cacheKey);
    if (getIntegrationData) {
      if (forceRefresh) {
        try {
          await ioRedis.del(failureKey);
        } catch {
          // Best-effort cleanup.
        }
      }
      return JSON.parse(getIntegrationData);
    }

    try {
      const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
        getIntegration,
        await this._integrationManager.requireClientInformation(
          getIntegration.providerIdentifier,
          getIntegration.organizationId,
          getIntegration.providerConfigId
        ).catch(() => undefined)
      );

      const loadAnalytics = await this._runWithChannelEgress(
        getIntegration,
        () =>
          integrationProvider.postAnalytics(
            getIntegration.internalId,
            getIntegration.token,
            post.releaseId,
            date,
            clientInformation
          )
      );
      await ioRedis.set(
        cacheKey,
        JSON.stringify(loadAnalytics),
        'EX',
        !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
          ? 1
          : 3600
      );
      try {
        await ioRedis.del(failureKey);
      } catch {
        // Best-effort cleanup.
      }
      return loadAnalytics;
    } catch (e) {
      Logger.warn(`checkPostAnalytics error: ${(e as Error)?.message}`);
      await markFailed();
      if (e instanceof RefreshTokenError && !forceRefresh) {
        return this.checkPostAnalytics(orgId, postId, date, true);
      }
    }

    return [];
  }

  async enrichPostsWithLatestStats(orgId: string, posts: any[]) {
    const disableX = !!process.env.DISABLE_X_ANALYTICS;

    const qualifyingPosts = posts.filter((p) => {
      if (p.lastViews !== null && p.lastViews !== undefined) return false;
      if (p.lastLikes !== null && p.lastLikes !== undefined) return false;
      if (p.lastComments !== null && p.lastComments !== undefined) return false;
      if (p.state !== 'PUBLISHED') return false;
      if (!p.releaseId || p.releaseId === 'missing') return false;
      if (disableX && p.integration?.providerIdentifier === 'x') return false;
      return true;
    });

    if (!qualifyingPosts.length) return;

    const postIds = qualifyingPosts.map((p) => p.id);
    if (!postIds.length) return;

    const latestByPost: Record<string, Record<string, number>> = {};

    try {
      const snapshots = await this._analyticsRepository.getLatestPostSnapshots(
        orgId,
        postIds,
        POST_COUNTER_METRICS
      );

      for (const snap of snapshots) {
        if (!latestByPost[snap.postId]) {
          latestByPost[snap.postId] = {};
        }
        if (!(snap.metric in latestByPost[snap.postId])) {
          latestByPost[snap.postId][snap.metric] = snap.value;
        }
      }

      for (const post of qualifyingPosts) {
        const metrics = latestByPost[post.id];
        if (!metrics) continue;
        const counters = pickPostCounters(metrics);
        if (counters.views !== undefined) post.lastViews = counters.views;
        if (counters.likes !== undefined) post.lastLikes = counters.likes;
        if (counters.comments !== undefined) {
          post.lastComments = counters.comments;
        }
      }
    } catch (e) {
      Logger.warn(`enrichPostsWithLatestStats error: ${(e as Error)?.message}`);
    }

    // Second tier: live fallback for posts still missing metrics after the snapshot pass
    const residualPosts = qualifyingPosts.filter((p) => {
      const metrics = latestByPost[p.id];
      if (!metrics) return true;
      // Use the same canonical resolver as the snapshot pass so a post resolved
      // from favorites/reactions/impressions/replies does not hit the provider.
      const counters = pickPostCounters(metrics);
      return (
        counters.views === undefined &&
        counters.likes === undefined &&
        counters.comments === undefined
      );
    });

    if (residualPosts.length > 0) {
      const cap = 10;
      const batch = residualPosts.slice(0, cap);
      await Promise.allSettled(
        batch.map(async (post) => {
          try {
            const result = await this.checkPostAnalytics(
              orgId,
              post.id,
              CALENDAR_ANALYTICS_DAYS
            );
            if (!Array.isArray(result)) return;

            // Mirror the snapshot pipeline (analytics.activity): normalize each
            // provider label to a canonical metric, then take the latest data point.
            const latestByMetric: Record<string, number> = {};
            for (const entry of result) {
              const canonical = normalizeMetric(
                post.integration?.providerIdentifier,
                entry.label
              );
              if (!canonical || canonical in latestByMetric) continue;

              let latest: { total: string; date: string } | undefined;
              for (const point of entry.data ?? []) {
                if (!latest || dayjs(point.date).isAfter(dayjs(latest.date))) {
                  latest = point;
                }
              }
              if (!latest) continue;

              const val = parseFloat(String(latest.total));
              if (isNaN(val)) continue;
              latestByMetric[canonical] = val;
            }

            const counters = pickPostCounters(latestByMetric);
            if (counters.views !== undefined) post.lastViews = counters.views;
            if (counters.likes !== undefined) post.lastLikes = counters.likes;
            if (counters.comments !== undefined) {
              post.lastComments = counters.comments;
            }
          } catch {
            // Best-effort — individual failures don't reject the batch
          }
        })
      );
    }
  }

  async getStatistics(orgId: string, id: string) {
    const getPost = await this.getPostsRecursively(id, true, orgId, true);
    const content = getPost.map((p) => p.content);
    const shortLinksTracking = await this._shortLinkService.getStatistics(
      orgId,
      content
    );

    return {
      clicks: shortLinksTracking,
    };
  }

  async mapTypeToPost(
    body: CreatePostDto,
    organization: string,
    replaceDraft: boolean = false
  ): Promise<CreatePostDto> {
    if (
      body.type !== 'draft' &&
      !body?.posts?.every((p) => p?.integration?.id)
    ) {
      throw new BadRequestException('All posts must have an integration id');
    }

    const mappedValues = {
      ...body,
      type: replaceDraft && body.type !== 'draft' ? 'schedule' : body?.type,
      posts: await Promise.all(
        body?.posts?.map(async (post) => {
          if (body.type === 'draft' && !post.integration?.id) {
            return {
              ...post,
              type: 'draft',
              settings: post.settings || {},
            };
          }

          const integration = await this._integrationService.getIntegrationById(
            organization,
            post.integration!.id
          );

          if (!integration) {
            throw new BadRequestException(
              `Integration with id ${post.integration.id} not found`
            );
          }

          return {
            type: replaceDraft && body.type !== 'draft' ? 'schedule' : body?.type,
            ...post,
            settings: {
              // Strip settings keys the provider does not support (shared composer
              // fields leak e.g. `firstComment`/`thread_finisher` into every
              // provider's form values) before persisting, then pin the
              // discriminator to the integration's real provider identifier.
              ...sanitizeProviderSettings(
                integration.providerIdentifier,
                post.settings
              ),
              __type: integration.providerIdentifier,
            },
          };
        }) || []
      ),
    };

    const validationPipe = new ValidationPipe({
      skipMissingProperties: false,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    });

    return await validationPipe.transform(mappedValues, {
      type: 'body',
      metatype: CreatePostDto,
    });
  }

  async getPostsRecursively(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean
  ): Promise<PostWithConditionals[]> {
    const post = await this._postRepository.getPost(
      id,
      orgId || '',
      includeIntegration,
      isFirst
    );

    if (!post) {
      return [];
    }

    return [
      post!,
      ...(post?.childrenPost?.length
        ? await this.getPostsRecursively(
            post?.childrenPost?.[0]?.id,
            false,
            orgId,
            false
          )
        : []),
    ];
  }

  async getPosts(
    orgId: string,
    query: GetPostsDto,
    options: { complete?: boolean } = {},
  ) {
    return this._postRepository.getPosts(orgId, query, undefined, options);
  }

  async getPostsMinified(orgId: string, query: GetPostsDto, userId?: string) {
    const posts = await this._postRepository.getPosts(orgId, query, userId);
    if (posts?.length) {
      await this.enrichPostsWithLatestStats(orgId, posts);
    }
    return minifyPosts({ posts });
  }

  async getUndatedDrafts(orgId: string) {
    return minifyPosts({
      posts: await this._postRepository.getUndatedDrafts(orgId),
    });
  }

  async getPostsList(orgId: string, query: GetPostsListDto, userId?: string) {
    return minifyPostsList(
      await this._postRepository.getPostsList(orgId, query, userId)
    );
  }

  async setGroupColor(orgId: string, group: string, color: string | null) {
    await this._assertGroupNotImported(orgId, group);
    return this._postRepository.setGroupColor(orgId, group, color);
  }

  /**
   * Resolve a client-supplied media item to an owned File row or an absolute
   * http(s) URL. A path that does not resolve to the caller's organization is
   * rejected — never read a filesystem path straight from the request body.
   *
   * `onUnresolvedMedia` is only supplied by the campaign-copy flow: a draft
   * whose file was permanently deleted must still be copied, without that
   * image, instead of being dropped silently. Every other caller omits it and
   * keeps the strict 400.
   */
  private async _resolveOwnedMedia(
    orgId: string,
    item: any,
    onUnresolvedMedia?: (item: any) => void
  ) {
    const rawPath = typeof item?.path === 'string' ? item.path : '';
    const fileId = typeof item?.id === 'string' ? item.id : '';

    if (fileId) {
      const file = await this._fileService.getFileById(orgId, fileId);
      if (file?.path) {
        return this._mediaFromFile(item, file);
      }
    }

    // External media is fetched through safeFetch by readOrFetch; it never
    // touches this server's disk. When an id was supplied but did not resolve,
    // a URL on this deployment's own storage is still rejected: otherwise an id
    // from another organization could reference its upload by public URL.
    if (isHttpMediaUrl(rawPath)) {
      if (fileId) {
        const ownStorageUrl = await this._isOwnStorageMediaUrl(orgId, rawPath);
        if (ownStorageUrl) {
          const file = await this._fileService.getFileByPath(orgId, rawPath);
          if (file?.path) {
            return this._mediaFromFile(item, file);
          }
          return this._unresolvedMedia(item, onUnresolvedMedia);
        }
      }
      return { ...item, path: rawPath, url: rawPath };
    }

    if (rawPath) {
      const file = await this._fileService.getFileByPath(orgId, rawPath);
      if (file?.path) {
        return this._mediaFromFile(item, file);
      }
    }

    return this._unresolvedMedia(item, onUnresolvedMedia);
  }

  private _unresolvedMedia(
    item: any,
    onUnresolvedMedia?: (item: any) => void
  ) {
    if (onUnresolvedMedia) {
      onUnresolvedMedia(item);
      return null;
    }
    throw this._mediaNotOwnedError();
  }

  private async _isOwnStorageMediaUrl(orgId: string, url: string) {
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    if (frontendUrl && url.startsWith(`${frontendUrl}/uploads/`)) {
      return true;
    }
    try {
      const prefixes =
        (await this._storageService?.getOrgStoragePublicPrefixes?.(orgId)) || [];
      return isStoragePathWithinPrefixes(url, prefixes);
    } catch {
      return false;
    }
  }

  private _mediaNotOwnedError() {
    return new BadRequestException(
      'Media must be an uploaded file in this organization or an absolute http(s) URL'
    );
  }

  private _mediaFromFile(item: any, file: any) {
    return {
      ...item,
      id: file.id || item?.id,
      path: file.path,
      ...(file.thumbnail && !item?.thumbnail
        ? { thumbnail: file.thumbnail }
        : {}),
      ...(file.alt && !item?.alt ? { alt: file.alt } : {}),
    };
  }

  async updateMedia(id: string, imagesList: any[], convertToJPEG = false, orgId: string) {
    // This runs on stored posts (getPost, publish, public API, agent tools), so
    // it must not re-check ownership: a File row deleted after scheduling would
    // otherwise make the post impossible to open. Writes are gated by
    // createPost; every local read below is still confined by resolveUploadPath.
    try {
      let imageUpdateNeeded = false;
      const getImageList = await Promise.all(
        (
          await Promise.all(
            (imagesList || []).map(async (p: any) => {
              if (!p.path && p.id) {
                imageUpdateNeeded = true;
                return this._fileService.getFileById(orgId, p.id);
              }

              return p;
            })
          )
        )
          .map((m) => {
            const remote = isHttpMediaUrl(m.path);
            return {
              ...m,
              url: remote ? m.path : toPublicUploadUrl(m.path),
              type: 'image',
              path: remote ? m.path : resolveUploadPath(m.path),
            };
          })
          .map(async (m) => {
            if (!convertToJPEG) {
              return m;
            }

            if (hasExtension(m.path, 'png')) {
              imageUpdateNeeded = true;
              const imageBuffer = Buffer.from(await readOrFetch(m.path));

              // Use sharp to get the metadata of the image
              const buffer = await sharp(imageBuffer)
                .jpeg({ quality: 100 })
                .toBuffer();

              const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
              const { path, originalname } = adapter
                ? await adapter.uploadFile({
                    buffer,
                    mimetype: 'image/jpeg',
                    size: buffer.length,
                    path: '',
                    fieldname: '',
                    destination: '',
                    stream: new Readable(),
                    filename: '',
                    originalname: '',
                    encoding: '',
                  })
                : { path: '', originalname: '' };

              if (!path) {
                return m;
              }

              const remote = isHttpMediaUrl(path);
              return {
                ...m,
                name: originalname,
                url: remote ? path : toPublicUploadUrl(path),
                type: 'image',
                path: remote ? path : resolveUploadPath(path),
              };
            }

            return m;
          })
      );

      if (imageUpdateNeeded) {
        await this._postRepository.updateImages(
          id,
          JSON.stringify(getImageList),
          orgId
        );
      }

      return getImageList;
    } catch (err: any) {
      return imagesList;
    }
  }

  async getPostGroupDebugExport(orgId: string, group: string) {
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    if (!loadAll.length) {
      throw new NotFoundException('Post not found');
    }
    const errors = await this._postRepository.getErrorsByPostIds(
      loadAll.map((p) => p.id)
    );
    const posts = this._stripIntegrationSecrets(
      this.arrangePostsByGroup(loadAll, undefined)
    );
    const rootPost = posts[0] as any;

    return {
      type: 'draft' as const,
      shortLink: false,
      date: rootPost.publishDate?.toISOString(),
      tags:
        rootPost.tags?.map((t: any) => ({
          value: t.tag.id,
          label: t.tag.name,
        })) || [],
      posts: [
        {
          integration: { id: 'REPLACE_WITH_LOCAL_INTEGRATION_ID' },
          group: rootPost.group,
          settings: JSON.parse(rootPost.settings || '{}'),
          value: posts.map((post) => ({
            content: post.content,
            image: JSON.parse(post.image || '[]'),
            delay: post.delay || 0,
          })),
        },
      ],
      _debug: {
        providerIdentifier: rootPost.integration?.providerIdentifier,
        providerName: rootPost.integration?.name,
        state: rootPost.state,
        error: rootPost.error,
        errors: errors.map((e) => ({
          message: e.message,
          platform: e.platform,
          body: e.body,
          createdAt: e.createdAt,
        })),
        originalGroup: group,
        originalPublishDate: rootPost.publishDate,
        exportedAt: new Date().toISOString(),
      },
    };
  }

  async getPostsByGroup(orgId: string, group: string) {
    const convertToJPEG = false;
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    const posts = this._stripIntegrationSecrets(
      this.arrangePostsByGroup(loadAll, undefined)
    );
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    return {
      group: posts[0].group,
      posts: await Promise.all(
        (posts || []).map(async (post) => ({
          ...post,
          analyticsUpdatedAt: post.analyticsSnapshots?.[0]?.createdAt || null,
          analyticsSnapshots: undefined,
          image: await this.updateMedia(
            post.id,
            JSON.parse(post.image || '[]'),
            convertToJPEG,
            orgId
          ),
        }))
      ),
      integrationPicture: posts[0]?.integration?.picture,
      integration: posts[0].integrationId,
      settings: JSON.parse(posts[0].settings || '{}'),
    };
  }

  arrangePostsByGroup(all: any, parent?: string): PostWithConditionals[] {
    const findAll = all
      .filter((p: any) =>
        !parent ? !p.parentPostId : p.parentPostId === parent
      )
      .map(({ integration, ...all }: any) => ({
        ...all,
        ...(!parent ? { integration } : {}),
      }));

    return [
      ...findAll,
      ...(findAll.length
        ? findAll.flatMap((p: any) => this.arrangePostsByGroup(all, p.id))
        : []),
    ];
  }

  /**
   * Re-project each post's decrypted `integration` down to safe display fields
   * before returning it over HTTP. The repo layer (and `getPostsRecursively`)
   * decrypt `token`/`refreshToken` for the Inngest publisher, which shares
   * `repository.getPost` — those secrets must never leave the server. Mirrors
   * the calendar list `select`. Strip here, never in the repo.
   */
  private _stripIntegrationSecrets(posts: any[]): any[] {
    return (posts || []).map((post) => {
      if (!post?.integration) {
        return post;
      }
      const {
        id,
        providerIdentifier,
        providerConfigId,
        refreshNeeded,
        name,
        picture,
        profile,
      } = post.integration;
      return {
        ...post,
        integration: {
          id,
          providerIdentifier,
          providerName: this._integrationManager.getSocialProviderName(
            providerIdentifier
          ),
          providerConfigId,
          refreshNeeded,
          name,
          picture,
          profile,
        },
      };
    });
  }

  async getPost(orgId: string, id: string, convertToJPEG = false) {
    const posts = this._stripIntegrationSecrets(
      await this.getPostsRecursively(id, true, orgId, true)
    );
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    const list = {
      group: posts?.[0]?.group,
      posts: await Promise.all(
        (posts || []).map(async (post) => ({
          ...post,
          analyticsUpdatedAt: post.analyticsSnapshots?.[0]?.createdAt || null,
          analyticsSnapshots: undefined,
          image: await this.updateMedia(
            post.id,
            JSON.parse(post.image || '[]'),
            convertToJPEG,
            orgId
          ),
        }))
      ),
      integrationPicture: posts[0]?.integration?.picture,
      integration: posts[0].integrationId,
      settings: JSON.parse(posts[0].settings || '{}'),
    };

    return list;
  }

  async getOldPosts(
    orgId: string,
    date: string,
    options?: { take?: number; page?: number }
  ) {
    return this._postRepository.getOldPosts(orgId, date, options);
  }

  public async updateTags(orgId: string, post: Post[]): Promise<Post[]> {
    const plainText = JSON.stringify(post);
    const extract = Array.from(
      plainText.match(/\(post:[a-zA-Z0-9-_]+\)/g) || []
    );
    if (!extract.length) {
      return post;
    }

    const ids = (extract || []).map((e) =>
      e.replace('(post:', '').replace(')', '')
    );
    const urls = await this._postRepository.getPostUrls(orgId, ids);
    const newPlainText = ids.reduce((acc, value) => {
      const findUrl = urls?.find?.((u) => u.id === value)?.releaseURL || '';
      return acc.replace(
        new RegExp(`\\(post:${value}\\)`, 'g'),
        findUrl.split(',')[0]
      );
    }, plainText);

    return this.updateTags(orgId, JSON.parse(newPlainText) as Post[]);
  }

  public async checkInternalPlug(
    integration: Integration,
    orgId: string,
    id: string,
    settings: any
  ) {
    const plugs = Object.entries(settings).filter(([key]) => {
      return key.indexOf('plug-') > -1;
    });

    if (plugs.length === 0) {
      return [];
    }

    const parsePlugs = plugs.reduce((all, [key, value]) => {
      const [_, name, identifier] = key.split('--');
      all[name] = all[name] || { name };
      all[name][identifier] = value;
      return all;
    }, {} as any);

    const list: {
      name: string;
      integrations: { id: string }[];
      delay: string;
      active: boolean;
    }[] = Object.values(parsePlugs);

    return (list || []).flatMap((trigger) => {
      return (trigger?.integrations || []).flatMap((int) => ({
        type: 'internal-plug',
        post: id,
        originalIntegration: integration.id,
        integration: int.id,
        plugName: trigger.name,
        orgId: orgId,
        delay: +trigger.delay,
        information: trigger,
      }));
    });
  }

  public async checkPlugs(
    orgId: string,
    providerName: string,
    integrationId: string
  ) {
    const loadAllPlugs = this._integrationManager.getAllPlugs();
    const getPlugs = await this._integrationService.getPlugs(
      orgId,
      integrationId
    );

    const currentPlug = loadAllPlugs.find((p) => p.identifier === providerName);

    return getPlugs
      .filter((plug) => {
        return currentPlug?.plugs?.some(
          (p: any) => p.methodName === plug.plugFunction
        );
      })
      .map((plug) => {
        const runPlug = currentPlug?.plugs?.find(
          (p: any) => p.methodName === plug.plugFunction
        )!;
        return {
          type: 'global',
          plugId: plug.id,
          delay: runPlug.runEveryMilliseconds,
          totalRuns: runPlug.totalRuns,
        };
      });
  }

  async deletePost(orgId: string, group: string) {
    await this._assertGroupNotImported(orgId, group);
    return this._deletePostGroup(orgId, group);
  }

  /**
   * Legal data-deletion path. Imported snapshots are Meta-derived content, not
   * restorable user drafts, so they are hard-deleted here instead of hitting
   * the read-only guard. Everything else keeps the normal soft-delete
   * behaviour. A partial imported delete throws so the caller can report
   * `failed` rather than a false `completed`.
   */
  async deletePostForDataDeletion(orgId: string, group: string) {
    const posts = await this._postRepository.getPostsByGroupIncludingDeleted(
      orgId,
      group
    );
    const imported = posts.filter(
      (post) => post.creationMethod === CreationMethod.IMPORT
    );

    if (imported.length) {
      const { count } = await this._postRepository.deleteImportedPostsByGroup(
        orgId,
        group
      );
      if (count !== imported.length) {
        throw new Error(
          `Deleted ${count} of ${imported.length} imported posts in group ${group}`
        );
      }
    }

    const { error } = await this._deletePostGroup(orgId, group);
    // A group made only of imported snapshots legitimately matches no rows in
    // the soft-delete pass; it is not a failure.
    return { error: error && imported.length === 0 };
  }

  private async _deletePostGroup(orgId: string, group: string) {
    const { count, posts } = await this._postRepository.deletePost(orgId, group);
    await this._cancelPendingPublishes(posts);

    // Was an unconditional `{ error: true }` — every successful delete reported
    // failure to the caller. Report whether the soft-delete actually matched.
    return { error: count === 0 };
  }

  private async _cancelPendingPublishes(posts: Array<{ id: string }>) {
    // One pending publish run per parent (channel) post — cancel them all.
    for (const post of posts) {
      try {
        if (isInngestEnabled()) {
          await inngest.send({
            name: 'post/cancel',
            data: { postId: post.id },
          });
        } else {
          Logger.debug(
            `Skipping post/cancel event for post ${post.id} — Inngest is disabled`
          );
        }
      } catch (err) {
        Logger.warn(
          `Failed to send post/cancel event for post ${post.id}: ${
            (err as Error)?.message
          }`
        );
      }
    }
  }

  private async _cancelPendingPublishesBatch(posts: Array<{ id: string }>) {
    if (!posts.length) {
      return;
    }

    if (!isInngestEnabled()) {
      Logger.debug(
        `Skipping post/cancel events for ${posts.length} post(s) — Inngest is disabled`
      );
      return;
    }

    try {
      await inngest.send(
        posts.map((post) => ({
          name: 'post/cancel',
          data: { postId: post.id },
        }))
      );
    } catch (err) {
      Logger.warn(
        `Failed to send post/cancel events for ${posts.length} post(s): ${
          (err as Error)?.message
        }`
      );
    }
  }

  /**
   * Remove the active post groups attached to a channel before the channel is
   * soft-deleted. Imported snapshots are read-only, so they are deliberately
   * preserved instead of being routed through deletePost's guard. Eligible
   * groups are soft-deleted in one statement and their pending publishes are
   * cancelled in one batched send; if cleanup fails, the caller receives an
   * error so it cannot report a successful channel deletion over orphaned
   * posts.
   */
  async deletePostsForChannel(orgId: string, integrationId: string) {
    const groups = await this._integrationService.getPostsForChannel(
      orgId,
      integrationId
    );
    if (!groups.length) {
      return;
    }

    const groupCreationMethods =
      await this._postRepository.getGroupCreationMethods(
        orgId,
        groups.map(({ group }) => group)
      );
    const importedGroups = new Set(
      groupCreationMethods
        .filter((row) => row.creationMethod === CreationMethod.IMPORT)
        .map((row) => row.group)
    );
    const deletableGroups = groups
      .map(({ group }) => group)
      .filter((group) => !importedGroups.has(group));

    if (!deletableGroups.length) {
      return;
    }

    let posts: Array<{ id: string }>;
    try {
      // Already validated as non-imported by the batched guard read above, so
      // skip deletePost's repeated per-group getPostsByGroup guard.
      const result = await this._postRepository.deletePostsForGroups(
        orgId,
        deletableGroups
      );
      if (result.count === 0) {
        throw new Error('The post groups were not deleted');
      }
      posts = result.posts;
    } catch (error) {
      Logger.error(
        `Failed to delete ${deletableGroups.length} associated post group(s) while deleting channel ${integrationId}: ${
          (error as Error)?.message
        }`
      );

      throw new HttpException(
        `Failed to delete ${deletableGroups.length} associated post group(s) for channel ${integrationId}`,
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }

    await this._cancelPendingPublishesBatch(posts);
  }

  async countPostsFromDay(orgId: string, date: Date) {
    return this._postRepository.countPostsFromDay(orgId, date);
  }

  getPostByForWebhookId(id: string, orgId: string) {
    return this._postRepository.getPostByForWebhookId(id, orgId);
  }

  async startWorkflow(
    providerIdentifier: string | undefined,
    postId: string,
    orgId: string,
    state: State,
    providerVersion?: string,
    options: { cancelExisting?: boolean } = {}
  ) {
    if (!providerIdentifier && state !== 'DRAFT') {
      throw new BadRequestException('A channel is required before publishing');
    }

    // KAN-442: resume redispatch passes `cancelExisting: false`. The post may
    // be publishing right now; cancelling its original run would interrupt a
    // publish that a fresh run then refuses to take over. The atomic claim
    // de-duplicates the extra event instead.
    if (options.cancelExisting !== false) {
      try {
        if (isInngestEnabled()) {
          await inngest.send({
            name: 'post/cancel',
            data: { postId },
          });
        } else {
          this._warnInngestDisabledOnce();
        }
      } catch (err) {
        Logger.error(
          `Failed to send post/cancel event for post ${postId}: ${
            (err as Error)?.message
          }`
        );
      }
    }

    if (state === 'DRAFT') {
      return;
    }

    const provider =
      this._integrationManager.getSocialIntegrationUnchecked(
        providerIdentifier!,
        providerVersion ?? undefined
      );
    const taskQueue = providerIdentifier!.split('-')[0].toLowerCase();
    const maxConcurrentJob = provider?.maxConcurrentJob ?? 1;

    try {
      if (isInngestEnabled()) {
        await inngest.send({
          name: 'post/publish',
          data: {
            postId,
            organizationId: orgId,
            taskQueue,
            maxConcurrentJob,
          },
          // Unique-per-send id: a constant `post_${postId}` is an Inngest
          // idempotency key that dedupes every reschedule/edit for ~24h,
          // black-holing the post. Genuine double-sends are caught by the
          // atomic publish claim, not by event dedup.
          id: `post_${postId}_${uuidv4()}`,
        });
      } else {
        this._warnInngestDisabledOnce();
      }
    } catch (err) {
      Logger.error(
        `Failed to send post/publish event for post ${postId}: ${
          (err as Error)?.message
        }`
      );
    }
  }

  async startRepeatWorkflow(
    providerIdentifier: string,
    postId: string,
    orgId: string,
    scheduledAt: string,
    providerVersion?: string
  ) {
    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      providerIdentifier,
      providerVersion ?? undefined
    );
    const taskQueue = providerIdentifier.split('-')[0].toLowerCase();
    const maxConcurrentJob = provider?.maxConcurrentJob ?? 1;

    if (!isInngestEnabled()) {
      this._warnInngestDisabledOnce();
      return;
    }

    const { repeatGeneration } =
      await this._postRepository.startRepeatGeneration(postId, orgId);
    await inngest.send([
      { name: 'post/cancel', data: { postId } },
      {
        name: 'post/publish',
        data: {
          postId,
          organizationId: orgId,
          taskQueue,
          maxConcurrentJob,
          postNow: true,
          repeat: true,
          scheduledAt,
          occurrenceDate: scheduledAt,
          repeatGeneration,
        },
        id: `post_${postId}_resume_${uuidv4()}`,
      },
    ]);
  }

  private static _inngestDisabledWarned = false;

  /** One-time boot warning so silent no-op scheduling (USE_INNGEST !== 'true') is visible. */
  private _warnInngestDisabledOnce() {
    if (PostsService._inngestDisabledWarned) {
      return;
    }
    PostsService._inngestDisabledWarned = true;
    Logger.warn(
      'USE_INNGEST is not enabled — post scheduling events are being skipped (no-op). Publishing/rescheduling will not fire.'
    );
  }

  /**
   * Server-side validation that used to live on the client (`checkValidity` +
   * the manage modal loop). Runs the provider's settings DTO validation, the
   * provider `checkValidity` (media rules) and the empty-content / too-long
   * character checks. Returns one result per post so the frontend can show the
   * same toasts it did before — and so `/posts` can refuse to create invalid
   * posts.
   */
  async validatePosts(
    orgId: string,
    posts: Array<{
      type?: string;
      integration?: { id: string };
      value?: Array<{
        content?: string;
        image?: Array<{ path: string; thumbnail?: string }>;
      }>;
      settings?: any;
    }>,
    outerType?: string
  ) {
    return Promise.all(
      (posts || []).map(async (post) => {
        if (
          (post.type === 'draft' || outerType === 'draft') &&
          !post.integration?.id
        ) {
          const emptyContent = (post.value || []).some((a) => {
            const strip = stripHtmlValidation('normal', a.content || '', true);
            return strip.length === 0 && (a.image || []).length === 0;
          });
          return {
            id: '',
            identifier: 'draft',
            name: 'Draft',
            valid: true,
            settingsError: '',
            errors: true as const,
            emptyContent,
            tooLong: false,
            maximumCharacters: 1000000,
          };
        }

        const integration = await this._integrationService.getIntegrationById(
          orgId,
          post.integration!.id
        );

        if (!integration) {
          throw new BadRequestException(
            `Integration with id ${post?.integration?.id} not found`
          );
        }

        const provider = this._integrationManager.getSocialIntegrationUnchecked(
          integration.providerIdentifier,
          integration.providerVersion ?? undefined
        );
        if (!provider) {
          throw new NotFoundException(
            `Unknown integration: ${integration.providerIdentifier}`
          );
        }

        let additionalSettings: any[] = [];
        try {
          additionalSettings = JSON.parse(
            integration.additionalSettings || '[]'
          );
        } catch {
          additionalSettings = [];
        }

        const settings = post.settings || {};
        const media = (post.value || []).map((p) => p.image || []);

        // Settings DTO validation — mirrors the client `form.trigger()`.
        let valid = true;
        let settingsError = '';
        let settingsField: string | undefined;
        if (provider?.dto) {
          const instance = plainToInstance(provider.dto, settings, {
            enableImplicitConversion: true,
          });
          const validationErrors = await validate(instance as object, {
            skipMissingProperties: false,
          });
          const firstError = this.firstValidationErrorDetails(validationErrors);
          settingsError = firstError.message;
          settingsField = firstError.field;
          valid = validationErrors.length === 0;
        }

        // Provider-specific media validation (the old client `checkValidity`).
        let errors: string | true = true;
        try {
          errors = await provider.checkValidity(
            media,
            settings,
            additionalSettings
          );
        } catch (err: any) {
          errors = err?.message || 'Invalid media';
        }

        const maximumCharacters = provider.maxLength(additionalSettings);
        const isX = integration.providerIdentifier === 'x';

        const characterCounts = (post.value || []).map((item) => {
          const strip = stripHtmlValidation('normal', item.content || '', true);
          const weighted = isX ? weightedLength(strip) : strip.length;
          return weighted > strip.length ? weighted : strip.length;
        });
        const characterCount = characterCounts.length
          ? Math.max(...characterCounts)
          : 0;
        const emptyContent = (post.value || []).some(
          (item, index) =>
            characterCounts[index] === 0 && (item.image || []).length === 0
        );
        const tooLong = characterCounts.some(
          (count) => count > (maximumCharacters || 1000000)
        );

        return {
          id: integration.id,
          identifier: integration.providerIdentifier,
          name: integration.name,
          valid,
          settingsError,
          settingsField,
          errors,
          emptyContent,
          tooLong,
          characterCount,
          maximumCharacters,
        };
      })
    );
  }

  /** Returns the first class-validator message and its field path, including nested children. */
  private firstValidationErrorDetails(
    errors: any[],
    parent = ''
  ): { message: string; field?: string } {
    for (const error of errors || []) {
      const field = [parent, error?.property].filter(Boolean).join('.');
      if (error?.constraints) {
        return {
          message:
            Object.values(error.constraints as Record<string, string>)[0] || '',
          field: field || undefined,
        };
      }
      if (error?.children?.length) {
        const child = this.firstValidationErrorDetails(error.children, field);
        if (child.message) {
          return child;
        }
      }
    }
    return { message: '' };
  }

  private _parsePostJson<T>(raw: string | null | undefined, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private async _appendUtmToMessages(
    messages: string[],
    campaignId: string | undefined,
    organizationId: string,
    providerIdentifier: string | undefined
  ): Promise<string[]> {
    if (!campaignId || !providerIdentifier) return messages;
    const campaign = await this._campaignsRepository.findById(campaignId, organizationId);
    if (!campaign?.utmEnabled) return messages;

    const slug = campaign.name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '');
    const utm = `utm_campaign=${encodeURIComponent(slug)}&utm_source=${encodeURIComponent(providerIdentifier)}&utm_medium=social`;

    // Never re-process URLs already on the active short-link provider's domain:
    // on edit the stored content holds SHORT urls, and appending UTM to a short
    // link corrupts it (the shortener then skips it as already-on-domain). UTM
    // is only ever applied to raw source URLs, before the first shorten.
    let shortLinkDomain: string | undefined;
    try {
      const resolved = await this._shortLinkService.shouldShortlink(
        organizationId,
        []
      );
      shortLinkDomain = resolved?.domain;
    } catch {
      shortLinkDomain = undefined;
    }

    return messages.map((msg) =>
      msg.replace(/(https?:\/\/[^\s<"']+)/g, (url) => {
        // Don't swallow trailing punctuation into the URL — reattach it after.
        const trailing = url.match(/[).,]+$/)?.[0] || '';
        const core = trailing ? url.slice(0, -trailing.length) : url;
        if (shortLinkDomain && shortLinkDomain !== 'empty' && isShortLinkUrl(core, shortLinkDomain)) {
          return url;
        }
        return `${appendUtmToUrl(core, utm)}${trailing}`;
      })
    );
  }

  async createPost(
    orgId: string,
    body: CreatePostDto,
    creationMethod: CreationMethod,
    createdById?: string,
    options?: CreatePostOptions
  ): Promise<any[]> {
    if (body.type === 'schedule' || body.type === 'now') {
      const existingPostIds = billingEnabled()
        ? body.posts
            .map((post) => post.value?.[0]?.id)
            .filter((id): id is string => !!id)
        : [];
      const existingPostCount = existingPostIds.length
        ? await this._postRepository.countExistingPostsByIds(orgId, existingPostIds)
        : 0;
      await this.enforcePostsBudget(
        orgId,
        body.posts.length - existingPostCount,
      );
    }
    if (body.campaignId) {
      const campaign = await this._campaignsRepository.findById(
        body.campaignId,
        orgId
      );
      if (!campaign) {
        throw new NotFoundException('Campaign not found');
      }
    }
    if (body.brandId) {
      await this._brandsService.getBrandOwnedStrict(orgId, body.brandId);
    }

    // Phase 1 — prepare every selected channel without touching the database.
    // Provider resolution, UTM rewriting and short-linking can fail or take
    // time; doing them all first means a failure here leaves no rows and no
    // dispatched publishing work behind.
    const prepared = await Promise.all(
      body.posts.map(async (post) => {
        const channellessDraft = body.type === 'draft' && !post.integration?.id;

        // Every media item must resolve to a File row in this organization, or
        // be an absolute http(s) URL. Persist the stored File path — never the
        // client-supplied path — so a crafted `../` value can never reach a
        // filesystem read at publish time. This runs before provider
        // resolution so an unowned file in any channel rejects before any
        // channel is written.
        if (post.value) {
          post.value = await Promise.all(
            post.value.map(async (value) => ({
              ...value,
              image: (
                await Promise.all(
                  (value.image || []).map((item) =>
                    this._resolveOwnedMedia(
                      orgId,
                      item,
                      options?.onUnresolvedMedia
                    )
                  )
                )
              ).filter(Boolean),
            }))
          );
        }

        const providerIdentifier = (post.settings as any)?.__type;
        const provider = channellessDraft
          ? undefined
          : body.type === 'draft'
            ? this._integrationManager.getSocialIntegrationUnchecked(providerIdentifier)
            : await this._integrationManager.getSocialIntegration(providerIdentifier, orgId);
        if (!channellessDraft && !provider) {
          throw new NotFoundException(`Unknown integration: ${providerIdentifier}`);
        }
        const removeLinks = !!provider?.stripLinks?.();

        let messages = (post.value || []).map((p) => p.content);
        // Append campaign UTM params before short-linking so short links carry them.
        messages = await this._appendUtmToMessages(
          messages,
          body.campaignId,
          orgId,
          providerIdentifier
        );
        // No point shortlinking links on platforms that strip them out anyway
        const updateContent =
          channellessDraft || !body.shortLink || removeLinks
            ? messages
            : await this._shortLinkService.convertTextToShortLinks(
                orgId,
                messages
              );

        post.value = (post.value || []).map((p, i) => ({
          ...p,
          content: removeLinks ? stripLinks(updateContent[i]) : updateContent[i],
        }));

        return { post, channellessDraft };
      })
    );

    // Phase 2 — persist all channels, threads, tags and old-group changes in
    // one transaction. A failure rolls the whole request back.
    const persistDate =
      body.type === 'now'
        ? dayjs.utc().format('YYYY-MM-DDTHH:mm:00')
        : body.date;

    const results = await this._postRepository.createOrUpdatePosts(
      body.type,
      orgId,
      persistDate,
      prepared.map(({ post }) => post),
      body.tags,
      creationMethod,
      body.inter,
      body.campaignId,
      body.brandId,
      createdById,
    );

    // Phase 3 — only after commit, dispatch publishing work and side effects.
    const postList = [];
    for (let i = 0; i < results.length; i++) {
      const { posts } = results[i];
      const { post, channellessDraft } = prepared[i];
      if (!posts?.length) {
        continue;
      }

      if (body.type !== 'update' && !channellessDraft) {
        try {
          await this.startWorkflow(
            (post.settings as any)?.__type,
            posts[0].id,
            orgId,
            posts[0].state,
            posts[0].integration?.providerVersion ?? undefined
          );
        } catch (err) {
          Logger.error(
            `Failed to start publishing workflow for post ${posts[0].id}: ${
              (err as Error)?.message
            }`
          );
        }
      }

      Sentry.metrics.count('post_created', 1);

      const postText = (post.value || []).map((v: any) => v.content).join('\n');
      this._ragService.enqueueIndexJob({
        organizationId: orgId,
        sourceType: 'post',
        sourceId: posts[0].id,
        content: postText,
      });

      postList.push({
        postId: posts[0].id,
        integration: post.integration?.id ?? null,
      });
    }

    return postList;
  }

  /**
   * Create a post from a client payload. `idempotencyKey` (the
   * `x-idempotency-key` header) is optional: when present, a retry of the same
   * submit returns the first call's result instead of creating another group.
   */
  async validateAndCreatePost(
    orgId: string,
    rawBody: any,
    creationMethod: CreationMethod,
    replaceDraft = false,
    createdById?: string,
    idempotencyKey?: string,
    idempotencyRoute: CreateIdempotencyRoute = 'posts',
  ): Promise<any[]> {
    if (!idempotencyKey) {
      return this._validateAndCreatePost(
        orgId,
        rawBody,
        creationMethod,
        replaceDraft,
        createdById
      );
    }

    return this._withCreateIdempotency(idempotencyRoute, orgId, idempotencyKey, rawBody, () =>
      this._validateAndCreatePost(
        orgId,
        rawBody,
        creationMethod,
        replaceDraft,
        createdById
      )
    );
  }

  /**
   * Redis-backed replay guard for post-creation routes. The first request claims
   * the route-scoped key with a `pending` record (short TTL, so a crashed create
   * stays retryable), then stores the completed result for the full TTL; a
   * concurrent duplicate gets 409 and a later retry gets the stored result. The
   * key is released when the create throws, so a definite failure stays
   * retryable. Redis outages fail open rather than blocking creation.
   */
  private async _withCreateIdempotency(
    route: CreateIdempotencyRoute,
    orgId: string,
    idempotencyKey: string,
    rawBody: any,
    create: () => Promise<any[]>
  ): Promise<any[]> {
    if (idempotencyKey.length > CREATE_IDEMPOTENCY_MAX_KEY_LENGTH) {
      throw new BadRequestException('Idempotency key is too long');
    }

    const key = `idem:${route}:${orgId}:${idempotencyKey}`;
    // Bind the key to the payload: reusing it for a different submit must not
    // replay an unrelated group.
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(rawBody ?? null))
      .digest('hex');

    let claimed = true;
    try {
      claimed =
        (await ioRedis.set(
          key,
          JSON.stringify({ status: 'pending', fingerprint }),
          'EX',
          CREATE_IDEMPOTENCY_PENDING_TTL_SECONDS,
          'NX'
        )) === 'OK';
    } catch {
      claimed = true; // Redis down → fail open
    }

    if (!claimed) {
      let existing: CreateIdempotencyRecord | null = null;
      try {
        existing = JSON.parse((await ioRedis.get(key)) || 'null');
      } catch {
        existing = null;
      }
      if (existing?.fingerprint && existing.fingerprint !== fingerprint) {
        throw new ConflictException(
          'This idempotency key was already used for a different post'
        );
      }
      if (existing?.status === 'completed' && existing.result) {
        return existing.result;
      }
      throw new ConflictException('This post is already being created');
    }

    let completed = false;
    try {
      const result = await create();
      completed = true;
      try {
        await ioRedis.set(
          key,
          JSON.stringify({ status: 'completed', fingerprint, result }),
          'EX',
          CREATE_IDEMPOTENCY_TTL_SECONDS
        );
      } catch {
        // best-effort — the create succeeded; only the replay is lost
      }
      return result;
    } finally {
      if (!completed) {
        try {
          await ioRedis.del(key);
        } catch {
          // best-effort — a stale pending key expires at the TTL
        }
      }
    }
  }

  private async _validateAndCreatePost(
    orgId: string,
    rawBody: any,
    creationMethod: CreationMethod,
    replaceDraft = false,
    createdById?: string,
  ): Promise<any[]> {
    const body = await this.mapTypeToPost(rawBody, orgId, replaceDraft);

    if (body.type === 'update') {
      const postIds = body.posts.flatMap((post) =>
        post.value.map((value) => value.id).filter(Boolean)
      );
      const groups = body.posts.map((post) => post.group).filter(Boolean);
      if (await this._postRepository.hasPublishedPostForUpdate(orgId, postIds, groups)) {
        throw new BadRequestException(
          'Published posts cannot change their time, channel, content, or media. Update campaign, tags, or notes instead, or duplicate the post.'
        );
      }
    }

    if (replaceDraft) {
      (body as any).type = rawBody.type;
    }

    for (const post of body.posts) {
      if (post.group) {
        await this._assertGroupNotImported(orgId, post.group);
      }
      for (const value of post.value) {
        if (value.id) {
          this._assertNotImported(
            await this._postRepository.getPostById(value.id, orgId)
          );
        }
      }
    }

    // Reject scheduling in the past — a past publishDate publishes immediately
    // (the worker clamps the sleep to 0) rather than at the intended time.
    // `now` is current by definition; `draft`/`update` legitimately carry
    // historical dates (draft promotion / editing existing non-published posts).
    if (
      body.type === 'schedule' &&
      body.date &&
      dayjs.utc(body.date).isBefore(dayjs.utc())
    ) {
      throw new BadRequestException('Cannot schedule a post in the past');
    }

    // Media URLs were already validated by `CreatePostDto` → `MediaDto` →
    // `ValidUrlPath` in `mapTypeToPost`, which compares the parsed host against
    // the comma-separated RESTRICT_UPLOAD_DOMAINS allowlist. A second substring
    // check here rejected legitimate hosts from multi-entry allowlists.

    const validation = await this.validatePosts(
      orgId,
      body.posts || rawBody?.posts || [],
      body.type
    );

    const fail = (item: (typeof validation)[number], error: string) => {
      throw new PostValidationException({
        provider: item.identifier,
        name: item.name,
        error,
      });
    };

    for (const item of validation) {
      if (item.emptyContent) {
        fail(item, 'Your post should have at least one character or one image.');
      }
    }

    if (body.type !== 'draft') {
      for (const item of validation) {
        if (!item.valid) {
          fail(item, item.settingsError || 'Please fix your settings');
        }
        if (item.errors !== true) {
          fail(item, item.errors as string);
        }
        if (item.tooLong) {
          fail(item, 'post is too long, please fix it');
        }
      }
    }

    return this.createPost(orgId, body, creationMethod, createdById);
  }

  async preflightCheck(
    orgId: string,
    body: ValidatePostsDto,
  ) {
    const results = await this.validatePosts(orgId, body.posts || [], body.type);

    // Batch the integration lookups into one query, then map by id (was one query per
    // result inside Promise.all — N parallel queries collapsed to 1).
    const integrations = await this._integrationService.getIntegrationsByIds(
      orgId,
      results.map((r) => r.id),
    );
    const integrationById = new Map(integrations.map((i) => [i.id, i]));

    const enhanced = results.map((result) => {
      const warnings: string[] = [];
      const blocks: string[] = [];
      const findings: PreflightFinding[] = [];

      const integration = integrationById.get(result.id) || null;
      const provider = integration
        ? this._integrationManager.getSocialIntegrationUnchecked(
            integration.providerIdentifier,
            integration.providerVersion ?? undefined
          )
        : null;
      const providerAny = provider as any;
      const providerName = this._integrationManager.getSocialProviderName(
        result.identifier,
        { provider, fallback: result.identifier }
      );
      const post = body.posts?.find((p) => p.integration?.id === result.id);

      const addFinding = (
        code: string,
        severity: PreflightFinding['severity'],
        legacyText: string,
        field?: string,
        params: Record<string, unknown> = {}
      ) => {
        const finding: PreflightFinding = {
          code,
          severity,
          integrationId: result.id,
          providerIdentifier: result.identifier,
          ...(field ? { field } : {}),
          params: { platform: providerName, ...params },
        };
        const key = JSON.stringify([
          finding.code,
          finding.severity,
          finding.field,
          finding.params,
        ]);
        if (
          findings.some(
            (existing) =>
              JSON.stringify([
                existing.code,
                existing.severity,
                existing.field,
                existing.params,
              ]) === key
          )
        ) {
          return;
        }
        findings.push(finding);
        (severity === 'block' ? blocks : warnings).push(legacyText);
      };

      if (result.emptyContent) {
        addFinding(
          'empty_content',
          'block',
          'Post has no content or media',
          'content'
        );
      }

      if (result.tooLong) {
        addFinding(
          'too_long',
          'block',
          `Post exceeds maximum length of ${result.maximumCharacters} characters`,
          'content',
          {
            characterCount: result.characterCount,
            maximumCharacters: result.maximumCharacters,
          }
        );
      }

      if (!result.valid) {
        addFinding(
          'invalid_settings',
          'block',
          result.settingsError || 'Invalid settings',
          result.settingsField || 'settings',
          { message: result.settingsError || 'Invalid settings' }
        );
      }

      if (result.errors !== true) {
        const message = result.errors as string;
        const hasFirstPostMedia = !!post?.value?.[0]?.image?.length;
        const code = !hasFirstPostMedia && isMissingMediaProviderError(message)
          ? 'media_required'
          : hasFirstPostMedia && isMediaProviderError(message)
            ? 'media_invalid'
            : 'provider_error';
        addFinding(
          code,
          'block',
          message,
          code === 'provider_error' ? undefined : 'media',
          code === 'media_required' ? {} : { message }
        );
      }

      // Check alt text on media
      const hasMissingAlt = (post?.value || []).some((value) =>
        value.image?.some((image) => !(image as any).alt)
      );
      if (hasMissingAlt) {
        addFinding(
          'missing_alt_text',
          'check',
          'Some media items are missing alt text',
          'alt'
        );
      }

      // Check unsupported media counts
      if (
        providerAny?.maxMedia &&
        (post?.value || []).some(
          (value) => (value.image?.length || 0) > providerAny.maxMedia
        )
      ) {
        addFinding(
          'too_many_media',
          'check',
          `Platform supports max ${providerAny.maxMedia} media items`,
          'media',
          { maxMedia: providerAny.maxMedia }
        );
      }

      // Link safety
      if (
        (post?.value || []).some(
          (value) => value.content && /https?:\/\//.test(value.content)
        )
      ) {
        addFinding(
          'links_present',
          'check',
          'Post contains links — ensure they are safe and functional',
          'content'
        );
      }

      // First comment / poll compatibility
      const settings: any = post?.settings || {};
      if (settings.firstComment && !providerAny?.comment) {
        addFinding(
          'first_comment_unsupported',
          'check',
          'First comment is not supported on this platform',
          'firstComment'
        );
      }

      return {
        integrationId: result.id,
        identifier: result.identifier,
        name: result.name,
        providerName,
        platform: providerName,
        valid: blocks.length === 0,
        warnings,
        blocks,
        findings,
        characterCount: result.characterCount,
        maximumCharacters: result.maximumCharacters,
      };
    });

    return {
      passed: enhanced.every((r) => r.valid && r.warnings.length === 0),
      results: enhanced,
      blocking: enhanced.filter((r) => r.blocks.length > 0),
    };
  }

  async separatePosts(content: string, len: number) {
    return this._openaiService.separatePosts(content, len);
  }

  async changeState(id: string, state: State, orgId: string, err?: any, body?: any) {
    return this._postRepository.changeState(id, state, orgId, err, body);
  }

  /**
   * Draft creation deliberately suppresses provider settings/media/length
   * failures, so a draft can be stored with content that would never pass a
   * normal scheduled creation. Promotion and the post-detail Schedule action
   * must re-run those checks: campaign approval only approves the draft, it
   * does not make invalid content publishable.
   */
  private async assertPostReadyToSchedule(orgId: string, post: any) {
    // A past publishDate would be clamped to zero sleep by the worker and
    // published immediately, without the user choosing a new date.
    if (dayjs.utc(post.publishDate).isBefore(dayjs.utc())) {
      throw new BadRequestException(
        'Cannot schedule a post in the past. Choose a future date before scheduling.'
      );
    }

    const integrationId = post.integrationId || post.integration?.id;
    const groupPosts = post.group
      ? await this._postRepository.getPostsByGroup(orgId, post.group)
      : [post];
    const validation = await this.validatePosts(orgId, [
      {
        integration: { id: integrationId },
        value: this.buildThreadValuesForChannel(post, groupPosts),
        settings: this._parsePostJson(post.settings, {}),
      },
    ]);

    const result = validation[0];
    if (!result) {
      return;
    }

    const fail = (error: string) => {
      throw new PostValidationException({
        provider: result.identifier,
        name: result.name,
        error,
      });
    };

    if (result.emptyContent) {
      fail('Your post should have at least one character or one image.');
    }
    if (!result.valid) {
      fail(result.settingsError || 'Please fix your settings');
    }
    if (result.errors !== true) {
      fail(result.errors as string);
    }
    if (result.tooLong) {
      fail('post is too long, please fix it');
    }
  }

  /** Rebuild the stored thread values for one channel, root first. */
  private buildThreadValuesForChannel(post: any, groupPosts: any[]) {
    const integrationId = post.integrationId || post.integration?.id;
    const channelPosts = (groupPosts || []).filter(
      (candidate) =>
        (candidate.integrationId || candidate.integration?.id) === integrationId
    );
    const byId = new Map(
      channelPosts.map((candidate) => [candidate.id, candidate])
    );

    let root = byId.get(post.id) || post;
    const seenRoots = new Set<string>();
    while (
      root?.parentPostId &&
      byId.has(root.parentPostId) &&
      !seenRoots.has(root.id)
    ) {
      seenRoots.add(root.id);
      root = byId.get(root.parentPostId);
    }

    const values: Array<{
      content: string;
      image: Array<{ path: string; thumbnail?: string }>;
      delay: number;
    }> = [];
    const visited = new Set<string>();
    let current = root;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      values.push({
        content: current.content || '',
        image: this._parsePostJson(current.image, []),
        delay: current.delay || 0,
      });
      current = channelPosts.find(
        (candidate) => candidate.parentPostId === current.id
      );
    }

    return values;
  }

  async changePostStatus(
    orgId: string,
    id: string,
    status: 'draft' | 'schedule'
  ) {
    const getPostById = await this._postRepository.getPostById(id, orgId);
    if (!getPostById) {
      throw new BadRequestException('Post not found');
    }
    this._assertNotImported(getPostById);

    if (
      getPostById.state === State.PUBLISHED ||
      getPostById.state === State.PUBLISHING
    ) {
      throw new BadRequestException(
        'Only draft, queued, or failed posts can change status'
      );
    }

    if (
      status === 'schedule' &&
      (!getPostById.publishDate || !getPostById.integration)
    ) {
      throw new BadRequestException('A channel and date are required before scheduling');
    }

    // A campaign draft may only be promoted to the schedule once it has been
    // approved — mirrors the `promoteDrafts` gate so this route can't bypass it.
    if (
      status === 'schedule' &&
      getPostById.campaignId &&
      getPostById.approvalStatus !== 'approved'
    ) {
      throw new BadRequestException('Draft not approved');
    }

    // KAN-2754: draft creation suppresses provider failures, so promoting a
    // DRAFT must revalidate it and reject a stale date (KAN-1085). ERROR and
    // QUEUE rows are different: re-queuing a failed/overdue post through the
    // public status route is the only retry path for API clients, and those
    // rows intentionally have a past publishDate. Keep the v1.6 behaviour for
    // them (queue and let the worker publish) instead of rejecting them.
    if (status === 'schedule' && getPostById.state === State.DRAFT) {
      await this.assertPostReadyToSchedule(orgId, getPostById);
    }

    const state: State = status === 'draft' ? 'DRAFT' : 'QUEUE';
    // KAN-2821: re-queueing an ERROR or QUEUE row with a passed publishDate
    // must bump it like retryPost does. Otherwise the hourly aged-out sweep
    // can flip the freshly queued row back to ERROR before the worker claims
    // it. DRAFT rows are already gated by assertPostReadyToSchedule above.
    let publishDate: Date | undefined;
    if (
      state === State.QUEUE &&
      (getPostById.state === State.ERROR || getPostById.state === State.QUEUE) &&
      getPostById.publishDate &&
      dayjs(getPostById.publishDate).isBefore(dayjs())
    ) {
      publishDate = dayjs().add(1, 'minute').toDate();
    }
    const changed = publishDate
      ? await this._postRepository.changePostStatus(id, state, orgId, publishDate)
      : await this._postRepository.changePostStatus(id, state, orgId);
    if (!changed) {
      throw new BadRequestException(
        'Only draft, queued, or failed posts can change status'
      );
    }

    try {
      await this.startWorkflow(
        getPostById.integration?.providerIdentifier,
        getPostById.id,
        orgId,
        state,
        getPostById.integration?.providerVersion ?? undefined
      );
    } catch (err) {
      Logger.warn(
        `Failed to re-emit post/publish after status change for post ${id}: ${
          (err as Error)?.message
        }`,
        PostsService.name
      );
    }

    return { id, state };
  }

  async getCampaignDrafts(orgId: string, campaignId: string) {
    const drafts = await this._postRepository.getCampaignDrafts(campaignId, orgId);

    // The repository returns the whole thread so copy can preserve follow-ups.
    // Rebuild the parentPostId chain into nested children and expose only the
    // roots here — the campaign drafts list treats one root as one draft.
    const childrenByParent = new Map<string, typeof drafts>();
    const roots: typeof drafts = [];
    for (const draft of drafts) {
      if (!draft.parentPostId) {
        roots.push(draft);
        continue;
      }
      const siblings = childrenByParent.get(draft.parentPostId);
      if (siblings) {
        siblings.push(draft);
      } else {
        childrenByParent.set(draft.parentPostId, [draft]);
      }
    }

    const withThread = (draft: (typeof drafts)[number]): any => ({
      ...draft,
      childrenPost: (childrenByParent.get(draft.id) || []).map(withThread),
    });

    const grouped: Record<string, typeof drafts> = {};
    for (const root of roots) {
      const key = root.group || 'Uncategorized';
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(withThread(root));
    }
    return grouped;
  }

  async getCampaignPosts(orgId: string, campaignId: string) {
    return this._postRepository.getCampaignPosts(campaignId, orgId);
  }

  async setPostCampaign(orgId: string, postId: string, campaignId: string | null) {
    return this._postRepository.setPostCampaign(postId, orgId, campaignId);
  }

  async updatePostMetadata(
    orgId: string,
    postId: string,
    body: UpdatePostMetadataDto
  ) {
    if (body.campaignId) {
      const campaign = await this._campaignsRepository.findById(
        body.campaignId,
        orgId
      );
      if (!campaign) {
        throw new NotFoundException('Campaign not found');
      }
    }

    let tagIds: string[] | undefined;
    if (body.tags !== undefined) {
      const availableTags = await this._postRepository.getTags(orgId);
      const tagIdsByName = new Map(availableTags.map((tag) => [tag.name, tag.id]));
      tagIds = body.tags.map((tag) => tagIdsByName.get(tag.label) || '');
      if (tagIds.some((id) => !id)) {
        throw new BadRequestException('One or more tags were not found');
      }
    }

    const result = await this._postRepository.updatePostMetadata(
      orgId,
      postId,
      body.campaignId,
      tagIds
    );
    if (!result) {
      throw new NotFoundException('Post not found');
    }
    return { success: true, ...result };
  }

  async setCampaign(orgId: string, postId: string, campaignId: string | null) {
    return this.setPostCampaign(orgId, postId, campaignId);
  }

  async approveDraft(orgId: string, postId: string, approvedById: string) {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.state !== 'DRAFT') {
      throw new BadRequestException('Draft not found');
    }
    if (!post.campaignId) {
      throw new BadRequestException('Draft is not attached to a campaign');
    }
    await this._postRepository.updateApprovalStatus(postId, orgId, 'approved', approvedById);

    if (post.campaignId) {
      const campaign = await this._campaignsRepository.findById(post.campaignId, orgId);
      await this._auditService.create({
        organizationId: orgId,
        userId: approvedById,
        action: 'campaign.draft.approve',
        entity: 'campaign',
        entityId: post.campaignId,
        entityName: campaign?.name || undefined,
        details: JSON.stringify({ postId, postContent: post.content?.slice(0, 100) }),
      });
    }

    return { id: postId, approvalStatus: 'approved' };
  }

  async rejectDraft(orgId: string, postId: string, rejectedById?: string) {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.state !== 'DRAFT') {
      throw new BadRequestException('Draft not found');
    }
    await this._postRepository.updateApprovalStatus(postId, orgId, 'rejected');

    if (post.campaignId) {
      const campaign = await this._campaignsRepository.findById(post.campaignId, orgId);
      await this._auditService.create({
        organizationId: orgId,
        userId: rejectedById,
        action: 'campaign.draft.reject',
        entity: 'campaign',
        entityId: post.campaignId,
        entityName: campaign?.name || undefined,
        details: JSON.stringify({ postId, postContent: post.content?.slice(0, 100) }),
      });
    }

    return { id: postId, approvalStatus: 'rejected' };
  }

  async setDraftPending(orgId: string, postId: string) {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.state !== 'DRAFT') {
      throw new BadRequestException('Draft not found');
    }
    await this._postRepository.updateApprovalStatus(postId, orgId, 'pending');
    return { id: postId, approvalStatus: 'pending' };
  }

  async promoteDrafts(orgId: string, campaignId: string, postIds: string[], promotedById?: string) {
    // A repeated id is the same draft: count and promote it once (KAN-1373).
    const uniquePostIds = [...new Set(postIds)];
    const posts = [];
    for (const id of uniquePostIds) {
      posts.push(await this._postRepository.getPostById(id, orgId));
    }
    // Count only drafts that can actually be promoted: a draft whose date has
    // passed or whose content fails the channel's checks stays a draft, so it
    // must not consume the monthly quota (KAN-508).
    let eligibleCount = 0;
    for (const post of posts) {
      if (
        !post ||
        post.state !== 'DRAFT' ||
        post.campaignId !== campaignId ||
        post.approvalStatus !== 'approved'
      ) {
        continue;
      }
      try {
        await this.assertPostReadyToSchedule(orgId, post);
        eligibleCount++;
      } catch (err) {
        // A repairable draft issue blocks only that draft; the batch keeps
        // going and the per-draft loop reports the reason. Unexpected
        // failures still abort.
        if (!(err instanceof HttpException)) {
          throw err;
        }
      }
    }
    await this.enforcePostsBudget(orgId, eligibleCount);

    const results: Array<{ id: string; status: 'promoted' | 'blocked' | 'not_found'; reason?: string }> = [];
    for (const id of uniquePostIds) {
      const post = await this._postRepository.getPostById(id, orgId);
      if (!post || post.state !== 'DRAFT' || post.campaignId !== campaignId) {
        results.push({ id, status: 'not_found' });
        continue;
      }
      if (post.approvalStatus !== 'approved') {
        results.push({ id, status: 'blocked', reason: 'Draft must be approved before promotion' });
        continue;
      }
      try {
        await this.changePostStatus(orgId, id, 'schedule');
        results.push({ id, status: 'promoted' });
      } catch (err) {
        // One invalid draft must not abort the rest of the batch: report why
        // this one stayed a draft, exactly as a non-approved draft does.
        // Unexpected (non-validation) failures still abort — they signal a
        // systemic problem, not a repairable draft.
        if (!(err instanceof HttpException)) {
          throw err;
        }
        results.push({
          id,
          status: 'blocked',
          reason: this._errorText(err),
        });
      }
    }

    const promotedCount = results.filter((r) => r.status === 'promoted').length;
    if (promotedCount > 0) {
      const campaign = await this._campaignsRepository.findById(campaignId, orgId);
      await this._auditService.create({
        organizationId: orgId,
        userId: promotedById,
        action: 'campaign.promote',
        entity: 'campaign',
        entityId: campaignId,
        entityName: campaign?.name || undefined,
        details: JSON.stringify({ count: promotedCount, postIds: uniquePostIds }),
      });
    }

    return results;
  }

  buildCreateDtoFromPost(post: any): any {
    // Read-only DTO snapshot suitable for creating a new draft clone.
    // Post.settings and Post.image are JSON strings in the DB — parse them
    // before handing them back to createOrUpdatePosts, which stringifies again.
    const settings = this._parsePostJson(post.settings, {});
    const values: Array<{ content: string; image: any; delay: number }> = [];

    // Flatten the whole parentPostId chain. createOrUpdatePost recreates the
    // thread by chaining one row per value, so every follow-up must be present
    // in order or the clone silently truncates.
    const appendValues = (threadPost: any) => {
      values.push({
        content: threadPost.content || '',
        image: this._parsePostJson(threadPost.image, []),
        delay: threadPost.delay || 0,
      });
      for (const child of threadPost.childrenPost || []) {
        appendValues(child);
      }
    };
    appendValues(post);

    return {
      type: 'draft',
      date: post.publishDate ? new Date(post.publishDate).toISOString() : undefined,
      posts: [
        {
          ...(post.integration?.id || post.integrationId
            ? { integration: { id: post.integration?.id || post.integrationId } }
            : {}),
          value: values,
          settings,
        },
      ],
      tags: [],
      shortLink: false,
      campaignId: undefined,
      brandId: post.brandId,
    };
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    action: 'schedule' | 'update' = 'schedule'
  ) {
    const getPostById = await this._postRepository.getPostById(id, orgId);
    if (!getPostById) {
      throw new BadRequestException('Post not found');
    }
    this._assertNotImported(getPostById);
    if (
      action === 'schedule' &&
      getPostById.state === 'PUBLISHED' &&
      !(getPostById.pausedAt && (getPostById.intervalInDays ?? 0) > 0)
    ) {
      throw new BadRequestException(
        'Published posts cannot be rescheduled; duplicate the post instead'
      );
    }
    // A PUBLISHING row is already claimed by an in-flight publish run. Re-queuing
    // it would let a second run claim and publish it again, and the first run's
    // terminal write would clobber the new state.
    if (action === 'schedule' && getPostById.state === 'PUBLISHING') {
      throw new BadRequestException(
        'This post is currently being published; try again in a moment'
      );
    }

    if (
      action === 'schedule' &&
      getPostById.state === 'PUBLISHED' &&
      getPostById.pausedAt &&
      (getPostById.intervalInDays ?? 0) > 0
    ) {
      const newDate = await this._postRepository.changeHeldRepeatDate(
        orgId,
        id,
        date
      );
      try {
        await this.startRepeatWorkflow(
          getPostById.integration.providerIdentifier,
          id,
          orgId,
          newDate.publishDate.toISOString(),
          getPostById.integration.providerVersion ?? undefined
        );
      } catch (err) {
        await this._recoverFailedHeldRepeatReschedule(orgId, id, err);
        throw err;
      }
      return newDate;
    }

    if (getPostById.state !== 'DRAFT' && !getPostById.integration) {
      throw new BadRequestException('A channel is required before scheduling');
    }

    // schedule: Set status to QUEUE and change date (reschedule the post)
    // update: Just change the date without changing the status
    const newDate = await this._postRepository
      .changeDate(
        orgId,
        id,
        date,
        getPostById.state === 'DRAFT',
        action,
        getPostById.state === 'PUBLISHED'
      )
      .catch((err: unknown) => {
        if (
          action === 'schedule' &&
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2025'
        ) {
          throw new BadRequestException(
            'This post is already published or being published; it cannot be rescheduled'
          );
        }
        throw err;
      });

    if (action === 'schedule') {
      try {
        await this.startWorkflow(
          getPostById.integration?.providerIdentifier,
          getPostById.id,
          orgId,
          getPostById.state === 'DRAFT' ? 'DRAFT' : 'QUEUE',
          getPostById.integration?.providerVersion ?? undefined
        );
      } catch (err) {
        Logger.warn(
          `Failed to re-emit post/publish for rescheduled post ${id}: ${
            (err as Error)?.message
          }`,
          PostsService.name
        );
      }
    }

    return newDate;
  }

  /**
   * A held recurring series is moved by clearing `pausedAt` and then dispatching
   * the replacement run. If that dispatch fails, the date write is already
   * committed. Re-hold the series so the published-post guard accepts another
   * schedule attempt and the held/missed list keeps a durable record, then leave
   * an in-app notification because the request's error toast is transient.
   */
  private async _recoverFailedHeldRepeatReschedule(
    orgId: string,
    postId: string,
    err: unknown
  ) {
    Logger.error(
      `Failed to restart recurring series for rescheduled post ${postId}: ${
        (err as Error)?.message ?? String(err)
      }`,
      PostsService.name
    );

    try {
      await this._postRepository.markPostPaused(postId, orgId, new Date());
    } catch (pauseErr) {
      Logger.error(
        `Failed to re-hold recurring series ${postId} after a reschedule dispatch failure: ${
          (pauseErr as Error)?.message ?? String(pauseErr)
        }`,
        PostsService.name
      );
    }

    try {
      await this._notificationService.notifyPostRescheduleFailure(orgId, postId);
    } catch (notifyErr) {
      Logger.warn(
        `Failed to record reschedule-failure notification for post ${postId}: ${
          (notifyErr as Error)?.message ?? String(notifyErr)
        }`,
        PostsService.name
      );
    }
  }

  async changeGroupDate(
    orgId: string,
    group: string,
    date: string,
    action: 'schedule' | 'update' = 'schedule'
  ) {
    await this._assertGroupNotImported(orgId, group);
    const posts = await this._postRepository.getPostRootsByGroup(orgId, group);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }
    // KAN-472: imported posts are read-only. `update` would otherwise rewrite an
    // imported row's publishDate (and clear pausedAt) without any workflow.
    posts.forEach((post) => this._assertNotImported(post));
    if (action === 'schedule' && posts.some((post) => post.state === 'PUBLISHED')) {
      throw new BadRequestException('Cannot reschedule a published post');
    }
    // A PUBLISHING row is already claimed by an in-flight publish run. Re-queuing
    // it would let a second run claim and publish it again.
    if (
      action === 'schedule' &&
      posts.some((post) => post.state === 'PUBLISHING')
    ) {
      throw new BadRequestException(
        'This post is currently being published; try again in a moment'
      );
    }
    if (
      action === 'schedule' &&
      posts.some((post) => post.state !== 'DRAFT' && !post.integration)
    ) {
      throw new BadRequestException('All posts must have an integration id');
    }

    const updated = await this._postRepository
      .changeGroupDate(orgId, posts, date, action)
      .catch((err: unknown) => {
        if (
          action === 'schedule' &&
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2025'
        ) {
          throw new BadRequestException(
            'This post is already published or being published; it cannot be rescheduled'
          );
        }
        throw err;
      });

    if (action === 'schedule') {
      for (const post of posts) {
        if (!post.integration) {
          continue;
        }
        try {
          await this.startWorkflow(
            post.integration.providerIdentifier,
            post.id,
            orgId,
            post.state === 'DRAFT' ? 'DRAFT' : 'QUEUE',
            post.integration.providerVersion ?? undefined
          );
        } catch (err) {}
      }
    }

    return updated;
  }

  async generatePostsDraft(orgId: string, body: CreateGeneratedPostsDto) {
    const getAllIntegrations = (
      await this._integrationService.getIntegrationsList(orgId)
    ).filter((f) => !f.disabled && f.providerIdentifier !== 'reddit');

    // const posts = chunk(body.posts, getAllIntegrations.length);
    const allDates = dayjs()
      .isoWeek(body.week)
      .year(body.year)
      .startOf('isoWeek');

    const dates = [...new Array(7)].map((_, i) => {
      return allDates.add(i, 'day').format('YYYY-MM-DD');
    });

    for (const integration of getAllIntegrations) {
      for (const toPost of body.posts) {
        const group = makeId(10);
        const randomDate = this.findTime(dates);

        await this.createPost(
          orgId,
          {
            type: 'draft',
            date: randomDate,
            order: '',
            shortLink: false,
            tags: [],
            posts: [
              {
                group,
                integration: {
                  id: integration.id,
                },
                settings: {
                  __type: integration.providerIdentifier as any,
                  title: '',
                  tags: [],
                  subreddit: [],
                },
                value: [
                  ...toPost.list.map((l) => ({
                    id: '',
                    content: l.post,
                    delay: 0,
                    image: [],
                  })),
                  {
                    id: '',
                    delay: 0,
                    content: `Check out the full story here:\n${
                      body.postId || body.url
                    }`,
                    image: [],
                  },
                ],
              },
            ],
          },
          'WEB'
        );
      }
    }
  }

  findAllExistingCategories() {
    return this._postRepository.findAllExistingCategories();
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._postRepository.findAllExistingTopicsOfCategory(category);
  }

  findPopularPosts(category: string, topic?: string) {
    return this._postRepository.findPopularPosts(category, topic);
  }

  async findFreeDateTime(
    orgId: string,
    options: FindFreeDateTimeOptions = {}
  ) {
    const postingSchedules = await this._integrationService.findFreeDateTime(
      orgId,
      options.integrationIds
    );

    if (!options.timezone) {
      return this.findFreeDateTimeRecursive(
        orgId,
        Array.from(
          new Set(postingSchedules.flatMap((schedule) => schedule.times))
        ),
        dayjs.utc().startOf('day'),
        0,
        365
      );
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: options.timezone });
    } catch {
      throw new BadRequestException('Invalid time zone');
    }

    return this.findFreeDateTimeInTimezone(
      orgId,
      postingSchedules,
      options.timezone,
      dayjs().tz(options.timezone).startOf('day'),
      options.integrationIds
    );
  }

  async createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._postRepository.createPopularPosts(post);
  }

  private async findFreeDateTimeRecursive(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs,
    depth = 0,
    maxDepth = 365
  ): Promise<string> {
    if (!times.length) {
      throw new BadRequestException(
        'No posting times configured for this organization'
      );
    }

    if (depth >= maxDepth) {
      throw new BadRequestException(
        'Unable to find a free publishing slot within the configured time window'
      );
    }

    const list = await this._postRepository.getPostsCountsByDates(
      orgId,
      times,
      date
    );

    if (!list.length) {
      return this.findFreeDateTimeRecursive(
        orgId,
        times,
        date.add(1, 'day'),
        depth + 1,
        maxDepth
      );
    }

    const num = list.reduce<null | number>((prev, curr) => {
      if (prev === null || prev > curr) {
        return curr;
      }
      return prev;
    }, null) as number;

    return date.clone().add(num, 'minutes').format('YYYY-MM-DDTHH:mm:00');
  }

  private async findFreeDateTimeInTimezone(
    orgId: string,
    postingSchedules: { id: string; times: number[] }[],
    timezoneName: string,
    date: dayjs.Dayjs,
    integrationIds?: string[],
    depth = 0,
    maxDepth = 365
  ): Promise<string> {
    if (!postingSchedules.some((schedule) => schedule.times.length)) {
      throw new BadRequestException(
        'No posting times configured for this organization'
      );
    }

    if (depth >= maxDepth) {
      throw new BadRequestException(
        'Unable to find a free publishing slot within the configured time window'
      );
    }

    const localDay = date.format('YYYY-MM-DD');
    const utcDay = dayjs.utc(localDay);
    const candidates = new Map<number, dayjs.Dayjs>();

    for (const schedule of postingSchedules) {
      const legacy = isLegacyPostingSchedule(schedule.times);
      const times = legacy ? LOCAL_DAYTIME_POSTING_TIMES : schedule.times;
      for (const time of times) {
        const candidate = legacy
          ? dayjs.tz(localDay, timezoneName).add(time, 'minute')
          : utcDay.add(time, 'minute');
        const value = candidate.second(0).millisecond(0);
        candidates.set(value.valueOf(), value);
      }
    }

    const sortedCandidates = Array.from(candidates.values()).sort(
      (a, b) => a.valueOf() - b.valueOf()
    );
    const available = await this._postRepository.getAvailablePostingDates(
      orgId,
      sortedCandidates.map((candidate) => candidate.toDate()),
      integrationIds
    );

    if (!available.length) {
      return this.findFreeDateTimeInTimezone(
        orgId,
        postingSchedules,
        timezoneName,
        date.add(1, 'day'),
        integrationIds,
        depth + 1,
        maxDepth
      );
    }

    return dayjs.utc(available[0]).format('YYYY-MM-DDTHH:mm:00');
  }

  /**
   * Pick a random time slot on one of the supplied draft dates.
   * Bounded so a week entirely in the past cannot recurse forever.
   */
  private findTime(dates: string[], maxAttempts = 1000): string {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const totalMinutes = Math.floor(randomInt(144)) * 10;

      // Convert total minutes to hours and minutes
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;

      // Format hours and minutes to always be two digits
      const formattedHours = hours.toString().padStart(2, '0');
      const formattedMinutes = minutes.toString().padStart(2, '0');
      const randomDate =
        shuffle(dates)[0] + 'T' + `${formattedHours}:${formattedMinutes}:00`;

      if (!dayjs(randomDate).isBefore(dayjs())) {
        return randomDate;
      }
    }

    throw new BadRequestException(
      'Unable to find a future draft time in the selected week'
    );
  }

  async getComments(orgId: string, postId: string) {
    const post = await this._postRepository.getPost(postId, orgId);
    if (!post) {
      throw new BadRequestException('Post not found');
    }
    return this._postRepository.getComments(orgId, postId);
  }

  getTags(orgId: string) {
    return this._postRepository.getTags(orgId);
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._postRepository.createTag(orgId, body);
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._postRepository.editTag(id, orgId, body);
  }

  deleteTag(id: string, orgId: string) {
    return this._postRepository.deleteTag(id, orgId);
  }

  async updatePostTags(
    orgId: string,
    postId: string,
    tags: { value: string; label: string }[]
  ) {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    return this._postRepository.updatePostTags(orgId, postId, tags);
  }

  async createComment(
    orgId: string,
    userId: string,
    postId: string,
    comment: string
  ) {
    // 4.1c: verify the post is in this org before writing an internal comment —
    // the repository createComment does not scope by org, so without this a
    // member could comment on another tenant's post by id.
    const post = await this.getPostById(postId, orgId);
    if (!post) {
      throw new BadRequestException('Post not found');
    }
    return this._postRepository.createComment(orgId, userId, postId, comment);
  }

  /**
   * Enforce the remaining POSTS_PER_MONTH quota for a queue-producing batch,
   * mirroring the PermissionsService POSTS_PER_MONTH computation — which only
   * fires once per request, so a large batch would otherwise blow past the cap.
   *
   * Uses the same grace-aware effective limits as the guard — baseline tier +
   * add-on extras + manual overrides — and the same billing-month anchor, so a
   * batch the guard admitted is never rejected here against a raw plan cap or a
   * different window. No-op when billing is disabled.
   */
  async enforcePostsBudget(orgId: string, requestedCount: number) {
    if (!billingEnabled() || requestedCount <= 0) {
      return;
    }

    const stored =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);
    const { subscription, options } = effectivePlanLimits(
      stored,
      billingEnabled()
    );

    const anchor = dayjs(
      subscription?.createdAt ??
        (await this._subscriptionService.getOrganizationCreatedAt(orgId))
    );
    const totalMonthPast = Math.abs(anchor.diff(dayjs(), 'month'));
    const checkFrom = anchor.add(totalMonthPast, 'month');
    const used = await this._postRepository.countPostsFromDay(
      orgId,
      checkFrom.toDate()
    );

    if (used + requestedCount > options.posts_per_month) {
      throw new HttpException(
        {
          message: `Posts per month limit reached (${options.posts_per_month}). This request would create ${requestedCount} post(s).`,
        },
        HttpStatus.PAYMENT_REQUIRED
      );
    }
  }

  /**
   * Bulk-create posts from an array of simplified row DTOs. Each row is
   * validated independently; errors/warnings are returned per row without
   * failing the whole batch.
   *
   * Every channel post goes through `validateAndCreatePost` — the same
   * per-provider validation (settings DTO, media checkValidity, length) the
   * composer and public API use — so an invalid post is reported here instead
   * of failing at publish time. A row's `mediaUrl` is downloaded (SSRF-safe)
   * into the org's media library once and attached to every channel post; a
   * media failure fails the whole row before any post is created.
   */
  async bulkCreate(
    orgId: string,
    body: BulkCreatePostsDto,
  ): Promise<{ rows: Array<{ index: number; success: boolean; postId?: string; error?: string; warnings?: string[] }> }> {
    const results: Array<{ index: number; success: boolean; postId?: string; error?: string; warnings?: string[] }> = [];

    // Enforce the monthly quota against the whole request up front (rows ×
    // channels) — createPost's per-post gate is not re-checked in this loop.
    const requestedCount = (body.rows || []).reduce(
      (sum, r) => sum + (r.channels?.length || 0),
      0
    );
    await this.enforcePostsBudget(orgId, requestedCount);

    const integrations = await this._integrationService.getIntegrationsList(orgId);
    const activeIntegrations = integrations.filter((f) => !f.disabled && !f.deletedAt);

    for (let i = 0; i < body.rows.length; i++) {
      const row = body.rows[i];
      const rowWarnings: string[] = [];
      let rowError: string | undefined;
      const postIds: string[] = [];

      // Reject scheduling in the past — a past date publishes immediately.
      if (row.scheduleAt && dayjs.utc(row.scheduleAt).isBefore(dayjs.utc())) {
        results.push({
          index: i,
          success: false,
          error: 'Cannot schedule a post in the past',
        });
        continue;
      }

      let image: Array<{ id: string; path: string }> = [];
      if (row.mediaUrl?.trim()) {
        try {
          image = [await this._importBulkMedia(orgId, row.mediaUrl.trim())];
        } catch (err: any) {
          results.push({ index: i, success: false, error: this._errorText(err) });
          continue;
        }
      }

      try {
        for (const channelId of row.channels) {
          const integration = activeIntegrations.find(
            (int) => int.id === channelId || int.providerIdentifier === channelId,
          );
          if (!integration) {
            rowWarnings.push(`Channel "${channelId}" not found or disabled — skipped`);
            continue;
          }

          try {
            const created = await this.validateAndCreatePost(orgId, {
              type: 'schedule',
              date: row.scheduleAt,
              order: '',
              shortLink: false,
              tags: [],
              campaignId: row.campaignId,
              posts: [
                {
                  group: `bulk-${Date.now()}-${i}`,
                  integration: { id: integration.id },
                  settings: { __type: integration.providerIdentifier },
                  value: [{
                    id: '',
                    content: row.content,
                    delay: 0,
                    image,
                  }],
                },
              ],
            }, 'WEB');

            if (created?.length) {
              postIds.push(created[0].postId);
            }
          } catch (err: any) {
            rowWarnings.push(`Failed to create post for "${channelId}": ${this._errorText(err)}`);
          }
        }
      } catch (err: any) {
        rowError = err.message;
      }

      // Every channel failed — remove the imported media so a failed row does
      // not leave an orphan file in the org's library counting against quota.
      if (postIds.length === 0 && image.length > 0) {
        await this._fileService.deleteFile(orgId, image[0].id).catch(() => undefined);
      }

      results.push({
        index: i,
        success: !rowError && postIds.length > 0,
        postId: postIds[0],
        error: rowError,
        warnings: rowWarnings.length > 0 ? rowWarnings : undefined,
      });
    }

    return { rows: results };
  }

  /** Supported bulk-import media types, shared with the composer and API. */
  private _unsupportedBulkMediaMessage(): string {
    return `media_url must point to a supported image or video (${POSTABLE_MEDIA_EXTENSIONS.join(
      ', ',
    )})`;
  }

  /**
   * Download a bulk-import `media_url` into the org's media library via the
   * shared `FileService.importFromUrl` path (safeFetch, 512 MB cap, MIME
   * allow-list, storage quota). Posts take only the provider-supported
   * image/video subset, so anything else is removed again and rejected.
   */
  private async _importBulkMedia(
    orgId: string,
    mediaUrl: string,
  ): Promise<{ id: string; path: string }> {
    if (!(await isSafePublicHttpsUrl(mediaUrl))) {
      throw new BadRequestException('media_url must be a public https:// URL');
    }
    let file: { id: string; path: string; type?: string | null };
    try {
      file = await this._fileService.importFromUrl(orgId, {
        url: mediaUrl,
        name: new URL(mediaUrl).pathname.split('/').pop() || 'bulk-import-media',
        source: 'bulk-import',
      });
    } catch (err) {
      throw new BadRequestException(
        `Could not import media_url: ${this._errorText(err)}`,
      );
    }
    // The upload pipe rewrites the stored filename to the sniffed extension,
    // so this also catches a `.png` URL whose bytes are a `.mov`/audio file.
    if (
      (file.type !== 'image' && file.type !== 'video') ||
      !hasPostableMediaExtension(file.path)
    ) {
      await this._fileService.deleteFile(orgId, file.id).catch(() => undefined);
      throw new BadRequestException(this._unsupportedBulkMediaMessage());
    }
    return { id: file.id, path: file.path };
  }

  /** Human-readable message from an HttpException / PostValidationException / Error. */
  private _errorText(err: any): string {
    const res = typeof err?.getResponse === 'function' ? err.getResponse() : undefined;
    if (typeof res === 'string') return res;
    if (Array.isArray(res?.message)) return res.message.join('; ');
    if (typeof res?.message === 'string') return res.message;
    if (typeof res?.error === 'string') return res.error;
    return err?.message || 'Unknown error';
  }

  getTotalCount(orgId: string) {
    return this._postRepository.getTotalPostCount(orgId);
  }

  getScheduledCount(orgId: string) {
    return this._postRepository.getScheduledPostCount(orgId);
  }

  getPublishedCountSince(orgId: string, since: Date) {
    return this._postRepository.getPublishedPostCountSince(orgId, since);
  }

  getDraftCount(orgId: string) {
    return this._postRepository.getDraftPostCount(orgId);
  }

  getUpcomingPosts(orgId: string, limit: number) {
    return this._postRepository.getUpcomingPosts(orgId, limit);
  }

  getFailedPosts(orgId: string, since: Date, limit: number) {
    return this._postRepository.getFailedPosts(orgId, since, limit);
  }

  getFailedPostCount(orgId: string, since: Date) {
    return this._postRepository.getFailedPostCount(orgId, since);
  }

  async getTopPosts(orgId: string, since: Date, limit: number) {
    const posts = await this._postRepository.getTopPosts(orgId, since, limit);
    return posts
      .map((p: any) => ({
        ...p,
        engagement: (p.lastViews || 0) + (p.lastLikes || 0) + (p.lastComments || 0),
      }))
      .sort((a: any, b: any) => b.engagement - a.engagement)
      .slice(0, limit);
  }

  getPendingApprovalPosts(orgId: string, limit: number) {
    return this._postRepository.getPendingApprovalPosts(orgId, limit);
  }

  getPendingApprovalPostCount(orgId: string) {
    return this._postRepository.getPendingApprovalPostCount(orgId);
  }

  async getSchedule(orgId: string, days: number, tz: string) {
    const safeTz = tz || 'UTC';
    const now = dayjs().tz(safeTz);
    const from = now.startOf('day').toDate();
    const to = now.add(days - 1, 'day').endOf('day').toDate();

    const [dates, trailingCount] = await Promise.all([
      this._postRepository.getScheduledPostDates(orgId, from, to),
      this._postRepository.countPostsFromDay(
        orgId,
        now.subtract(14, 'day').startOf('day').toDate()
      ),
    ]);

    const dayMap = new Map<string, number>();
    for (let i = 0; i < days; i++) {
      const d = now.add(i, 'day').format('YYYY-MM-DD');
      dayMap.set(d, 0);
    }

    for (const { publishDate } of dates) {
      const key = dayjs(publishDate).tz(safeTz).format('YYYY-MM-DD');
      if (dayMap.has(key)) {
        dayMap.set(key, dayMap.get(key)! + 1);
      }
    }

    const daysArray = Array.from(dayMap.entries()).map(([date, count]) => ({
      date,
      count,
    }));

    const avg = trailingCount / 14;
    const gaps =
      avg >= 1
        ? daysArray.filter((d) => d.count === 0).map((d) => d.date)
        : [];

    return { days: daysArray, gaps };
  }

  async retryPost(orgId: string, postId: string) {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.organizationId !== orgId) {
      throw new BadRequestException('Post not found');
    }
    this._assertNotImported(post);

    if (post.state !== State.ERROR) {
      throw new BadRequestException('Post is not in an error state');
    }

    let publishDate = post.publishDate;
    if (dayjs(publishDate).isBefore(dayjs())) {
      publishDate = dayjs().add(1, 'minute').toDate();
    }

    await this._postRepository.retryPost(postId, orgId, publishDate);

    try {
      await this.startWorkflow(
        post.integration!.providerIdentifier,
        post.id,
        orgId,
        State.QUEUE,
        post.integration!.providerVersion ?? undefined
      );
    } catch (err) {
      Logger.warn(
        `Failed to re-emit post/publish for retried post ${postId}: ${
          (err as Error)?.message
        }`,
        PostsService.name
      );
    }

    return { success: true };
  }
}
