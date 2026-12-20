import { Injectable, Logger } from '@nestjs/common';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { Integration, Post, State } from '@prisma/client';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { splitReleaseUrls } from '@postmill-ai/helpers/utils/release.urls';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import {
  AuthTokenDetails,
  PostResponse,
} from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  redactError,
  type PostRelease,
} from '@postmill-ai/provider-kernel';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { PROVIDER_CAPABILITIES } from '@postmill-ai/nestjs-libraries/integrations/social/provider-capabilities';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { BadBodyError } from '@postmill-ai/nestjs-libraries/inngest/errors/bad-body.error';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors/refresh-token.error';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { runWithVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { CampaignsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.repository';
import {
  PostsRepository,
  STALE_PUBLISHING_REVIEW_MESSAGE,
  StalePublishingFlag,
} from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.repository';
import { v4 as uuidv4 } from 'uuid';
import { CircuitBreakerService } from '@postmill-ai/nestjs-libraries/ai/governance/circuit-breaker.service';
import { webhookSignature, webhookTimeoutMs } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import dayjs from 'dayjs';
import { appendUtmToUrl } from '@postmill-ai/nestjs-libraries/utils/utm';

/** Error text recorded on a post whose workspace has no live billing plan (KAN-2707). */
export const NO_ACTIVE_PLAN_MESSAGE =
  'This workspace has no active plan. Choose a plan in Settings > Subscription, then retry the post.';

// Drops fields the workflow and downstream activities never read — biggest wins are `error` (grows per retry) and `childrenPost` (Prisma side-loads it on every recursive row).
// `parentPostId` is retained so the publish handler can recognise a thread
// child from the slimmed payload (KAN-2774).
// 2.5: also strips the decrypted OAuth secrets (`token`/`refreshToken`/
// `customInstanceDetails`) from the side-loaded `integration` so plaintext
// secrets never land in Inngest run state. The publish/refresh steps re-read the
// decrypted integration by id from the DB (see `_withDecryptedIntegration`).
function slimPost(post: any) {
  if (!post) return post;
  const {
    error,
    childrenPost,
    tags,
    description,
    title,
    deletedAt,
    updatedAt,
    comments,
    errors,
    integration,
    ...rest
  } = post;
  if (!integration) return rest;
  const {
    token,
    refreshToken,
    customInstanceDetails,
    ...safeIntegration
  } = integration;
  return { ...rest, integration: safeIntegration };
}

@Injectable()
export class PostActivity {
  private readonly logger = new Logger(PostActivity.name);

  // D2: per-(provider, org) circuit breaker around the social post() path. The
  // breaker is process-local and conservative — `SocialAbstract.fetch` already
  // retries transient 429/5xx internally, so a thrown post() error is post-retry
  // ("hard"). Opens only after several consecutive hard failures, then fast-fails
  // during cooldown and half-opens with a single probe.
  private readonly _socialBreaker = new CircuitBreakerService({
    failureThreshold: 5,
    cooldownMs: 60_000,
  });

  constructor(
    private _postService: PostsService,
    private _organizationService: OrganizationService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _subscriptionService: SubscriptionService,
    private _channelEgressService: ChannelEgressService,
    // layering: sanctioned leaf-read — UTM append only needs the campaign's
    // utmEnabled flag; CampaignsService depends on PostsService, so routing up
    // through the service layer would create a NestJS dependency-injection cycle.
    private _campaignsRepository: CampaignsRepository,
    // layering: sanctioned leaf-read — atomic publish claim delegates straight
    // to the repo (mirrors the injected _campaignsRepository above).
    private _postsRepository: PostsRepository
  ) {}

  // 0.7: atomic publish-state claim. Delegates to the repository's
  // `updateMany({ state: 'QUEUE' → 'PUBLISHING' })` which returns the row count
  // (1 = this run won the claim, 0 = a concurrent/stale run already claimed it).
  // KAN-948: the same write records the claim marker + Inngest run id so a later
  // recovery sweep knows the row was at least claimed. The attempt stamp is
  // written separately, immediately before the provider call.
  async claimForPublish(id: string, orgId: string, runId?: string) {
    return this._postsRepository.claimForPublish(id, orgId, runId);
  }

