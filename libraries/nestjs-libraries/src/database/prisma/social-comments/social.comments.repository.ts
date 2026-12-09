import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable, BadRequestException } from '@nestjs/common';
import dayjs from 'dayjs';
// type-only: the service value-imports this repository, so a runtime import here would
// close a circular require. InboxFilterOptions is only a type, so import it as such.
import type { InboxFilterOptions } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';

@Injectable()
export class SocialCommentsRepository {
  constructor(
    private _socialComment: PrismaRepository<'socialComment'>,
    private _postCommentRead: PrismaRepository<'postCommentRead'>,
    private _userOrganization: PrismaRepository<'userOrganization'>,
    private _post: PrismaRepository<'post'>,
  ) {}

  private _cursorWhere(cursor?: string, cursorId?: string) {
    if (!cursor) return {};
    if (!dayjs(cursor).isValid()) throw new BadRequestException('Invalid cursor format');

    const cursorDate = new Date(cursor);
    if (!cursorId) {
      return { platformCreatedAt: { lt: cursorDate } };
    }

    return {
      OR: [
        { platformCreatedAt: { lt: cursorDate } },
        { platformCreatedAt: cursorDate, id: { lt: cursorId } },
      ],
    };
  }

  async getInbox(orgId: string, userId: string, filters: InboxFilterOptions) {
    const where: any = {
      organizationId: orgId,
      deletedAt: null,
      post: { deletedAt: null },
    };

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.assigneeId) {
      where.assigneeId = filters.assigneeId;
    }

    if (filters.integrationIds?.length) {
      where.integrationId = { in: filters.integrationIds };
    }

    if (filters.campaignIds?.length) {
      where.post = { ...where.post, campaignId: { in: filters.campaignIds } };
    }

    if (filters.unreadOnly) {
      where.isOwn = false;
      if (where.status) {
        where.AND = [{ status: where.status }, { status: { not: 'handled' } }];
        delete where.status;
      } else {
        where.status = { not: 'handled' };
      }
    }

    if (filters.sentiment) {
      where.sentiment = filters.sentiment;
    }

    if (filters.priority) {
      where.priority = filters.priority;
    }

    Object.assign(where, this._cursorWhere(filters.cursor, filters.cursorId));

    // Page size is caller-controllable (the MCP inbox tool asks for smaller pages);
    // absent → 50 keeps the REST route byte-identical to the old fixed behaviour.
    const pageSize = Math.min(Math.max(filters.limit ?? 50, 1), 50);

    const comments = await this._socialComment.model.socialComment.findMany({
      where,
      orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
      take: pageSize + 1,
      include: {
        post: {
          select: {
            id: true,
            content: true,
            publishDate: true,
            integration: { select: { name: true, providerIdentifier: true, picture: true } },
          },
        },
      },
    });

    const hasMore = comments.length > pageSize;
    const items = hasMore ? comments.slice(0, pageSize) : comments;
    const lastChronologicalItem = items[items.length - 1];

    // Optional high-priority-first ordering within the returned page. Cursor
    // pagination stays anchored to platformCreatedAt; this only reorders the
    // visible slice so the most urgent unresolved comments surface first.
    if (filters.sortBy === 'priority' && filters.status !== 'handled') {
      const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
      items.sort((a, b) => {
        const rankA = a.priority != null ? priorityRank[a.priority] ?? 3 : 3;
        const rankB = b.priority != null ? priorityRank[b.priority] ?? 3 : 3;
        if (rankA !== rankB) return rankA - rankB;
        return b.platformCreatedAt.getTime() - a.platformCreatedAt.getTime();
      });
    }

    // The cursor pair comes from the chronological page boundary captured before
    // display sorting, so every subsequent predicate matches the database order.
    const nextCursor = hasMore && lastChronologicalItem
      ? lastChronologicalItem.platformCreatedAt.toISOString()
      : undefined;
    const nextCursorId = hasMore && lastChronologicalItem
      ? lastChronologicalItem.id
      : undefined;

