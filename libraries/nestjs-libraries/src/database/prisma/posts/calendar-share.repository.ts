import { Injectable } from '@nestjs/common';
import type { CalendarShareScope, Prisma } from '@prisma/client';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

export interface CalendarShareTarget {
  organizationId: string;
  scope: CalendarShareScope;
  scopeKey: string;
  campaignId: string | null;
  brandId: string | null;
}

export const PENDING_REVIEW_PAGE_SIZE = 1000;

export interface CalendarShareSettings {
  enabled: boolean;
  approvalsEnabled: boolean;
  expiresAt: Date;
}

export interface CalendarShareUpdateData {
  enabled?: boolean;
  approvalsEnabled: boolean;
  expiresAt: Date;
}

export interface CalendarShareWriteData extends CalendarShareSettings {
  token: string;
}

const shareInclude = {
  campaign: { select: { id: true, name: true, deletedAt: true } },
  brand: { select: { id: true, name: true } },
  organization: { select: { pausedAt: true } },
} satisfies Prisma.CalendarShareInclude;

const postSelect = {
  id: true,
  campaignId: true,
  content: true,
  image: true,
  publishDate: true,
  intervalInDays: true,
  state: true,
  approvalStatus: true,
  pausedAt: true,
  clientApprovedBy: true,
  clientApprovedAt: true,
  clientChangesRequestedBy: true,
  clientChangesRequestedAt: true,
  clientChangeNote: true,
  integration: {
    select: {
      providerIdentifier: true,
      name: true,
      picture: true,
    },
  },
} satisfies Prisma.PostSelect;

@Injectable()
export class CalendarShareRepository {
  constructor(
    private readonly _prisma: PrismaRepository<'calendarShare' | 'post'>,
  ) {}

  findShare(organizationId: string, scopeKey: string) {
    return this._prisma.model.calendarShare.findUnique({
      where: { organizationId_scopeKey: { organizationId, scopeKey } },
      include: shareInclude,
    });
  }

  findActiveByToken(token: string, now: Date) {
    return this._prisma.model.calendarShare.findUnique({
      where: { token },
      include: shareInclude,
    }).then((share) => share?.enabled && share.expiresAt > now ? share : null);
  }

  /**
   * Insert the first link for a derived scope. Returns `null` when another
   * request won the unique `(organizationId, scopeKey)` race, so callers can
   * reuse the persisted winner instead of replacing its token.
   */
  async createShareIfAbsent(
    target: CalendarShareTarget,
    data: CalendarShareWriteData,
  ) {
    try {
      return await this._prisma.model.calendarShare.create({
        data: { ...target, ...data },
        include: shareInclude,
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') return null;
      throw error;
    }
  }

  async updateShare(
    organizationId: string,
    scopeKey: string,
    data: CalendarShareUpdateData,
  ) {
    await this._prisma.model.calendarShare.updateMany({
      where: { organizationId, scopeKey },
      data,
    });
    return this.findShare(organizationId, scopeKey);
  }

  /**
   * Rotate the token only while the link is disabled. The conditional write
   * lets concurrent re-enables converge on a single token: one request rotates,
   * the others see no row to update and read back the winner's token.
   */
  async rotateTokenIfDisabled(
    organizationId: string,
    scopeKey: string,
    data: CalendarShareWriteData,
  ) {
    const { count } = await this._prisma.model.calendarShare.updateMany({
      where: { organizationId, scopeKey, enabled: false },
      data,
    });
    return count ? this.findShare(organizationId, scopeKey) : null;
  }

  async disableShare(organizationId: string, scopeKey: string) {
    await this._prisma.model.calendarShare.updateMany({
      where: { organizationId, scopeKey },
      data: { enabled: false },
    });
    return this.findShare(organizationId, scopeKey);
  }

  private _postScope(target: CalendarShareTarget): Prisma.PostWhereInput {
    return {
      organizationId: target.organizationId,
      deletedAt: null,
      parentPostId: null,
      OR: [
        { integrationId: null },
        { integration: { deletedAt: null, organizationId: target.organizationId } },
      ],
      ...(target.scope === 'CAMPAIGN' ? { campaignId: target.campaignId! } : {}),
      ...(target.scope === 'BRAND' ? { brandId: target.brandId! } : {}),
    };
  }

  async listPublicPosts(target: CalendarShareTarget, startDate: Date, endDate: Date) {
    const [posts, recurringPosts] = await Promise.all([
      this._prisma.model.post.findMany({
        where: {
          ...this._postScope(target),
          publishDate: { gte: startDate, lte: endDate },
        },
        select: postSelect,
        orderBy: [{ publishDate: 'asc' }, { id: 'asc' }],
        take: 1000,
      }),
      this._prisma.model.post.findMany({
        where: {
          ...this._postScope(target),
          publishDate: { not: null, lte: endDate },
          intervalInDays: { gt: 0 },
        },
        select: postSelect,
        orderBy: [{ publishDate: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const postIds = new Set(posts.map((post) => post.id));
    return posts.concat(recurringPosts.filter((post) => !postIds.has(post.id)));
  }

  listPendingReviewPosts(target: CalendarShareTarget, cursor?: string) {
    return this._prisma.model.post.findMany({
      where: {
        ...this._postScope(target),
        ...(cursor ? { id: { gt: cursor } } : {}),
        campaignId: target.scope === 'CAMPAIGN' ? target.campaignId! : { not: null },
        state: 'DRAFT',
        approvalStatus: 'pending',
      },
      select: { id: true, campaignId: true, campaign: { select: { name: true } } },
      orderBy: { id: 'asc' },
      take: PENDING_REVIEW_PAGE_SIZE,
    });
  }

  transitionReview(
    target: CalendarShareTarget,
    postId: string,
    action: 'approve' | 'request-changes',
    reviewerName: string,
    note: string | null,
    now: Date,
  ) {
    const approved = action === 'approve';
    return this._prisma.model.post.updateMany({
      where: {
        ...this._postScope(target),
        id: postId,
        campaignId: target.scope === 'CAMPAIGN' ? target.campaignId! : { not: null },
        state: 'DRAFT',
        approvalStatus: 'pending',
      },
      data: approved
        ? {
            approvalStatus: 'approved',
            approvedById: null,
            approvedAt: null,
            clientApprovedBy: reviewerName,
            clientApprovedAt: now,
            clientChangesRequestedBy: null,
            clientChangesRequestedAt: null,
            clientChangeNote: null,
          }
        : {
            approvalStatus: 'rejected',
            approvedById: null,
            approvedAt: null,
            clientApprovedBy: null,
            clientApprovedAt: null,
            clientChangesRequestedBy: reviewerName,
            clientChangesRequestedAt: now,
            clientChangeNote: note,
          },
    });
  }
}
