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
  // from the create onward, so completion is recorded separately.
  markCopyCompleted(id: string, organizationId: string) {
    return this._prisma.campaign.update({
      where: { id, organizationId },
      data: { copyCompletedAt: new Date() },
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

  update(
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
    return this._prisma.campaign.update({
      where: { id, organizationId },
      data: {
        ...data,
        ...(data.goals === null ? { goals: Prisma.DbNull } : {}),
        ...(data.tags === null ? { tags: Prisma.DbNull } : {}),
      },
    });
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
      select: { id: true },
    });
    if (links.length === 0) return 0;

    const result = await this._prisma.shortLinkSnapshot.aggregate({
      where: {
        organizationId,
        shortLinkId: { in: links.map((l) => l.id) },
        ...(from && to ? { date: { gte: from, lte: to } } : {}),
      },
      _sum: { clicks: true },
    });
    return result._sum.clicks || 0;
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
      },
      select: {
        id: true,
        campaignId: true,
        integrationId: true,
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
    const snapshots = await this._prisma.shortLinkSnapshot.groupBy({
      by: ['shortLinkId'],
      where: {
        organizationId,
        shortLinkId: { in: linkIds },
      },
      _sum: { clicks: true },
    });

    const clicksByLink = new Map<string, number>();
    for (const s of snapshots) {
      clicksByLink.set(s.shortLinkId, s._sum.clicks || 0);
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