    return { comments: items, nextCursor, nextCursorId };
  }

  /**
   * Org-wide "mark handled" for the inbox. Only comments still awaiting a
   * reply (`needs_reply`) are flipped — a comment a teammate already marked
   * `ignored` (or `handled`) keeps its status.
   */
  async bulkMarkRead(commentIds: string[], organizationId: string) {
    if (!commentIds.length) return { count: 0 };
    return this._socialComment.model.socialComment.updateMany({
      where: { id: { in: commentIds }, organizationId, status: 'needs_reply' },
      data: { status: 'handled' },
    });
  }

  /** Org-wide count of inbound comments not yet handled (inbox status is shared, not per-user). */
  async getInboxUnreadCount(orgId: string): Promise<number> {
    return this._socialComment.model.socialComment.count({
      where: {
        organizationId: orgId,
        deletedAt: null,
        isOwn: false,
        status: { not: 'handled' },
        post: { deletedAt: null },
      },
    });
  }

  getComments(orgId: string, postId: string, cursor?: string, limit: number = 50, cursorId?: string) {
    return this._socialComment.model.socialComment.findMany({
      where: {
        postId,
        deletedAt: null,
        post: { organizationId: orgId, deletedAt: null },
        ...this._cursorWhere(cursor, cursorId),
      },
      orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
  }

  // Comments that need sync-time sentiment classification. The `sentiment IS NULL`
  // condition is the idempotency guard: retries of the same sync only classify rows
  // that were missed or failed previously.
  getUnclassifiedComments(orgId: string, postId: string, limit = 100) {
    return this._socialComment.model.socialComment.findMany({
      where: {
        postId,
        organizationId: orgId,
        deletedAt: null,
        isOwn: false,
        sentiment: null,
        post: { organizationId: orgId, deletedAt: null },
      },
      orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  }

  getCommentById(id: string, organizationId: string) {
    return this._socialComment.model.socialComment.findFirst({
      where: { id, organizationId, post: { deletedAt: null } },
    });
  }

  upsertComment(data: {
    organizationId: string;
    postId: string;
    integrationId: string;
    platformCommentId: string;
    parentPlatformCommentId?: string;
    authorId: string;
    authorName: string;
    authorUsername?: string;
    authorPicture?: string;
    content: string;
    likeCount?: number;
    replyCount?: number;
    likedByMe?: boolean;
    isOwn?: boolean;
    platformCreatedAt: Date;
    raw?: string;
  }) {
    return this._socialComment.model.socialComment.upsert({
      where: {
        integrationId_platformCommentId: {
          integrationId: data.integrationId,
          platformCommentId: data.platformCommentId,
        },
      },
      create: {
        ...data,
        likeCount: data.likeCount ?? 0,
        replyCount: data.replyCount ?? 0,
        likedByMe: data.likedByMe ?? false,
        isOwn: data.isOwn ?? false,
      },
      // Only overwrite fields the caller actually provided. A partial update
      // (e.g. a like toggle that passes only likeCount/likedByMe) must not reset
      // replyCount/isOwn/etc. to their defaults and clobber synced data.
      // Sentiment/priority are intentionally omitted: they are set once by the
      // sync-time classifier and must survive subsequent upserts on retries.
      update: {
        authorName: data.authorName,
        authorUsername: data.authorUsername,
        authorPicture: data.authorPicture,
        content: data.content,
        ...(data.likeCount !== undefined ? { likeCount: data.likeCount } : {}),
        ...(data.replyCount !== undefined ? { replyCount: data.replyCount } : {}),
        ...(data.likedByMe !== undefined ? { likedByMe: data.likedByMe } : {}),
        ...(data.isOwn !== undefined ? { isOwn: data.isOwn } : {}),
        ...(data.raw !== undefined ? { raw: data.raw } : {}),
        deletedAt: null,
      },
    });
  }

  getActiveCommentIds(postId: string, orgId: string) {
    return this._socialComment.model.socialComment.findMany({
      where: { postId, deletedAt: null, post: { organizationId: orgId, deletedAt: null } },
      select: { id: true, platformCommentId: true },
    });
  }

  softDeleteCommentsByIds(ids: string[], orgId: string) {
    if (!ids.length) {
      return Promise.resolve({ count: 0 });
    }
    return this._socialComment.model.socialComment.updateMany({
      where: {
        id: { in: ids },
        post: { organizationId: orgId, deletedAt: null },
      },
      data: { deletedAt: new Date() },
    });
  }

  getPublishedPostsForSync(orgId: string, since: Date, cursor?: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        releaseId: { not: null },
        deletedAt: null,
        publishDate: { gte: since },
        // Never sync disabled, removed, or credential-blocked channels. Their
        // credentials are unavailable or need explicit user repair before polling.
        integration: {
          is: {
            disabled: false,
            deletedAt: null,
            refreshNeeded: false,
            inBetweenSteps: false,
          },
        },
      },
      include: { integration: true },
      take: 50,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' },
    });
  }

  getReadState(userId: string, postId: string) {
    return this._postCommentRead.model.postCommentRead.findUnique({
      where: { userId_postId: { userId, postId } },
    });
  }

  upsertReadState(userId: string, postId: string, lastReadAt: Date, lastReadCount?: number) {
    return this._postCommentRead.model.postCommentRead.upsert({
      where: { userId_postId: { userId, postId } },
      create: { userId, postId, lastReadAt, lastReadCount: lastReadCount ?? 0 },
      update: { lastReadAt, ...(lastReadCount !== undefined ? { lastReadCount } : {}) },
    });
  }

  updateCommentStatus(commentId: string, organizationId: string, status: string) {
    return this._socialComment.model.socialComment.update({
      where: { id: commentId, organizationId },
      data: { status },
    });
  }

  assignComment(commentId: string, organizationId: string, assigneeId: string | null) {
    return this._socialComment.model.socialComment.update({
      where: { id: commentId, organizationId },
      data: { assigneeId },
    });
  }

  /**
   * Persist sentiment/priority/confidence for a batch of comments. Used by the
   * sync-time classifier; the `sentiment IS NULL` guard in the selection query
   * provides idempotency on Inngest retries.
   */
  async updateSentimentForIds(
    organizationId: string,
    updates: Array<{
      id: string;
      sentiment: string;
      priority: string;
      sentimentConfidence: number;
    }>
  ) {
    if (!updates.length) return { count: 0 };

    let count = 0;
    for (const u of updates) {
      const result = await this._socialComment.model.socialComment.updateMany({
        where: { id: u.id, organizationId },
        data: {
          sentiment: u.sentiment,
          priority: u.priority,
          sentimentConfidence: u.sentimentConfidence,
        },
      });
      count += result.count;
    }
    return { count };
  }

  async isOrganizationMember(userId: string, orgId: string): Promise<boolean> {
    const member = await this._userOrganization.model.userOrganization.findFirst({
      where: { userId, organizationId: orgId },
      select: { userId: true },
    });
    return !!member;
  }

  async countComments(postId: string, orgId: string): Promise<number> {
    return this._socialComment.model.socialComment.count({
      where: { postId, deletedAt: null, post: { organizationId: orgId, deletedAt: null } },
    });
  }

  async countByCampaign(orgId: string, campaignId: string): Promise<number> {
    return this._socialComment.model.socialComment.count({
      where: {
        organizationId: orgId,
        deletedAt: null,
        post: { campaignId, deletedAt: null },
      },
    });
  }

  async getUnreadCount(userId: string, postId: string, orgId: string) {
    const readState = await this.getReadState(userId, postId);
    const where: any = {
      postId,
      deletedAt: null,
      isOwn: false,
      post: { organizationId: orgId, deletedAt: null },
    };
    if (readState) {
      where.platformCreatedAt = { gt: readState.lastReadAt };
    }
    return this._socialComment.model.socialComment.count({ where });
  }

  // ── CommentsActivity extraction (D1): comment-sweep data access ──

  // Posts that received fresh, non-own comments since `since` (id-only probe).
  getPostsWithRecentComments(orgId: string, since: Date, take = 50) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        socialComments: {
          some: { createdAt: { gte: since }, isOwn: false, deletedAt: null },
        },
      },
      select: { id: true },
      take,
    });
  }

  // A page of live comments older than `cutoff` (id-only), for the prune loop.
  findCommentsToPrune(orgId: string, cutoff: Date, take = 1000) {
    return this._socialComment.model.socialComment.findMany({
      where: {
        organizationId: orgId,
        platformCreatedAt: { lt: cutoff },
        deletedAt: null,
      },
      take,
      select: { id: true },
    });
  }

  // Posts with their newest non-own comments since `cutoff`, for the digest notification.
  getPostsForCommentDigest(orgId: string, cutoff: Date, take = 10) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        socialComments: {
          some: { createdAt: { gte: cutoff }, isOwn: false, deletedAt: null },
        },
      },
      include: {
        socialComments: {
          where: { createdAt: { gte: cutoff }, isOwn: false, deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        integration: true,
      },
      take,
    });
  }
}
