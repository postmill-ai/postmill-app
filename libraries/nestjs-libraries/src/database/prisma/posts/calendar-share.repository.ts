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

export const PUBLIC_POST_PAGE_SIZE = 1000;

const shareInclude = {
  campaign: { select: { id: true, name: true, deletedAt: true } },
  brand: { select: { id: true, name: true } },
} satisfies Prisma.CalendarShareInclude;

const postSelect = {
  id: true,
  campaignId: true,
  content: true,
  image: true,
  publishDate: true,
  state: true,
  approvalStatus: true,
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

  saveShare(
    target: CalendarShareTarget,
    data: {
      token: string;
      enabled: boolean;
      approvalsEnabled: boolean;
      expiresAt: Date;
    },
  ) {
    return this._prisma.model.calendarShare.upsert({
      where: {
        organizationId_scopeKey: {
          organizationId: target.organizationId,
          scopeKey: target.scopeKey,
        },
      },
      create: { ...target, ...data },
      update: data,
      include: shareInclude,
    });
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

  private _publicPostsPage(
    target: CalendarShareTarget,
    startDate: Date,
    endDate: Date,
    cursor?: string,
  ) {
    return this._prisma.model.post.findMany({
      where: {
        ...this._postScope(target),
        publishDate: { gte: startDate, lte: endDate },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: postSelect,
      // Page by the primary key: ids are unique, so every matching row is
      // visited exactly once regardless of how its publish date sorts. The
      // publish-date order is restored on the complete result below.
      orderBy: { id: 'asc' },
      take: PUBLIC_POST_PAGE_SIZE,
    });
  }

  /**
   * Every post in the share's window, not just the first page. A whole-org or
   * brand share can exceed one page, and silently returning 1,000 rows hides
   * posts from the client calendar. Keyset pagination keeps each query bounded
   * while the caller receives the complete window.
   */
  async listPublicPosts(target: CalendarShareTarget, startDate: Date, endDate: Date) {
    let page = await this._publicPostsPage(target, startDate, endDate);
    const posts = [...page];
    while (page.length === PUBLIC_POST_PAGE_SIZE) {
      page = await this._publicPostsPage(
        target,
        startDate,
        endDate,
        page[page.length - 1].id,
      );
      posts.push(...page);
    }
    return posts.sort((a, b) =>
      (a.publishDate?.getTime() ?? 0) - (b.publishDate?.getTime() ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  }

  listPendingReviewPosts(target: CalendarShareTarget) {
    return this._prisma.model.post.findMany({
      where: {
        ...this._postScope(target),
        campaignId: target.scope === 'CAMPAIGN' ? target.campaignId! : { not: null },
        state: 'DRAFT',
        approvalStatus: 'pending',
      },
      select: { id: true, campaignId: true, campaign: { select: { name: true } } },
      orderBy: { id: 'asc' },
      take: 1000,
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
