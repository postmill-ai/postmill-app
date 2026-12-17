import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { CampaignsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.repository';
import { CampaignItemRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.repository';
import { CampaignTagService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.service';
import { CampaignItemResolverRepository } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.resolver';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import { SocialCommentsService } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { ENTITY_ENUM_TO_SLUG } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-entity.types';
import {
  computeGoalProgress,
  resolveCampaignGoalWindow,
  type CampaignGoalAnalytics,
} from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-goal-progress';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { CAMPAIGN_GOAL_METRICS } from '@postmill-ai/nestjs-libraries/dtos/campaigns/campaign-goals.dto';
import { createHash, randomBytes } from 'crypto';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { z } from 'zod';

dayjs.extend(utc);

// A client retrying POST /campaigns/:id/copy after an ambiguous failure repeats
// its X-Idempotency-Key. Keep the accepted value bounded and store only a hash.
const COPY_IDEMPOTENCY_KEY_MAX_LENGTH = 200;

// An unfinished copy claim younger than this belongs to a request that may
// still be running, so a same-key retry gets 409. Once a claim is older than
// this (a crashed process that never ran its cleanup), a retry reclaims it.
export const COPY_CLAIM_STALE_MS = 30 * 60 * 1000;

export const CampaignGoalSchema = z.object({
  metric: z.enum(CAMPAIGN_GOAL_METRICS),
  target: z.number().finite().gte(0),
});

export const CampaignGoalsSchema = z.array(CampaignGoalSchema);

export type CampaignGoal = z.infer<typeof CampaignGoalSchema>;

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    private _campaignsRepository: CampaignsRepository,
    private _campaignItems: CampaignItemRepository,
    private _campaignTagService: CampaignTagService,
    private _campaignItemResolver: CampaignItemResolverRepository,
    private _audit: AuditService,
    private _postsService: PostsService,
    private _usersService: UsersService,
    private _socialCommentsService: SocialCommentsService,
    private _fileService: FileService,
    private _analyticsService: AnalyticsService,
    private _brandsService: BrandsService,
    @Optional()
    private _rolesService?: RolesService,
  ) {}

  // Full file records for a campaign's tagged files (newest-tagged first,
  // orphans/deleted dropped), for the /files-style Files tab. Capped defensively.
  async getCampaignFiles(id: string, organizationId: string) {
    const campaign = await this._campaignsRepository.findById(id, organizationId);
    if (!campaign) throw new NotFoundException('Campaign not found');

    const items = await this._campaignsRepository.getCappedItemsByCampaign(
      id,
      organizationId,
      'FILE',
      500,
    );
    const ids = items.map((i) => i.entityId);
    if (!ids.length) return [];

    const files = await this._fileService.getByIds(organizationId, ids);
    const byId = new Map(files.map((f) => [f.id, f]));
    // Preserve the tagged order (newest first) and drop any deleted rows.
    return ids.map((fid) => byId.get(fid)).filter(Boolean);
  }

  // Internal copy-idempotency bookkeeping must never reach API clients.
  private _publicCampaign<T extends Record<string, any>>(row: T) {
    const {
      copyIdempotencyKey: _copyIdempotencyKey,
      copyCompletedAt: _copyCompletedAt,
      ...campaign
    } = row;
    return campaign as Omit<T, 'copyIdempotencyKey' | 'copyCompletedAt'>;
  }

  private static _copyFingerprint(sourceId: string, idempotencyKey: string) {
    return createHash('sha256')
      .update(`${sourceId}\u0000${idempotencyKey}`)
      .digest('hex');
  }

  private static _copyInProgress() {
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code: 'CAMPAIGN_COPY_IN_PROGRESS',
      message:
        'This campaign copy is still incomplete. Check your campaigns list before copying again.',
    });
  }

  // A completed copy is replayed with the same response shape as the original
  // request. The draft ids and warning counts were persisted in the campaign.copy
  // audit row; reconstruct them so a retry after a lost response still reports
  // partial-copy warnings instead of looking like an unqualified success.
  private async _replayCompletedCopy(
    existing: NonNullable<
      Awaited<ReturnType<CampaignsRepository['findByCopyIdempotencyKey']>>
    >,
    organizationId: string
  ) {
    const logs = await this._audit.findByEntity(
      organizationId,
      'campaign',
      existing.id,
      { limit: 20 }
    );
    const copyLog = (logs as { action?: string; details?: string | null }[]).find(
      (log) => log.action === 'campaign.copy'
    );
    let details: Record<string, unknown> = {};
    if (copyLog?.details) {
      try {
        const parsed = JSON.parse(copyLog.details);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          details = parsed as Record<string, unknown>;
        }
      } catch {
        // Malformed audit details: replay the campaign with zero warnings.
      }
    }
    const count = (value: unknown) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const ids = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === 'string')
        : [];

    return {
      ...this._publicCampaign(existing),
      draftsCopiedWithoutMedia: count(details.draftsCopiedWithoutMedia),
      draftIdsCopiedWithoutMedia: ids(details.draftIdsCopiedWithoutMedia),
      draftsFailedToCopy: count(details.draftsFailedToCopy),
      draftIdsFailedToCopy: ids(details.draftIdsFailedToCopy),
    };
  }

  private static _copyClaimIsStale(
    campaign: { createdAt?: Date | string | null },
    now = Date.now(),
  ) {
    if (!campaign.createdAt) return false;
    const claimedAt = new Date(campaign.createdAt).getTime();
    return Number.isFinite(claimedAt) && now - claimedAt >= COPY_CLAIM_STALE_MS;
  }

  // Resolve an existing same-key copy row: replay a completed copy, reject a
  // live concurrent copy with 409, or release a stale crashed claim so the
  // caller can create a fresh copy.
  private async _resolveExistingCopy(
    organizationId: string,
    fingerprint: string,
    existing: any,
  ): Promise<any | null> {
    if (existing.copyCompletedAt) {
      return this._replayCompletedCopy(existing, organizationId);
    }
    if (!CampaignsService._copyClaimIsStale(existing)) {
      throw CampaignsService._copyInProgress();
    }

    const released = await this._campaignsRepository.releaseIncompleteCopy(
      existing.id,
      organizationId,
      new Date(Date.now() - COPY_CLAIM_STALE_MS),
    );
    if (released) return null;

    // Another request may have completed, reclaimed, or removed the key
    // between our read and the conditional release.
    const current = await this._campaignsRepository.findByCopyIdempotencyKey(
      organizationId,
      fingerprint,
    );
    if (!current) return null;
    if (current.copyCompletedAt) {
      return this._replayCompletedCopy(current, organizationId);
    }
    throw CampaignsService._copyInProgress();
  }

  // Fence in-flight copy writes against stale-claim reclaim: once a retry
  // releases this claim, the original request no longer owns the destination
  // campaign and must abort instead of writing drafts/audit or reporting
  // success. Throws the same 409 code a concurrent copy would return.
  private async _assertCopyClaimActive(
    campaignId: string,
    organizationId: string,
    fingerprint: string,
  ) {
    const claim = await this._campaignsRepository.findActiveCopyClaim(
      campaignId,
      organizationId,
      fingerprint,
    );
    if (!claim) throw CampaignsService._copyInProgress();
  }

  private mapCampaign(row: any) {
    const {
      posts,
      shareToken,
      shareEnabled,
      copyIdempotencyKey: _copyIdempotencyKey,
      copyCompletedAt: _copyCompletedAt,
      ...campaign
    } = row;
    return {
      ...campaign,
      integrationIds: [
        ...new Set(
          (posts as { integrationId: string }[]).map((p) => p.integrationId)
        ),
      ],
    };
  }

  async list(organizationId: string) {
    const rows = await this._campaignsRepository.findByOrg(organizationId);
    // Expose each campaign's distinct channel ids (from its posts) as
    // `integrationIds`; strip the raw posts join and sharing fields from the
    // response.
    return rows.map((row) => this.mapCampaign(row));
  }

  async listPaged(organizationId: string, take: number, skip: number) {
    const rows = await this._campaignsRepository.findByOrg(
      organizationId,
      take,
      skip
    );
    return rows.map((row) => this.mapCampaign(row));
  }

  async get(id: string, organizationId: string) {
    const campaign = await this._campaignsRepository.findById(id, organizationId);
    if (!campaign) return null;
    const {
      shareToken,
      shareEnabled,
      copyIdempotencyKey: _copyIdempotencyKey,
      copyCompletedAt: _copyCompletedAt,
      ...safeCampaign
    } = campaign;
    return safeCampaign;
  }

  private _validateGoals(goals: unknown): CampaignGoal[] | null | undefined {
    if (goals === undefined) return undefined;
    if (goals === null) return null;
    const parsed = CampaignGoalsSchema.safeParse(goals);
    if (!parsed.success) {
      throw new BadRequestException(
        `Invalid campaign goals: ${parsed.error.issues.map((e) => e.message).join(', ')}`
      );
    }
    return parsed.data;
  }

  private _validateDateOrder(startDate?: Date | null, endDate?: Date | null) {
    if (!startDate || !endDate) return;

    const startDay = Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      startDate.getUTCDate(),
    );
    const endDay = Date.UTC(
      endDate.getUTCFullYear(),
      endDate.getUTCMonth(),
      endDate.getUTCDate(),
    );
    if (endDay < startDay) {
      throw new BadRequestException('endDate must be after startDate');
    }
  }

  async create(params: {
    organizationId: string;
    name: string;
    color?: string;
    description?: string;
    startDate?: Date;
    endDate?: Date;
    utmEnabled?: boolean;
    client?: string;
    project?: string;
    tags?: string[];
    goals?: CampaignGoal[] | unknown;
    createdById?: string;
    brandId?: string;
  }) {
    const goals = this._validateGoals(params.goals);
    if (params.brandId) {
      await this._brandsService.getBrandOwnedStrict(
        params.organizationId,
        params.brandId,
      );
    }
    this._validateDateOrder(params.startDate, params.endDate);
    return this._publicCampaign(
      await this._campaignsRepository.create({ ...params, goals })
    );
  }

  async update(id: string, organizationId: string, data: {
    name?: string;
    color?: string | null;
    description?: string | null;
    startDate?: Date | null;
    endDate?: Date | null;
    archived?: boolean;
    brandId?: string | null;
    utmEnabled?: boolean;
    client?: string;
    project?: string;
    tags?: string[];
    goals?: CampaignGoal[] | unknown;
  }) {
    const goals = this._validateGoals(data.goals);
    if (data.brandId) {
      await this._brandsService.getBrandOwnedStrict(
        organizationId,
        data.brandId,
      );
    }
    const changesDates = data.startDate !== undefined || data.endDate !== undefined;
    const campaign = changesDates
      ? await this._campaignsRepository.findById(id, organizationId)
      : null;
    if (changesDates && !campaign) {
      throw new NotFoundException('Campaign not found');
    }
    this._validateDateOrder(
      data.startDate === undefined ? campaign?.startDate : data.startDate,
      data.endDate === undefined ? campaign?.endDate : data.endDate,
    );
    const updated = await this._campaignsRepository.update(id, organizationId, {
      ...data,
      goals,
    });
    if (!updated) throw new NotFoundException('Campaign not found');
    return this._publicCampaign(updated);
  }

  async remove(id: string, organizationId: string) {
    return this._publicCampaign(
      await this._campaignsRepository.softDelete(id, organizationId)
    );
  }

  countCreatedBy(organizationId: string, userId: string) {
    return this._campaignsRepository.countCreatedBy(organizationId, userId);
  }

  getEngagement(id: string, organizationId: string) {
    return this._campaignsRepository.getEngagement(id, organizationId);
  }

  private _hasGoal(campaign: { goals?: any }, metric: string): boolean {
    return Array.isArray(campaign.goals) &&
      campaign.goals.some((goal: any) => goal?.metric === metric);
  }

  private async _getGoalAnalytics(
    campaign: { id: string; startDate?: Date | null; endDate?: Date | null; goals?: any },
    organizationId: string,
  ): Promise<CampaignGoalAnalytics | undefined> {
    const metrics = new Set([
      'impressions', 'reach', 'likes', 'comments', 'shares', 'saves',
      'engagement_rate', 'video_views',
    ]);
    const goals = Array.isArray(campaign.goals) ? campaign.goals : [];
    if (!goals.some((goal: any) => metrics.has(goal?.metric))) return undefined;
    const window = resolveCampaignGoalWindow(
      campaign.startDate,
      campaign.endDate,
    );
    if (!window) return undefined;
    try {
      return await this._analyticsService.getOverview(
        { id: organizationId } as any,
        dayjs.utc(window.from).format('YYYY-MM-DD'),
        dayjs.utc(window.to).format('YYYY-MM-DD'),
        [],
        false,
        { campaignIds: [campaign.id] },
      );
    } catch {
      return undefined;
    }
  }

  private async _getDatedGoalCounts(
    campaign: { id: string; startDate?: Date | null; endDate?: Date | null; goals?: any },
    organizationId: string,
    fallbackClickTotal: number,
  ): Promise<{ clickTotal: number; publishedPostCount?: number }> {
    const window = resolveCampaignGoalWindow(
      campaign.startDate,
      campaign.endDate,
    );
    if (!window) return { clickTotal: 0, publishedPostCount: 0 };
    const { from, to } = window;
    const [clickTotal, publishedPostCount] = await Promise.all([
      this._hasGoal(campaign, 'clicks')
        ? this._campaignsRepository.getCampaignClickTotal(
            campaign.id,
            organizationId,
            from,
            to,
          )
        : fallbackClickTotal,
      this._hasGoal(campaign, 'posts')
        ? this._campaignsRepository.getPublishedPostCount(
            campaign.id,
            organizationId,
            from,
            to,
          )
        : undefined,
    ]);
    return { clickTotal, publishedPostCount };
  }

  private async _getFollowerGrowth(
    campaign: { startDate?: Date | null; endDate?: Date | null; goals?: any },
    organizationId: string,
    integrationIds: string[],
  ): Promise<number> {
    const goals = Array.isArray(campaign.goals) ? campaign.goals : [];
    if (
      integrationIds.length === 0 ||
      !goals.some((goal) => goal?.metric === 'followers')
    ) {
      return 0;
    }
    const window = resolveCampaignGoalWindow(
      campaign.startDate,
      campaign.endDate,
    );
    if (!window) return 0;
    return this._analyticsService.getFollowerGrowth(
      organizationId,
      integrationIds,
      window.from,
      window.to,
    );
  }

  async getSummaries(organizationId: string, limit = 6) {
    const campaigns = await this._campaignsRepository.findActiveCampaigns(
      organizationId,
      limit
    );
    if (campaigns.length === 0) return [];

    const campaignIds = campaigns.map((c) => c.id);
    const [posts] = await Promise.all([
      this._campaignsRepository.getSummaryPosts(organizationId, campaignIds),
    ]);

    const postIds = posts.map((p) => p.id);
    const clickTotals = await this._campaignsRepository.getClickTotalsForPosts(
      organizationId,
      postIds
    );

    const postsByCampaign = new Map<string, typeof posts>();
    for (const p of posts) {
      const list = postsByCampaign.get(p.campaignId!) || [];
      list.push(p);
      postsByCampaign.set(p.campaignId!, list);
    }

    return Promise.all(campaigns.map(async (campaign) => {
      const campaignPosts = postsByCampaign.get(campaign.id) || [];
      const stateCounts: Record<string, number> = {};
      const engagement = { totalViews: 0, totalLikes: 0, totalComments: 0 };
      let clickTotal = 0;

      for (const p of campaignPosts) {
        stateCounts[p.state] = (stateCounts[p.state] || 0) + 1;
        engagement.totalViews += p.lastViews || 0;
        engagement.totalLikes += p.lastLikes || 0;
        engagement.totalComments += p.lastComments || 0;
        clickTotal += clickTotals.get(p.id) || 0;
      }

      const hasFollowerGoal = Array.isArray(campaign.goals) &&
        campaign.goals.some((goal: any) => goal?.metric === 'followers');
      const taggedItems = hasFollowerGoal
        ? await this._campaignItems.listByCampaign(campaign.id, organizationId)
        : [];
      const taggedIntegrationIds = taggedItems
        .filter((item) => item.entityType === 'INTEGRATION')
        .map((item) => item.entityId);
      // Resolve tagged channels through the shared resolver so a soft-deleted
      // channel drops out here exactly as it does on the dashboard and report.
      const resolvedTaggedIntegrationIds = taggedIntegrationIds.length
        ? await this._campaignItemResolver.resolveBatch(
            organizationId,
            'INTEGRATION',
            taggedIntegrationIds,
          )
        : new Map<string, unknown>();
      // A disconnected channel keeps its historical posts and analytics
      // snapshots. The summary goal must only follow channels that are still
      // connected, matching the dashboard/report channel set.
      const livePostChannelIds = campaignPosts
        .filter((post) => post.integration?.deletedAt == null)
        .map((post) => post.integrationId)
        .filter((id): id is string => typeof id === 'string');
      const integrationIds = [
        ...new Set([
          ...livePostChannelIds,
          ...resolvedTaggedIntegrationIds.keys(),
        ]),
      ];
      const goalWindow = resolveCampaignGoalWindow(
        campaign.startDate,
        campaign.endDate,
      );
      const [followerGrowth, goalAnalytics, datedCounts] = await Promise.all([
        this._getFollowerGrowth(campaign, organizationId, integrationIds),
        this._getGoalAnalytics(campaign, organizationId),
        this._getDatedGoalCounts(campaign, organizationId, clickTotal),
      ]);

      return {
        id: campaign.id,
        name: campaign.name,
        endDate: campaign.endDate,
        postCounts: {
          queue: stateCounts['QUEUE'] || 0,
          published: stateCounts['PUBLISHED'] || 0,
          draft: stateCounts['DRAFT'] || 0,
          error: stateCounts['ERROR'] || 0,
        },
        goals: computeGoalProgress(
          campaign.goals,
          engagement,
          stateCounts,
          datedCounts.clickTotal,
          followerGrowth,
          goalAnalytics,
          datedCounts.publishedPostCount,
          goalWindow !== null,
        ),
      };
    }));
  }

  async getDashboard(
    id: string,
    organizationId: string,
    user?: { id: string; isSuperAdmin?: boolean }
  ) {
    const campaign = await this._campaignsRepository.findById(id, organizationId);
    if (!campaign) throw new NotFoundException('Campaign not found');
    const canReadTeam = user
      ? (await this._rolesService?.canReadTeam(organizationId, user.id, user.isSuperAdmin)) ?? false
      : false;

    const [
      engagement,
      stateCounts,
      upcoming,
      posts,
      itemCounts,
      recentChangelog,
      clickTotal,
      syncedCommentCount,
    ] = await Promise.all([
      this._campaignsRepository.getEngagement(id, organizationId),
      this._campaignsRepository.getPostStateCounts(id, organizationId),
      this._campaignsRepository.getUpcomingQueuePosts(id, organizationId),
      this._postsService.getCampaignPosts(organizationId, id),
      this._campaignItems.countByCampaignGroupedByType(id, organizationId),
      this._audit.findByEntity(organizationId, 'campaign', id, { limit: 20 }),
      this._campaignsRepository.getCampaignClickTotal(id, organizationId),
      this._socialCommentsService.countCampaignComments(organizationId, id),
    ]);

    // The "Comments" KPI/goal reflects synced, replyable SocialComment rows — not the
    // platform-reported lastComments sum — so it agrees with the dashboard's comments section.
    engagement.totalComments = syncedCommentCount;

    const itemPanels: Record<string, any[]> = {};
    await Promise.all(
      itemCounts.map(async (row) => {
        const slug = ENTITY_ENUM_TO_SLUG[row.entityType];
        const capped = await this._campaignsRepository.getCappedItemsByCampaign(
          id,
          organizationId,
          row.entityType,
          10
        );
        const resolved = await this._campaignItemResolver.resolveBatch(
          organizationId,
          row.entityType,
          capped.map((c) => c.entityId)
        );
        itemPanels[slug] = capped
          .map((c) => {
            const r = resolved.get(c.entityId);
            if (!r) return null;
            return { ...r, entityType: slug, taggedAt: c.createdAt };
          })
          .filter(Boolean) as any[];
      })
    );

    // Resolve changelog user names in one batch.
    const userIds = [...new Set(recentChangelog.map((l: any) => l.userId).filter(Boolean))];
    const names = userIds.length ? await this._usersService.getNamesByIds(userIds as string[]) : new Map<string, string>();
    const changelog = recentChangelog.map((l: any) => ({
      ...l,
      user: l.userId ? { name: names.get(l.userId) ?? null } : null,
    }));

    // Channels the campaign actually uses = union of (a) channels its posts publish
    // to and (b) explicitly-tagged INTEGRATION items. Deduped by integration id; the
    // dedicated Channels section renders this (the tagged-items panel no longer shows
    // channels). postCount comes from the already-loaded posts (no extra query).
    //
    // Resolve the full tagged set rather than the 10-item itemPanels slice: the
    // Channels panel caps its own display, but the follower goal must see every
    // tagged channel so it agrees with the summary widget and report.
    const allTaggedItems = await this._campaignItems.listByCampaign(id, organizationId);
    const taggedChannelIds = allTaggedItems
      .filter((item) => item.entityType === 'INTEGRATION')
      .map((item) => item.entityId);
    const resolvedTaggedChannels = taggedChannelIds.length
      ? await this._campaignItemResolver.resolveBatch(
          organizationId,
          'INTEGRATION',
          taggedChannelIds
        )
      : new Map<string, { id: string; name: string; icon?: string; subtitle?: string }>();
    const channelMap = new Map<
      string,
      { id: string; name: string; picture: string | null; providerIdentifier: string; postCount: number }
    >();
    for (const p of posts as any[]) {
      const integ = p.integration;
      if (!integ?.id) continue;
      const existing = channelMap.get(integ.id);
      if (existing) {
        existing.postCount += 1;
      } else {
        channelMap.set(integ.id, {
          id: integ.id,
          name: integ.name,
          picture: integ.picture || null,
          providerIdentifier: integ.providerIdentifier,
          postCount: 1,
        });
      }
    }
    for (const tagged of resolvedTaggedChannels.values()) {
      if (!channelMap.has(tagged.id)) {
        channelMap.set(tagged.id, {
          id: tagged.id,
          name: tagged.name,
          picture: null,
          providerIdentifier: tagged.icon || tagged.subtitle || '',
          postCount: 0,
        });
      }
    }
    const channels = [...channelMap.values()].sort((a, b) => b.postCount - a.postCount);
    const goalWindow = resolveCampaignGoalWindow(
      campaign.startDate,
      campaign.endDate,
    );
    const [followerGrowth, goalAnalytics, datedCounts] = await Promise.all([
      this._getFollowerGrowth(
        campaign,
        organizationId,
        channels.map((channel) => channel.id),
      ),
      this._getGoalAnalytics(campaign, organizationId),
      this._getDatedGoalCounts(campaign, organizationId, clickTotal),
    ]);
    const goals = computeGoalProgress(
      campaign.goals,
      engagement,
      stateCounts,
      datedCounts.clickTotal,
      followerGrowth,
      goalAnalytics,
      datedCounts.publishedPostCount,
      goalWindow !== null,
    );

    // Resolve the creator into a display object the header can link to.
    let createdBy:
      | { id: string; name: string | null; email?: string; avatarUrl: string | null }
      | null = null;
    if (campaign.createdById) {
      const profiles = await this._usersService.getPublicProfilesByIds(
        [campaign.createdById],
        canReadTeam
      );
      const profile = profiles.get(campaign.createdById);
      createdBy = profile
        ? canReadTeam
          ? profile
          : { id: profile.id, name: profile.name, avatarUrl: profile.avatarUrl }
        : null;
    }

    // NOTE: shareToken/shareEnabled are intentionally KEPT here — this is the authenticated,
    // org-scoped dashboard (the owner needs the token to display/copy the public link and to
    // know sharing is on across reloads). The PUBLIC report strips internals separately via
    // CampaignReportService.toPublicJson. Stripping them here broke share-state rehydration.
    return {
      campaign: { ...this._publicCampaign(campaign), createdBy },
      engagement,
      stateCounts,
      upcoming,
      posts,
      itemPanels,
      channels,
      recentChangelog: changelog,
      clickTotal,
      goals,
    };
  }

  async copy(
    id: string,
    organizationId: string,
    userId: string | undefined,
    options: { name?: string; shiftDates?: boolean; resetSchedule?: boolean },
    idempotencyKey?: string
  ) {
    const source = await this._campaignsRepository.findById(id, organizationId);
    if (!source) throw new NotFoundException('Campaign not found');

    // KAN-2004: a copy commits before its response is delivered. If the response
    // is lost the client retries and would otherwise create a second campaign.
    // The caller sends a stable X-Idempotency-Key; scope it to the source
    // campaign so the same key against a different source never replays the
    // wrong campaign, and store only a hash.
    const trimmedKey = idempotencyKey?.trim();
    if (trimmedKey && trimmedKey.length > COPY_IDEMPOTENCY_KEY_MAX_LENGTH) {
      throw new BadRequestException(
        `Idempotency key must be at most ${COPY_IDEMPOTENCY_KEY_MAX_LENGTH} characters`
      );
    }
    const fingerprint = trimmedKey
      ? CampaignsService._copyFingerprint(id, trimmedKey)
      : undefined;

    if (fingerprint) {
      const existing = await this._campaignsRepository.findByCopyIdempotencyKey(
        organizationId,
        fingerprint
      );
      if (existing) {
        // A claim exists from the insert onward; only a fully copied campaign
        // may be replayed as success. A live concurrent attempt gets 409, while
        // a stale claim left by a crashed process is reclaimed below.
        const resolved = await this._resolveExistingCopy(
          organizationId,
          fingerprint,
          existing,
        );
        if (resolved) return resolved;
      }
    }

    const name = options.name || `${source.name} (Copy)`;
    const shiftMonths = options.shiftDates ? 1 : 0;
    const shiftDate = (d?: Date | null) =>
      d ? new Date(d.getFullYear(), d.getMonth() + shiftMonths, d.getDate()) : d;

    let copy: Awaited<ReturnType<CampaignsRepository['create']>> | undefined;
    let lastCreateError: unknown;
    for (let attempt = 0; attempt < 2 && !copy; attempt++) {
      try {
        copy = await this._campaignsRepository.create({
          organizationId,
          name,
          color: source.color,
          description: source.description,
          startDate: shiftDate(source.startDate),
          endDate: shiftDate(source.endDate),
          goals: source.goals,
          createdById: userId,
          brandId: source.brandId,
          utmEnabled: source.utmEnabled,
          client: source.client,
          project: source.project,
          tags: source.tags,
          copyIdempotencyKey: fingerprint,
        });
      } catch (err) {
        lastCreateError = err;
        // Two concurrent retries with the same key: the loser of the
        // unique-index race replays the winner or rejects an active attempt.
        if (fingerprint && (err as { code?: string })?.code === 'P2002') {
          const existing = await this._campaignsRepository.findByCopyIdempotencyKey(
            organizationId,
            fingerprint
          );
          if (!existing) continue;
          const resolved = await this._resolveExistingCopy(
            organizationId,
            fingerprint,
            existing,
          );
          if (resolved) return resolved;
          // A stale incomplete winner was released; retry the insert once.
          continue;
        }
        throw err;
      }
    }
    if (!copy) throw lastCreateError;
    const claimedCopy = copy;

    try {
      await this._campaignTagService.copyTags(organizationId, id, claimedCopy.id, userId);
      if (fingerprint) {
        await this._assertCopyClaimActive(
          claimedCopy.id,
          organizationId,
          fingerprint,
        );
      }

      const sourceDrafts = await this._postsService.getCampaignDrafts(organizationId, id);
      const draftIdsCopiedWithoutMedia = new Set<string>();
      const draftIdsFailedToCopy = new Set<string>();
      for (const group of Object.values(sourceDrafts)) {
        for (const draft of group) {
          // Re-check before every draft insert: a stale reclaim can happen
          // while a large copy is still working through its drafts.
          if (fingerprint) {
            await this._assertCopyClaimActive(
              claimedCopy.id,
              organizationId,
              fingerprint,
            );
          }
          const dto = this._postsService.buildCreateDtoFromPost(draft);
          dto.campaignId = claimedCopy.id;
          dto.date =
            options.resetSchedule || !draft.publishDate
              ? new Date().toISOString()
              : new Date(
                  new Date(draft.publishDate).getFullYear(),
                  new Date(draft.publishDate).getMonth() +
                    (options.shiftDates ? 1 : 0),
                  new Date(draft.publishDate).getDate()
                ).toISOString();
          let draftHadUnresolvedMedia = false;
          try {
            const created = await this._postsService.createPost(
              organizationId,
              dto,
              'WEB',
              undefined,
              {
                onUnresolvedMedia: () => {
                  draftHadUnresolvedMedia = true;
                },
              }
            );
            if (draftHadUnresolvedMedia && created.length) {
              draftIdsCopiedWithoutMedia.add(draft.id);
            }
            for (const c of created) {
              await this._postsService.setDraftPending(organizationId, c.postId);
            }
          } catch (err) {
            draftIdsFailedToCopy.add(draft.id);
            this.logger.warn(
              `Failed to copy draft ${draft.id} (${draft.title || 'untitled'}) from campaign ${id}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }
      }

      const copiedWithoutMediaIds = [...draftIdsCopiedWithoutMedia];
      const failedIds = [...draftIdsFailedToCopy];
      const draftsCopiedWithoutMedia = copiedWithoutMediaIds.length;
      const draftsFailedToCopy = failedIds.length;
      if (fingerprint) {
        // Do not leave an audit row for a campaign another retry reclaimed.
        await this._assertCopyClaimActive(
          claimedCopy.id,
          organizationId,
          fingerprint,
        );
      }
      await this._audit.create({
        organizationId,
        userId,
        action: 'campaign.copy',
        entity: 'campaign',
        entityId: claimedCopy.id,
        entityName: claimedCopy.name,
        details: JSON.stringify({
          sourceId: id,
          sourceName: source.name,
          draftsCopiedWithoutMedia,
          draftsFailedToCopy,
          draftIdsCopiedWithoutMedia: copiedWithoutMediaIds,
          draftIdsFailedToCopy: failedIds,
        }),
      });

      // The copy is only replayable once every step has committed. If this
      // update is lost the retry reports in-progress rather than a partial
      // success. Only idempotent copies carry a claim, so only they need a
      // completion marker.
      if (fingerprint) {
        const completed = await this._campaignsRepository.markCopyCompleted(
          claimedCopy.id,
          organizationId,
          fingerprint,
        );
        if (!completed) {
          // Ownership was lost between the pre-audit check and this
          // conditional write. Never report the released row as success.
          throw CampaignsService._copyInProgress();
        }
      }

      // The initial response must use the same public campaign projection as the
      // idempotent replay paths; never expose internal copy bookkeeping fields.
      return {
        ...this._publicCampaign(claimedCopy),
        draftsCopiedWithoutMedia,
        draftIdsCopiedWithoutMedia: copiedWithoutMediaIds,
        draftsFailedToCopy,
        draftIdsFailedToCopy: failedIds,
      };
    } catch (err) {
      // KAN-2368: a failed idempotent copy must not strand its claim. Release
      // the partial campaign and its drafts/tags so the same-key retry can run
      // a clean copy instead of receiving 409 forever. If this cleanup itself
      // fails, the stale-claim recovery path on a later retry releases it.
      if (fingerprint) {
        try {
          const released = await this._campaignsRepository.releaseIncompleteCopy(
            claimedCopy.id,
            organizationId,
          );
          if (!released) {
            // The claim was already released/reclaimed by another attempt:
            // sweep any draft/tag rows this request wrote into the released
            // campaign after that release.
            await this._campaignsRepository.discardAbandonedCopyArtifacts(
              claimedCopy.id,
              organizationId,
            );
          }
        } catch (cleanupErr) {
          this.logger.error(
            `Failed to release incomplete campaign copy ${claimedCopy.id}: ${
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            }`
          );
        }
      }
      throw err;
    }
  }

  async mintShareToken(id: string, organizationId: string) {
    const campaign = await this._campaignsRepository.findById(id, organizationId);
    if (!campaign) throw new NotFoundException('Campaign not found');

    // Enabling is idempotent: only mint when the campaign has no live link.
    // The conditional write lets concurrent requests converge on one token, so
    // every successful response carries the token that is actually persisted.
    await this._campaignsRepository.enableShare(
      id,
      organizationId,
      randomBytes(32).toString('hex'),
    );
    const shared = await this._campaignsRepository.findById(id, organizationId);
    if (!shared) throw new NotFoundException('Campaign not found');
    return this._publicCampaign(shared);
  }

  async disableShare(id: string, organizationId: string) {
    const updated = await this._campaignsRepository.update(id, organizationId, {
      shareEnabled: false,
    });
    if (!updated) throw new NotFoundException('Campaign not found');
    return this._publicCampaign(updated);
  }

  async findByShareToken(token: string) {
    return this._campaignsRepository.findByShareToken(token);
  }
}
