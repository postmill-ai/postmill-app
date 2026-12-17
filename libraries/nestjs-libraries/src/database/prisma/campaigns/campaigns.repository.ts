import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { CampaignEntityType, Prisma, State } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

@Injectable()
export class CampaignsRepository {
  constructor(
    private _prisma: PrismaService,
  ) {}

  findByOrg(organizationId: string, take?: number, skip?: number) {
    return this._prisma.campaign.findMany({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take,
      skip,
      include: {
        brand: { select: { id: true, name: true } },
        _count: { select: { posts: true } },
        // Distinct channels the campaign publishes to — lets the analytics
        // campaign filter scope by channel without an extra request per campaign.
        posts: { select: { integrationId: true }, distinct: ['integrationId'] },
      },
    });
  }

  findById(id: string, organizationId: string) {
    return this._prisma.campaign.findFirst({
      where: { id, organizationId, deletedAt: null },
      include: {
        brand: { select: { id: true, name: true } },
        _count: { select: { posts: true } },
      },
    });
  }

  findByShareToken(token: string) {
    return this._prisma.campaign.findFirst({
      where: { shareToken: token, shareEnabled: true, deletedAt: null },
    });
  }

  // Idempotent copy replay: the stored key is a hash of the source campaign id
  // and the client's X-Idempotency-Key, scoped to the organization by the
  // @@unique([organizationId, copyIdempotencyKey]) index.
  findByCopyIdempotencyKey(organizationId: string, copyIdempotencyKey: string) {
    return this._prisma.campaign.findFirst({
      where: { organizationId, copyIdempotencyKey, deletedAt: null },
    });
  }

  // A copy is replayed only once every step has committed; the claim row exists
  // from the create onward, so completion is recorded separately. Fence the
  // completion to the still-live claim row carrying this request's idempotency
  // key: if a stale-claim reclaimer soft-deleted the row or released the key,
  // the original in-flight request must not mark it complete. Returns whether
  // this caller completed the claim.
  async markCopyCompleted(
    id: string,
    organizationId: string,
    copyIdempotencyKey: string,
  ) {
    const { count } = await this._prisma.campaign.updateMany({
      where: {
        id,
        organizationId,
        deletedAt: null,
        copyIdempotencyKey,
        copyCompletedAt: null,
      },
      data: { copyCompletedAt: new Date() },
    });
    return count > 0;
  }

  // Fence for in-flight copy writes: the claimed destination campaign must
  // still exist, be incomplete, and carry this request's idempotency key.
  findActiveCopyClaim(
    id: string,
    organizationId: string,
    copyIdempotencyKey: string,
  ) {
    return this._prisma.campaign.findFirst({
      where: {
        id,
        organizationId,
        deletedAt: null,
        copyIdempotencyKey,
        copyCompletedAt: null,
      },
      select: { id: true },
    });
  }