  // KAN-2817: follow-up thread children use this claim when the run has just
  // published or seeded their parent. It accepts QUEUE, DRAFT and ERROR, and
  // leaves PUBLISHING/PUBLISHED rows to their owner / repost rule.
  async claimChildForPublish(id: string, orgId: string, runId?: string) {
    return this._postsRepository.claimChildForPublish(id, orgId, runId);
  }

  async markPublishAttempt(id: string, orgId: string) {
    return this._postsRepository.markPublishAttempt(id, orgId);
  }

  async claimForRepeat(
    id: string,
    orgId: string,
    repeatGeneration: number,
    occurrenceDate: Date
  ) {
    return this._postsRepository.claimForRepeat(
      id,
      orgId,
      repeatGeneration,
      occurrenceDate
    );
  }

  async isOrganizationPaused(orgId: string) {
    const organization = await this._organizationService.getPauseState(orgId);
    return !!organization?.pausedAt;
  }

  // Resolve the per-channel VPN proxy dispatcher (or undefined) for a publish.
  // Non-fatal: any resolution failure falls back to direct egress so a VPN
  // misconfig never blocks a post.
  private async _resolveVpnDispatcher(integration: Integration) {
    return this._channelEgressService.resolve(integration);
  }

  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  async importPublishedPosts(payload: {
    integrationId: string;
    organizationId: string;
  }): Promise<{ fetched: number; inserted: number; skipped: number }> {
    const empty = { fetched: 0, inserted: 0, skipped: 0 };
    const integration = await this._integrationService.getIntegrationById(
      payload.organizationId,
      payload.integrationId
    );
    if (!integration || integration.type !== 'social') return empty;

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      integration.providerIdentifier,
      integration.providerVersion ?? undefined
    );
    if (!provider?.listPublishedPosts) return empty;