  // KAN-2368: abandon an unfinished idempotent copy and release its claim so a
  // same-key retry starts cleanly instead of hitting 409 forever. The partial
  // campaign is soft-deleted along with any drafts it already cloned; copied
  // CampaignItem tags are removed. `staleBefore` guards recovery of a claim
  // left behind by a crashed process: the conditional update only releases the
  // row when it is still incomplete and older than the cutoff, so concurrent
  // recovery attempts cannot both win. Returns whether this caller released it.
  releaseIncompleteCopy(
    id: string,
    organizationId: string,
    staleBefore?: Date,
  ) {
    return this._prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.campaign.updateMany({
        where: {
          id,
          organizationId,
          deletedAt: null,
          copyCompletedAt: null,
          ...(staleBefore ? { createdAt: { lt: staleBefore } } : {}),
        },
        data: { deletedAt: now, copyIdempotencyKey: null },
      });
      if (count === 0) return false;

      await tx.post.updateMany({
        where: { campaignId: id, organizationId, deletedAt: null },
        data: { deletedAt: now },
      });
      await tx.campaignItem.deleteMany({
        where: { campaignId: id, organizationId },
      });
      return true;
    });
  }

  // KAN-2368 follow-up: if the original in-flight copy loses its claim to a
  // stale-claim reclaimer, `releaseIncompleteCopy` already soft-deleted the old
  // campaign, so its conditional update matches zero rows. Any drafts/tags the
  // original wrote in the race after the release still belong to that released
  // campaign and must not stay live. Only touches rows whose campaign is
  // already soft-deleted, so a completed campaign is never affected.
  discardAbandonedCopyArtifacts(id: string, organizationId: string) {
    return this._prisma.$transaction(async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id, organizationId, deletedAt: { not: null } },
        select: { id: true },
      });
      if (!campaign) return false;

      const now = new Date();
      await tx.post.updateMany({
        where: { campaignId: id, organizationId, deletedAt: null },
        data: { deletedAt: now },
      });
      await tx.campaignItem.deleteMany({
        where: { campaignId: id, organizationId },
      });
      return true;
    });
  }

  /**
   * Enable sharing only while the campaign has no usable link. The conditional
   * write makes concurrent enable requests converge on the first persisted
   * token instead of each rotating and invalidating the other's response.
   */
  enableShare(id: string, organizationId: string, token: string) {
    return this._prisma.campaign.updateMany({
      where: {
        id,
        organizationId,
        deletedAt: null,
        OR: [{ shareEnabled: false }, { shareToken: null }],
      },
      data: { shareToken: token, shareEnabled: true },
    });
  }

  // Lightweight fetch for the per-entity campaign selector (id/name/color/dates).
  findByIds(organizationId: string, ids: string[]) {
    return this._prisma.campaign.findMany({
      where: { id: { in: ids }, organizationId, deletedAt: null },
      select: {
        id: true,
        name: true,
        color: true,
        startDate: true,
        endDate: true,
        archived: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  create(data: {
    organizationId: string;
    name: string;
    color?: string;
    description?: string;
    startDate?: Date;
    endDate?: Date;
    createdById?: string;
    brandId?: string;
    goals?: any;
    utmEnabled?: boolean;
    client?: string;
    project?: string;
    tags?: any;
    copyIdempotencyKey?: string;
  }) {
    return this._prisma.campaign.create({
      data: {
        ...data,
        ...(data.goals === null ? { goals: Prisma.DbNull } : {}),
        ...(data.tags === null ? { tags: Prisma.DbNull } : {}),
      },
    });
  }

  async update(
    id: string,
    organizationId: string,
    data: {
      name?: string;
      color?: string | null;
      description?: string | null;
      startDate?: Date | null;
      endDate?: Date | null;
      archived?: boolean;
      brandId?: string | null;
      goals?: any;
      shareToken?: string;
      shareEnabled?: boolean;
      utmEnabled?: boolean;
      client?: string;
      project?: string;
      tags?: any;
    },
  ) {
    try {
      // Soft-deleted campaigns must reject every update, not just date changes.
      return await this._prisma.campaign.update({
        where: { id, organizationId, deletedAt: null },
        data: {
          ...data,
          ...(data.goals === null ? { goals: Prisma.DbNull } : {}),
          ...(data.tags === null ? { tags: Prisma.DbNull } : {}),
        },
      });
    } catch (error) {
      // A soft-deleted or foreign id matches no row: Prisma raises P2025.
      // Surface it as null so the service can answer a clean 404 instead of
      // letting the generic P2025 handler mask it as a different resource.
      if ((error as { code?: string })?.code === 'P2025') return null;
      throw error;
    }
  }

  countCreatedBy(organizationId: string, userId: string) {
    return this._prisma.campaign.count({
      where: { organizationId, createdById: userId, deletedAt: null },
    });
  }

  softDelete(id: string, organizationId: string) {
    return this._prisma.campaign.update({
      where: { id, organizationId },
      // Releasing the copy key lets a user copy the source again after deleting
      // the previous copy — the uniqueness constraint covers soft-deleted rows.
      data: { deletedAt: new Date(), copyIdempotencyKey: null },
    });
  }

  async getEngagement(id: string, organizationId: string) {
    const result = await this._prisma.post.aggregate({
      where: { campaignId: id, organizationId, deletedAt: null },
      _sum: { lastViews: true, lastLikes: true, lastComments: true },
      _avg: { lastViews: true, lastLikes: true, lastComments: true },
    });

    const topPost = await this._prisma.post.findFirst({
      where: { campaignId: id, organizationId, deletedAt: null },
      orderBy: [
        { lastLikes: { sort: 'desc', nulls: 'last' } },
        { lastComments: { sort: 'desc', nulls: 'last' } },
      ],
      select: {
        id: true,
        content: true,
        title: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
        integration: { select: { name: true } },
      },
    });

    return {
      totalViews: result._sum.lastViews || 0,
      totalLikes: result._sum.lastLikes || 0,
      totalComments: result._sum.lastComments || 0,
      avgViews: result._avg.lastViews || 0,
      avgLikes: result._avg.lastLikes || 0,
      avgComments: result._avg.lastComments || 0,
      topPost: topPost
        ? {
            id: topPost.id,
            title: topPost.title || topPost.content?.slice(0, 100) || '',
            lastViews: topPost.lastViews,
            lastLikes: topPost.lastLikes,
            lastComments: topPost.lastComments,
            integration: topPost.integration?.name || '',
          }
        : null,
    };
  }

  async getPostStateCounts(id: string, organizationId: string) {
    const rows = await this._prisma.post.groupBy({
      by: ['state'],
      where: { campaignId: id, organizationId, deletedAt: null, parentPostId: null },
      _count: { _all: true },
    });
    return rows.reduce((acc, r) => {
      acc[r.state] = r._count._all;
      return acc;
    }, {} as Record<string, number>);
  }

  getPublishedPostCount(
    id: string,
    organizationId: string,
    from: Date,
    to: Date,
  ) {
    return this._prisma.post.count({
      where: {
        campaignId: id,
        organizationId,
        state: State.PUBLISHED,
        publishDate: { gte: from, lte: to },
        deletedAt: null,
        parentPostId: null,
      },
    });
  }

  async getUpcomingQueuePosts(id: string, organizationId: string, limit = 5) {
    return this._prisma.post.findMany({
      where: {
        campaignId: id,
        organizationId,
        state: State.QUEUE,
        publishDate: { gte: dayjs.utc().toDate() },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: { publishDate: 'asc' },
      take: limit,
      select: {
        id: true,
        title: true,
        content: true,
        publishDate: true,
        integration: { select: { id: true, name: true, providerIdentifier: true, picture: true } },
      },
    });
  }

  async getCappedItemsByCampaign(
    id: string,
    organizationId: string,
    entityType: CampaignEntityType,
    limit = 10
  ) {
    return this._prisma.campaignItem.findMany({
      where: { campaignId: id, organizationId, entityType },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { entityId: true, createdAt: true },
    });
  }

  async getCampaignClickTotal(
    id: string,
    organizationId: string,
    from?: Date,
    to?: Date,
  ): Promise<number> {
    // ShortLink stores postId without a Prisma relation, so resolve ids in two
    // indexed steps rather than loading all org short links into memory.
    const campaignPosts = await this._prisma.post.findMany({
      where: {
        campaignId: id,
        organizationId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (campaignPosts.length === 0) return 0;

    const campaignPostIds = campaignPosts.map((p) => p.id);
    const links = await this._prisma.shortLink.findMany({
      where: {
        organizationId,
        postId: { in: campaignPostIds },
      },
      select: { id: true, createdAt: true },
    });
    if (links.length === 0) return 0;

    const linkIds = links.map((l) => l.id);
    if (!from || !to) {
      // Lifetime view: each snapshot stores the link's lifetime click total, so
      // take the latest row per link instead of summing every daily snapshot.
      const latest = await this.getLatestLinkClicks(organizationId, linkIds);
      return latest.reduce((total, row) => total + (row.clicks || 0), 0);
    }

    // Windowed goal: use the gain across the window — the latest in-window
    // level minus the last level before the window. A link created inside the
    // window starts at zero. When a link predates the window but its pre-window
    // history was pruned, treat the first in-window level as the baseline so
    // pre-window clicks are not attributed to this window.
    const [latestInWindow, firstInWindow, baselines] = await Promise.all([
      this.getLatestLinkClicks(organizationId, linkIds, from, to),
      this.getFirstLinkClicks(organizationId, linkIds, from, to),
      this.getLatestLinkClicksBefore(organizationId, linkIds, from),
    ]);
    const baselineByLink = new Map(
      baselines.map((row) => [row.shortLinkId, row.clicks]),
    );
    const firstByLink = new Map(
      firstInWindow.map((row) => [row.shortLinkId, row.clicks]),
    );
    const createdAtByLink = new Map(links.map((l) => [l.id, l.createdAt]));

    let total = 0;
    for (const row of latestInWindow) {
      const latest = row.clicks || 0;
      const createdAt = createdAtByLink.get(row.shortLinkId);
      const createdInWindow = !createdAt || createdAt >= from;
      const baseline = baselineByLink.get(row.shortLinkId);
      const previous =
        baseline ??
        (createdInWindow ? 0 : (firstByLink.get(row.shortLinkId) ?? latest));
      total += Math.max(0, latest - previous);
    }
    return total;
  }

  // Snapshot rows are lifetime click levels, not per-day deltas. DISTINCT ON
  // keeps the newest level per link in the database instead of shipping every
  // snapshot to the application and deduping there.
  private getLatestLinkClicks(
    organizationId: string,
    linkIds: string[],
    from?: Date,
    to?: Date,
  ): Promise<Array<{ shortLinkId: string; clicks: number }>> {
    if (linkIds.length === 0) return Promise.resolve([]);
    return this._prisma.$queryRaw<Array<{ shortLinkId: string; clicks: number }>>`
      SELECT DISTINCT ON ("shortLinkId") "shortLinkId", "clicks"
      FROM "ShortLinkSnapshot"
      WHERE "organizationId" = ${organizationId}
        AND "shortLinkId" IN (${Prisma.join(linkIds)})
        ${
          from && to
            ? Prisma.sql`AND "date" >= ${from} AND "date" <= ${to}`
            : Prisma.empty
        }
      ORDER BY "shortLinkId", "date" DESC
    `;
  }

  private getFirstLinkClicks(
    organizationId: string,
    linkIds: string[],
    from: Date,
    to: Date,
  ): Promise<Array<{ shortLinkId: string; clicks: number }>> {
    if (linkIds.length === 0) return Promise.resolve([]);
    return this._prisma.$queryRaw<Array<{ shortLinkId: string; clicks: number }>>`
      SELECT DISTINCT ON ("shortLinkId") "shortLinkId", "clicks"
      FROM "ShortLinkSnapshot"
      WHERE "organizationId" = ${organizationId}
        AND "shortLinkId" IN (${Prisma.join(linkIds)})
        AND "date" >= ${from}
        AND "date" <= ${to}
      ORDER BY "shortLinkId", "date" ASC
    `;
  }

  private getLatestLinkClicksBefore(
    organizationId: string,
    linkIds: string[],
    before: Date,
  ): Promise<Array<{ shortLinkId: string; clicks: number }>> {
    if (linkIds.length === 0) return Promise.resolve([]);
    return this._prisma.$queryRaw<Array<{ shortLinkId: string; clicks: number }>>`
      SELECT DISTINCT ON ("shortLinkId") "shortLinkId", "clicks"
      FROM "ShortLinkSnapshot"
      WHERE "organizationId" = ${organizationId}
        AND "shortLinkId" IN (${Prisma.join(linkIds)})
        AND "date" < ${before}
      ORDER BY "shortLinkId", "date" DESC
    `;
  }

  findActiveCampaigns(organizationId: string, limit: number) {
    // Campaign end dates are stored as midnight UTC of the last day, so keep
    // campaigns active through that whole day instead of dropping them at 00:00.
    const startOfToday = dayjs.utc().startOf('day').toDate();
    return this._prisma.campaign.findMany({
      where: {
        organizationId,
        deletedAt: null,
        archived: false,
        OR: [{ endDate: null }, { endDate: { gte: startOfToday } }],
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
        goals: true,
      },
    });
  }

  getSummaryPosts(organizationId: string, campaignIds: string[]) {
    return this._prisma.post.findMany({
      where: {
        organizationId,
        campaignId: { in: campaignIds },
        deletedAt: null,
        parentPostId: null,
        // Mirror the dashboard/report post query: keep posts whose channel is
        // still connected (or that have no channel, e.g. drafts) so a
        // disconnected channel's retained analytics snapshots cannot
        // contribute to the summary follower goal.
        OR: [
          { integrationId: null },
          { integration: { deletedAt: null, organizationId } },
        ],
      },
      select: {
        id: true,
        campaignId: true,
        integrationId: true,
        integration: { select: { deletedAt: true } },
        state: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
      },
    });
  }

  async getClickTotalsForPosts(organizationId: string, postIds: string[]) {
    if (postIds.length === 0) return new Map<string, number>();

    const links = await this._prisma.shortLink.findMany({
      where: {
        organizationId,
        postId: { in: postIds },
      },
      select: { id: true, postId: true },
    });
    if (links.length === 0) return new Map<string, number>();

    const linkIds = links.map((l) => l.id);
    const latest = await this.getLatestLinkClicks(organizationId, linkIds);

    const clicksByLink = new Map<string, number>();
    for (const row of latest) {
      clicksByLink.set(row.shortLinkId, row.clicks || 0);
    }

    const postIdByLink = new Map(links.map((l) => [l.id, l.postId!]));
    const result = new Map<string, number>();
    for (const [linkId, clicks] of clicksByLink) {
      const postId = postIdByLink.get(linkId);
      if (!postId) continue;
      result.set(postId, (result.get(postId) || 0) + clicks);
    }
    return result;
  }
}