    try {
      const vpnDispatcher = await this._resolveVpnDispatcher(integration);
      return await runWithVpnDispatcher(vpnDispatcher, async () => {
        let token = integration.token;
        if (
          integration.tokenExpiration &&
          dayjs(integration.tokenExpiration).isBefore(dayjs())
        ) {
          const refreshed = await this._refreshIntegrationService.refresh(integration);
          if (!refreshed) return empty;
          token = refreshed.accessToken;
          if (provider.refreshWait) await timer(10000);
        }

        const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
          integration,
          await this._integrationManager.requireClientInformation(
            integration.providerIdentifier,
            integration.organizationId,
            integration.providerConfigId
          ).catch(() => undefined)
        );
        const posts = await provider.listPublishedPosts(
          integration.internalId,
          token,
          dayjs().subtract(30, 'day').toDate(),
          50,
          integration,
          clientInformation
        );
        const result = await this._postsRepository.importPublishedPosts(
          integration.organizationId,
          integration.id,
          integration.providerIdentifier,
          posts
        );
        return { fetched: posts.length, ...result };
      });
    } catch (err) {
      this.logger.error(
        `PostActivity: published-post import failed for integration ${integration.id}:`,
        {
          integrationId: integration.id,
          providerId: integration.providerIdentifier,
          error: redactError((err as Error)?.message || String(err), 500),
        }
      );
      return empty;
    }
  }

  // 2.5: the integration carried in step state has been slimmed of its decrypted
  // token/refreshToken (see slimPost). Any step that actually posts or refreshes
  // re-reads the decrypted integration by id from the DB — which
  // refreshTokenWithCause has already persisted after a rotation, so a refresh
  // followed by a re-post picks up the fresh token.
  private async _withDecryptedIntegration(
    integration: Integration
  ): Promise<Integration> {
    if ((integration as any)?.token) {
      return integration;
    }
    const full = await this._integrationService.getIntegrationById(
      integration.organizationId,
      integration.id
    );
    return ((full as unknown) as Integration) ?? integration;
  }

  /**
   * KAN-2371: state-update half of the missing-post sweep. Runs in its own
   * durable step so the flagged row identities are memoized before any
   * cancel/notification side effect attempt. Once these writes move rows out
   * of PUBLISHING, a re-run would not find them again, so the returned list
   * must drive the retriable side effects rather than a second query.
   */
  async recoverStalePublishing(): Promise<StalePublishingFlag[]> {
    // KAN-1084: rows past the automatic recovery window are surfaced as retryable
    // ERROR instead of being dispatched months late or sitting nonterminal
    // forever. QUEUE flagging runs first so the finder never sees them.
    await this._postService.flagAgedOutQueueAsError();
    // KAN-1084: PUBLISHING rows past the requeue floor become ERROR too, but only
    // after the 3-hour updatedAt grace so a just-claimed live run is not flagged.
    await this._postService.flagAgedOutPublishingAsError();

    // 0.7 follow-up + KAN-948: recover posts orphaned in PUBLISHING (a terminal
    // run loss after the atomic claim). Only rows that were claimed but never
    // attempted go back to QUEUE for the finder; rows that may already have
    // published are flagged for an operator instead. Idempotent.
    const recovery = await this._postService.recoverStalePublishing();

    if (recovery.flagged.length) {
      this.logger.error(
        `Publish outcome unknown for ${recovery.flagged.length} stale PUBLISHING post(s); ` +
          `flagged for operator review: ${recovery.flagged
            .map((row) => row.id)
            .join(', ')}`
      );
    }

    return recovery.flagged;
  }

  /**
   * KAN-2371: side-effect half of the stale PUBLISHING recovery. Receives the
   * flagged identities memoized by the durable recovery step so a failed cancel
   * or review notice is retried instead of being skipped after the rows have
   * already left PUBLISHING.
   */
  async notifyStalePublishing(
    flagged: StalePublishingFlag[]
  ): Promise<void> {
    for (const row of flagged) {
      if (isInngestEnabled()) {
        // Stop any lingering run before an operator decides what to do.
        await inngest.send({
          name: 'post/cancel',
          data: { postId: row.id },
        });
      }
      await this.notifyPostPublishOutcomeUnknown(
        row.organizationId,
        row.integrationName,
        row.id,
        STALE_PUBLISHING_REVIEW_MESSAGE
      );
    }
  }

  async searchForMissingThreeHoursPosts() {
    const list = await this._postService.searchForMissingThreeHoursPosts();
    for (const post of list) {
      // 5.4: thread the row's pinned version so recovery resolves the EXACT
      // adapter (the providerVersion selected in searchForMissingThreeHoursPosts
      // was otherwise dead). Safe post-1.3: a retired version resolves to
      // undefined (→ maxConcurrentJob defaults to 1, recovery still enqueues; the
      // publish step surfaces the retired adapter) rather than aborting the sweep.
      const provider = this._integrationManager.getSocialIntegrationUnchecked(
        post.integration.providerIdentifier,
        post.integration.providerVersion ?? undefined
      );
      const taskQueue = post.integration.providerIdentifier
        .split('-')[0]
        .toLowerCase();
      const maxConcurrentJob = provider?.maxConcurrentJob ?? 1;

      if (isInngestEnabled()) {
        await inngest.send({
          name: 'post/cancel',
          data: { postId: post.id },
        });
        await inngest.send({
          name: 'post/publish',
          data: {
            postId: post.id,
            organizationId: post.organizationId,
            taskQueue,
            maxConcurrentJob,
            postNow: true,
          },
          // 0.8: unique-per-send id so successive hourly recovery attempts (and a
          // reschedule's replacement event) are not deduped against a constant
          // `post_${id}` for ~24h. Double-sends are now caught by the 0.7 atomic
          // claim, not by Inngest event dedup.
          id: `post_${post.id}_recovery_${uuidv4()}`,
        });
      } else {
        this.logger.debug(
          `Inngest disabled; skipping recovery re-enqueue for post ${post.id}`
        );
      }
    }
  }

  async updatePost(
    id: string,
    postId: string,
    releaseURL: string,
    orgId: string,
    settings?: Record<string, any>,
    additionalReleases?: PostRelease[]
  ) {
    await this._postService.updatePost(
      id,
      postId,
      releaseURL,
      orgId,
      settings,
      additionalReleases
    );
  }

  /**
   * A provider can return HTTP 200 yet report that the post was not sent
   * (Kick/Twitch chat drop the message). Never let that reach `updatePost` or
   * the published notification: fail the publish step instead. BadBodyError is
   * non-retryable, so a permanently rejected post does not hammer the provider.
   */
  private _assertPostResponsesAccepted(
    responses: PostResponse[] | undefined | null,
    providerIdentifier = ''
  ): PostResponse[] {
    const rejected = (responses || []).find((response) => {
      const status = String(response?.status || '').toLowerCase();
      return status === 'error' || status === 'failed';
    });

    if (rejected) {
      throw new BadBodyError(
        providerIdentifier,
        '{}',
        '',
        rejected.error ||
          `Provider ${providerIdentifier || 'unknown'} did not publish the post (status: ${rejected.status})`
      );
    }

    return responses as PostResponse[];
  }

  /**
   * Shared publish-time entitlement check. Uses the same liveness rule as the
   * other billing gates (`isSubscriptionLive`): a soft-deleted row, a lapsed
   * dunning grace window, or a row past its cancelAt slack does not entitle the
   * workspace to publish. The caller decides how to surface a missing plan
   * (KAN-2707); the fetch helpers below stay post-only.
   */
  async hasActivePublishingPlan(orgId: string): Promise<boolean> {
    if (!billingEnabled()) {
      return true;
    }
    const subscription = await this._subscriptionService.getSubscription(orgId);
    return isSubscriptionLive(subscription);
  }

  async getPost(orgId: string, postId: string) {
    const post = await this._postService.getPostById(postId, orgId);
    // 4.4b: getPostById can return null for a missing/foreign id — guard before
    // reading .deletedAt so a deleted/absent post returns false instead of
    // throwing inside step.run.
    if (!post || post.deletedAt) {
      return false;
    }

    return slimPost(post);
  }

  async getPostsList(orgId: string, postId: string) {
    let getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0) {
      return [];
    }
    // A retried thread follow-up starts from the failed child row. Walk up to
    // the thread root so the publish run has the already-published parent ids
    // (root post id / previous comment id) needed to resume only that child.
    const seen = new Set<string>();
    while (getPosts[0].parentPostId && !seen.has(getPosts[0].id)) {
      seen.add(getPosts[0].id);
      const parentPosts = await this._postService.getPostsRecursively(
        getPosts[0].parentPostId,
        true,
        orgId
      );
      if (!parentPosts || parentPosts.length === 0) {
        return [];
      }
      getPosts = parentPosts;
    }
    if (getPosts[0].parentPostId) {
      return [];
    }

    return getPosts.map(slimPost);
  }

  async isCommentable(integration: Integration) {
    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    return !!getIntegration.comment;
  }

  async supportsFirstComment(integration: Integration) {
    const capabilities =
      PROVIDER_CAPABILITIES[
        integration.providerIdentifier as keyof typeof PROVIDER_CAPABILITIES
      ];
    if (!capabilities?.firstComment) {
      return false;
    }

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    return !!getIntegration.comment;
  }

  // Delete-after-claim race guard: the atomic claim flips state to PUBLISHING
  // before the publish work, and a group delete landing after it is never
  // re-checked. Re-read the post's deletedAt (cheap primary-key lookup) and
  // bail quietly — the caller treats an empty result as "nothing published,
  // end the run", so no spurious ERROR state or failure notification lands on
  // a post the user deleted. Every post in a group is soft-deleted together,
  // so checking the first payload post covers threads too.
  private async _bailIfDeleted(posts: Post[]): Promise<boolean> {
    const id = posts?.[0]?.id;
    if (!id) {
      return false;
    }
    const deleted = await this._postsRepository.isDeleted(id);
    if (deleted) {
      this.logger.warn(`Skipping publish for post ${id} — post was deleted`);
    }
    return deleted;
  }

  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[],
    publishedAt?: string
  ) {
    if (await this._bailIfDeleted(posts)) {
      return [];
    }

    // 2.5: re-read the decrypted token (slimmed out of step state).
    integration = await this._withDecryptedIntegration(integration);

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    const clientInformation = await this._integrationManager.requireClientInformation(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerConfigId
    ).catch(() => undefined);

    const commentPayload = await Promise.all(
      (newPosts || []).map(async (p) => {
        const settings = JSON.parse(p.settings || '{}');
        const stablePublishedAt =
          publishedAt ||
          (p.publishDate ? new Date(p.publishDate).toISOString() : undefined);
        return {
          id: p.id,
          message: stripHtmlValidation(
            getIntegration.editor,
            p.content,
            true,
            false,
            !/<\/?[a-z][\s\S]*>/i.test(p.content),
            getIntegration.mentionFormat
          ),
          settings,
          media: await this._postService.updateMedia(
            p.id,
            JSON.parse(p.image || '[]'),
            getIntegration?.convertToJPEG || false,
            integration.organizationId
          ),
          // Prefer the occurrence timestamp supplied by the caller: repeat
          // occurrences share this row, so the row's publishDate would make a
          // retry reuse the first occurrence's signed event id.
          ...(stablePublishedAt ? { publishedAt: stablePublishedAt } : {}),
          // 2.2: lift the composer's poll (stored in settings) to the top level.
          ...(settings.poll ? { poll: settings.poll } : {}),
        };
      })
    );

    // 2.2: never publish a plain comment when a poll was requested on a provider
    // that can't do polls.
    this._assertPollSupported(integration.providerIdentifier, commentPayload);

    return this._channelEgressService.run(integration, async () =>
      this._assertPostResponsesAccepted(
        await getIntegration.comment(
          integration.internalId,
          postId,
          lastPostId,
          integration.token,
          commentPayload,
          integration,
          clientInformation
        ),
        integration.providerIdentifier
      )
    );
  }

  async postThreadFinisher(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    post: Post
  ) {
    const settings = JSON.parse(post.settings || '{}');
    if (
      !['x', 'threads', 'bluesky'].includes(integration.providerIdentifier) ||
      !settings.active_thread_finisher ||
      typeof settings.thread_finisher !== 'string' ||
      !settings.thread_finisher.trim()
    ) {
      return [];
    }

    return this.postComment(postId, lastPostId, integration, [
      {
        ...post,
        content: settings.thread_finisher,
        image: '[]',
      },
    ]);
  }

  async postFirstComment(
    postId: string,
    integration: Integration,
    firstComment: string,
    originalSettings?: Record<string, unknown>,
    publishedAt?: string
  ) {
    // 2.5: re-read the decrypted token (slimmed out of step state).
    integration = await this._withDecryptedIntegration(integration);

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    const clientInformation = await this._integrationManager.requireClientInformation(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerConfigId
    ).catch(() => undefined);

    return this._channelEgressService.run(integration, async () =>
      this._assertPostResponsesAccepted(
        await getIntegration.comment(
          integration.internalId,
          postId,
          undefined,
          integration.token,
          [
            {
              id: makeId(10),
              message: stripHtmlValidation(
                getIntegration.editor,
                firstComment,
                true,
                false,
                !/<\/?[a-z][\s\S]*>/i.test(firstComment),
                getIntegration.mentionFormat
              ),
              // Providers whose comments need the original post's targeting (e.g.
              // Discord's settings.channel for the thread's parent channel) must
              // see it — an empty settings object 404s the thread creation.
              settings: originalSettings || {},
              media: [],
              ...(publishedAt ? { publishedAt } : {}),
            },
          ],
          integration,
          clientInformation
        ),
        integration.providerIdentifier
      )
    );
  }

  private async _maybeAppendUtm(content: string, campaignId: string | null, organizationId: string, providerIdentifier: string): Promise<string> {
    if (!campaignId) return content;
    const campaign = await this._campaignsRepository.findById(campaignId, organizationId);
    if (!campaign?.utmEnabled) return content;

    const slug = encodeURIComponent(campaign.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, ''));
    const utm = `utm_campaign=${slug}&utm_source=${encodeURIComponent(providerIdentifier)}&utm_medium=social`;

    return content.replace(/(https?:\/\/[^\s<"']+)/g, (url) =>
      appendUtmToUrl(url, utm)
    );
  }

  // 2.2: capability guard. If any payload item carries a poll but the provider's
  // `poll` capability is false, throw a non-retriable BadBodyError so the post is
  // never silently published as a plain post.
  private _assertPollSupported(
    providerIdentifier: string,
    payload: { poll?: unknown }[]
  ) {
    if (!payload.some((p) => p.poll)) {
      return;
    }
    const capabilities =
      PROVIDER_CAPABILITIES[
        providerIdentifier as keyof typeof PROVIDER_CAPABILITIES
      ];
    if (!capabilities?.poll) {
      throw new BadBodyError(
        providerIdentifier,
        '{}',
        '',
        `Provider ${providerIdentifier} does not support polls`
      );
    }
  }

  async postSocial(
    integration: Integration,
    posts: Post[],
    publishedAt?: string
  ) {
    if (await this._bailIfDeleted(posts)) {
      return [];
    }

    if (!(await this.hasActivePublishingPlan(integration.organizationId))) {
      throw new Error(NO_ACTIVE_PLAN_MESSAGE);
    }

    // 2.5: re-read the decrypted token (slimmed out of step state).
    integration = await this._withDecryptedIntegration(integration);

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    const clientInformation = await this._integrationManager.requireClientInformation(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerConfigId
    ).catch(() => undefined);

    // If the channel has an enabled VPN selection, route every outbound request
    // this provider makes through that region's proxy via AsyncLocalStorage.
    const vpnDispatcher = await this._resolveVpnDispatcher(integration);

    const postPayload = await Promise.all(
      (newPosts || []).map(async (p) => {
        const contentWithUtm = await this._maybeAppendUtm(
          p.content,
          p.campaignId,
          integration.organizationId,
          integration.providerIdentifier
        );
        const settings = JSON.parse(p.settings || '{}');
        const stablePublishedAt =
          publishedAt ||
          (p.publishDate ? new Date(p.publishDate).toISOString() : undefined);
        return {
          id: p.id,
          message: stripHtmlValidation(
            getIntegration.editor,
            contentWithUtm,
            true,
            false,
            !/<\/?[a-z][\s\S]*>/i.test(contentWithUtm),
            getIntegration.mentionFormat
          ),
          settings,
          media: await this._postService.updateMedia(
            p.id,
            JSON.parse(p.image || '[]'),
            getIntegration?.convertToJPEG || false,
            integration.organizationId
          ),
          // Prefer the occurrence timestamp supplied by the caller: repeat
          // occurrences share this row, so the row's publishDate would make a
          // retry reuse the first occurrence's signed event id.
          ...(stablePublishedAt ? { publishedAt: stablePublishedAt } : {}),
          // 2.2: lift the composer's poll (stored in settings) up to the
          // top-level `poll` the adapter reads.
          ...(settings.poll ? { poll: settings.poll } : {}),
        };
      })
    );

    // 2.2: never publish a plain post when a poll was requested but this provider
    // can't do polls — fail hard (non-retriable) instead of silently dropping it.
    this._assertPollSupported(integration.providerIdentifier, postPayload);

    // D2: short-circuit when this provider×org breaker is OPEN.
    const breakerKey = `${integration.providerIdentifier}:${integration.organizationId}`;
    if (!this._socialBreaker.canAttempt(breakerKey)) {
      throw new Error(
        `Provider ${integration.providerIdentifier} temporarily unavailable (circuit open) — skipping to retry later`
      );
    }

    let postNow;
    try {
      postNow = await runWithVpnDispatcher(vpnDispatcher, () =>
        getIntegration.post(
          integration.internalId,
          integration.token,
          postPayload,
          integration,
          clientInformation
        )
      );
      this._socialBreaker.recordSuccess(breakerKey);
    } catch (err) {
      // Only count infra-class failures (timeouts, 5xx, network) toward the breaker.
      // BadBodyError is a permanent per-post content/4xx rejection and
      // RefreshTokenError is a channel-level auth failure — neither says the
      // provider is down. Counting them would let one revoked token (or a batch
      // of legitimately-bad posts) open the provider×org breaker and fast-fail
      // every other healthy channel of that provider in the org.
      if (
        !(err instanceof BadBodyError) &&
        !(err instanceof RefreshTokenError)
      ) {
        this._socialBreaker.recordFailure(breakerKey);
      }
      throw err;
    }

    // Validate the provider response before any success-side effect. A provider
    // can return HTTP 200 with an error/failed status (Kick/Twitch chat drops);
    // rejecting here keeps a failed publish from emitting streak/start.
    const accepted = this._assertPostResponsesAccepted(
      postNow,
      integration.providerIdentifier
    );

    // KAN-912: the provider has already accepted the post, so nothing here may
    // fail the step — a retry would publish it again. The streak events are
    // best-effort; a failed send must not surface as a publish failure.
    // KAN-2759: start a new tracker on every publish with an event-unique id
    // (the old constant `streak_<org>` id was deduped inside Inngest's 24h
    // window, dropping the second day's event while the first run still
    // reminded/ended the streak). The tracker's org-scoped singleton
    // (mode: 'cancel') supersedes any prior run, so no separate cancel event
    // is needed and event ordering cannot cancel the newly started tracker.
    if (isInngestEnabled()) {
      const streakPostId = newPosts?.[0]?.id ?? posts?.[0]?.id ?? 'unknown';
      const streakEventKey = `${integration.organizationId}_${streakPostId}_${uuidv4()}`;
      try {
        await inngest.send({
          name: 'streak/start',
          data: { organizationId: integration.organizationId },
          id: `streak_${streakEventKey}`,
        });
      } catch (err) {
        this.logger.warn(
          `Post published for org ${integration.organizationId}, but streak/start could not be sent: ${redactError(
            err instanceof Error ? err.message : String(err),
            500
          )}`
        );
      }
    } else {
      this.logger.debug(
        `Inngest disabled; skipping streak/start for org ${integration.organizationId}`
      );
    }

    return accepted;
  }

  async notifyChannelError(
    orgId: string,
    integrationName: string,
    providerIdentifier: string,
    reason: 'refresh' | 'disabled',
    postId?: string
  ) {
    await this._notificationService.notifyChannelError(
      orgId,
      integrationName,
      providerIdentifier,
      reason,
      postId
    );
  }

  async notifyPostPublished(
    orgId: string,
    integrationName: string,
    releaseURL: string,
    postId: string
  ) {
    await this._notificationService.notifyPostPublished(
      orgId,
      integrationName,
      releaseURL,
      postId
    );
  }

  // KAN-948: a stale PUBLISHING row whose outcome is unknown is not a confirmed
  // publish failure, so it gets a neutral review notice and no `post.failed`
  // webhook (which would invite an automated retry that may double-publish).
  async notifyPostPublishOutcomeUnknown(
    orgId: string,
    integrationName: string,
    postId: string,
    errMessage?: string,
    releaseURL?: string
  ) {
    const safeErrMessage = errMessage
      ? redactError(errMessage, 500)
      : errMessage;
    if (releaseURL) {
      await this._notificationService.notifyPostPublishOutcomeUnknown(
        orgId,
        integrationName,
        postId,
        safeErrMessage,
        releaseURL
      );
      return;
    }
    await this._notificationService.notifyPostPublishOutcomeUnknown(
      orgId,
      integrationName,
      postId,
      safeErrMessage
    );
  }

  async notifyPostFailed(
    orgId: string,
    integrationName: string,
    postId: string,
    subStep?: string,
    errMessage?: string
  ) {
    const safeErrMessage = errMessage
      ? redactError(errMessage, 500)
      : errMessage;
    await this._notificationService.notifyPostPublishFailure(
      orgId,
      integrationName,
      postId,
      subStep,
      safeErrMessage
    );

    // Same error-swallowed posture as the other dispatch sites — a webhook
    // failure must not mask the notification above or fail the publish step.
    try {
      await this._webhookService.dispatchEvent(orgId, 'post.failed', {
        postId,
        integrationName,
        ...(subStep ? { subStep } : {}),
        error: safeErrMessage ?? null,
      });
    } catch (err) {
      this.logger.warn(
        `post.failed webhook dispatch failed: ${redactError(
          (err as Error)?.message || String(err),
          500
        )}`
      );
    }
  }

  async notifyFirstCommentUnsupported(
    orgId: string,
    integrationName: string,
    postId: string
  ) {
    await this._notificationService.notifyFirstCommentUnsupported(
      orgId,
      integrationName,
      postId
    );
  }

  async notifyFirstCommentFailed(
    orgId: string,
    integrationName: string,
    postId: string
  ) {
    await this._notificationService.notifyFirstCommentFailed(
      orgId,
      integrationName,
      postId
    );
  }

  async notifyStreakReminder(orgId: string) {
    await this._notificationService.notifyStreakReminder(orgId);
  }

  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  async updatePostSettings(id: string, settings: string, orgId: string) {
    await this._postService.updatePostSettings(id, settings, orgId);
  }

  async savePartialPost(
    id: string,
    releaseId: string,
    releaseURL: string,
    orgId: string
  ) {
    await this._postService.savePartialPost(id, releaseId, releaseURL, orgId);
  }

  async changeState(id: string, state: State, orgId: string, err?: any, body?: any) {
    await this._postService.changeState(id, state, orgId, err, body);
  }

  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  async sendWebhooks(postId: string, orgId: string, integrationId: string) {
    const webhooks = (await this._webhookService.getWebhooks(orgId)).filter(
      (f) => {
        return (
          (f.events.length === 0 || f.events.includes('post.published')) &&
          (f.integrations.length === 0 ||
            f.integrations.some((i) => i.id === integrationId))
        );
      }
    );

    const post = await this._postService.getPostByForWebhookId(postId, orgId);
    const root = Array.isArray(post) ? post[0] : post;
    // Multi-destination posts store a comma-joined releaseURL; keep `url` a
    // usable single URL and expose every permalink in `urls`.
    const releaseUrls = splitReleaseUrls(root?.releaseURL);

    // D4: stable, documented minimal subset — never ship the raw Prisma row.
    const envelope = {
      event: 'post.published',
      timestamp: new Date().toISOString(),
      data: {
        postId: root?.id ?? postId,
        integrationId,
        providerIdentifier: root?.integration?.providerIdentifier ?? null,
        integrationName: root?.integration?.name ?? null,
        content: root?.content ?? null,
        url: releaseUrls[0] ?? null,
        urls: releaseUrls,
        state: root?.state ?? null,
        publishDate: root?.publishDate
          ? new Date(root.publishDate).toISOString()
          : null,
      },
    };
    const body = JSON.stringify(envelope);
    const signature = webhookSignature(body);

    // D4: bounded per-delivery retry (3 attempts, backoff). A flaky receiver is
    // retried without failing the others; final failure is swallowed so a bad
    // webhook never fails the publish. The whole call already runs inside a
    // durable Inngest `step.run('send-webhooks')`.
    await Promise.all(
      webhooks.map(async (webhook) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const res = await safeFetch(webhook.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Postmill-Signature': signature,
              },
              body,
              signal: AbortSignal.timeout(webhookTimeoutMs()),
            });
            if (res.status >= 200 && res.status < 300) {
              return;
            }
          } catch (e) {
            /** retry below **/
          }
          if (attempt < 2) {
            await timer(1000 * (attempt + 1));
          }
        }
      })
    );
  }

  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    await this._integrationService.processInternalPlug(data);
  }

  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    // 2.5: the refresh needs the decrypted refreshToken, slimmed out of step state.
    integration = await this._withDecryptedIntegration(integration);

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(integration);
      return false;
    }
  }

  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    // 2.5: the refresh needs the decrypted refreshToken, slimmed out of step state.
    integration = await this._withDecryptedIntegration(integration);

    const getIntegration = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      integration.organizationId,
      integration.providerVersion
    );

    try {
      const refresh = await this._channelEgressService.run(integration, () =>
        this._refreshIntegrationService.refresh(integration, cause)
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(integration, cause);
      return false;
    }
  }


}
