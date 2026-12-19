import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import {
  decryptIntegrationTokens,
  decryptStoredSecret,
} from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import { getEnvClientInfo } from '@postmill-ai/nestjs-libraries/integrations/channel-env-credentials';
import { splitReleaseIds } from '@postmill-ai/provider-kernel';
import { Injectable, BadRequestException } from '@nestjs/common';
import { PARENT_COMMENT_PROVIDER_IDS } from '@postmill-ai/provider-kernel';
import { decryptPostIntegrationTokens } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import dayjs from 'dayjs';
import {
  CreateSavedReplyDto,
  UpdateSavedReplyDto,
} from '@postmill-ai/nestjs-libraries/dtos/social-comments/saved-reply.dto';
// type-only: the service value-imports this repository, so a runtime import here would
// close a circular require. InboxFilterOptions is only a type, so import it as such.
import type { InboxFilterOptions } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';

interface UpsertCommentInput {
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
  // Optional on purpose: the provider may not return a usable timestamp ('' or
  // missing). On update, an absent value must leave the stored one untouched so
  // a provider that never returns a time isn't re-stamped with "now" on every
  // sync. On create it still needs a value, so fall back to the current time.
  platformCreatedAt?: Date;
  raw?: string;
}

@Injectable()
export class SocialCommentsRepository {
  constructor(
    private _socialComment: PrismaRepository<'socialComment'>,
    private _postCommentRead: PrismaRepository<'postCommentRead'>,
    private _userOrganization: PrismaRepository<'userOrganization'>,
    private _post: PrismaRepository<'post'>,
    private _savedReply: PrismaRepository<'inboxSavedReply'>,
    private _integration: PrismaRepository<'integration'>,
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

  async getInbox(
    orgId: string,
    userId: string,
    filters: InboxFilterOptions,
    includeHandledByEmail = false
  ) {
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

    // Campaign and brand filters both narrow through the post; merge them into
    // one relation filter instead of overwriting whichever was set last.
    const postFilter: Record<string, unknown> = { deletedAt: null };
    if (filters.campaignIds?.length) {
      postFilter.campaignId = { in: filters.campaignIds };
    }
    if (filters.brandIds?.length) {
      postFilter.brandId = { in: filters.brandIds };
    }
    if (filters.campaignIds?.length || filters.brandIds?.length) {
      where.post = postFilter;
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
            brandId: true,
            brand: { select: { id: true, name: true } },
            integration: { select: { name: true, providerIdentifier: true, providerVersion: true, picture: true, commentsRefreshNeeded: true } },
          },
        },
        // Who marked the thread handled — surfaced as "Handled by …" in the list.
        handledBy: {
          select: {
            id: true,
            email: includeHandledByEmail,
            profile: { select: { name: true } },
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
  async bulkMarkRead(
    commentIds: string[],
    organizationId: string,
    handledById?: string,
  ) {
    if (!commentIds.length) return { count: 0 };
    return this._socialComment.model.socialComment.updateMany({
      where: {
        id: { in: commentIds },
        organizationId,
        status: 'needs_reply',
        deletedAt: null,
        post: { deletedAt: null },
      },
      data: {
        status: 'handled',
        handledAt: new Date(),
        ...(handledById ? { handledById } : {}),
      },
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

  // Only live comments are addressable by user actions (reply/like/status/
  // assignment). Soft-deleted rows stay retained but must not be actionable.
  getCommentById(id: string, organizationId: string) {
    return this._socialComment.model.socialComment.findFirst({
      where: { id, organizationId, deletedAt: null, post: { deletedAt: null } },
    });
  }

  // `restoreDeleted` is opt-in and reserved for authoritative platform syncs: a
  // comment that disappeared and later reappears upstream may be un-pruned.
  // Action-driven upserts (e.g. a like toggle) must leave `deletedAt` untouched
  // so they can never resurrect a retention-pruned row.
  private _commentCreateData(data: UpsertCommentInput) {
    return {
      ...data,
      platformCreatedAt: data.platformCreatedAt ?? new Date(),
      likeCount: data.likeCount ?? 0,
      replyCount: data.replyCount ?? 0,
      likedByMe: data.likedByMe ?? false,
      isOwn: data.isOwn ?? false,
    };
  }

  async upsertComment(
    data: UpsertCommentInput,
    options?: { restoreDeleted?: boolean },
  ) {
    const row = await this._socialComment.model.socialComment.upsert({
      where: {
        integrationId_platformCommentId: {
          integrationId: data.integrationId,
          platformCommentId: data.platformCommentId,
        },
      },
      create: this._commentCreateData(data),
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
        ...(data.platformCreatedAt !== undefined
          ? { platformCreatedAt: data.platformCreatedAt }
          : {}),
        ...(data.likeCount !== undefined ? { likeCount: data.likeCount } : {}),
        ...(data.replyCount !== undefined ? { replyCount: data.replyCount } : {}),
        ...(data.likedByMe !== undefined ? { likedByMe: data.likedByMe } : {}),
        // Ownership is a one-way flag: a comment first seen as the connected
        // account's own must stay own even if a later sync cannot prove it.
        ...(data.isOwn ? { isOwn: true } : {}),
        ...(data.raw !== undefined ? { raw: data.raw } : {}),
        ...(options?.restoreDeleted ? { deletedAt: null } : {}),
      },
    });

    // Fill a missing parent after the upsert, but never re-parent: an existing
    // comment keeps the parent it was stored with. Only a stored comment of this
    // same integration qualifies, so a post-id parent cannot hide a top-level
    // reply. The update block above intentionally omits parentPlatformCommentId.
    if (data.parentPlatformCommentId && row && !row.parentPlatformCommentId) {
      const parent = await this._socialComment.model.socialComment.findFirst({
        where: {
          organizationId: data.organizationId,
          integrationId: data.integrationId,
          platformCommentId: data.parentPlatformCommentId,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (parent) {
        return this._socialComment.model.socialComment.update({
          where: { id: row.id },
          data: { parentPlatformCommentId: data.parentPlatformCommentId },
        });
      }
    }

    return row;
  }

  /**
   * Upsert a comment and report whether this call performed the insert. The
   * unique `(integrationId, platformCommentId)` constraint is the arbiter:
   * when two replicas race on the same platform comment, exactly one `create`
   * wins and every loser falls back to the update path. Callers gate
   * `comment.new` webhooks on `created` so a comment is announced only once.
   */
  async upsertCommentWithCreated(
    data: UpsertCommentInput,
    options?: { restoreDeleted?: boolean },
  ): Promise<{ comment: any; created: boolean }> {
    try {
      const comment = await this._socialComment.model.socialComment.create({
        data: this._commentCreateData(data),
      });
      return { comment, created: true };
    } catch (err: any) {
      if (err?.code !== 'P2002') {
        throw err;
      }
      const comment = await this.upsertComment(data, options);
      return { comment, created: false };
    }
  }

  getKnownCommentIds(
    integrationId: string,
    platformCommentIds: string[],
    orgId: string,
  ) {
    return this._socialComment.model.socialComment.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        platformCommentId: { in: platformCommentIds },
      },
      select: { platformCommentId: true },
    });
  }

  /**
   * Active comment ids for reconciliation. When `snapshotAt` is supplied, rows
   * written after the provider snapshot are excluded. `updatedAt` is set on
   * insert as well as update, so this protects both concurrent replies and
   * concurrent sync writes.
   */
  // Returns `parentPlatformCommentId` so the reconciler can tell a top-level
  // comment (reconcilable) from a reply (not reconcilable from a top-level-only
  // sweep).
  getActiveCommentIds(postId: string, orgId: string, snapshotAt?: Date) {
    return this._socialComment.model.socialComment.findMany({
      where: {
        postId,
        deletedAt: null,
        post: { organizationId: orgId, deletedAt: null },
        ...(snapshotAt ? { updatedAt: { lte: snapshotAt } } : {}),
      },
      select: { id: true, platformCommentId: true, parentPlatformCommentId: true },
    });
  }

  // Candidate integrations whose resolved bot token is the one a comment queue
  // drain read. One bot token can be saved in several config rows (two orgs, or
  // two named configs in one org) and can also match the platform env app
  // (`TELEGRAM_TOKEN`), which powers every unbound integration
  // (`providerConfigId: null`). A config row with no own token (`clientId`
  // empty/null) also resolves the platform env app when one is set, so an
  // integration bound to that keyless row shares the env bot too. A
  // scoped-by-config-id lookup misses the other configs/env rows sharing the
  // token, so a reply for them is dropped when the cursor is acknowledged.
  // Config `clientId` is v2:-encrypted with a random IV, so match after
  // decrypting in memory; only config ids are returned. Callers pass `undefined`
  // when the bot token is unknown so the lookup stays unscoped rather than
  // dropping legitimate targets.
  async getCommentQueueIntegrationIds(
    providerIdentifier: string,
    botToken?: string
  ): Promise<string[]> {
    const normalizedToken = botToken?.trim();
    const integrationModel = this._integration.model.integration;
    if (!normalizedToken) {
      const rows = await integrationModel.findMany({
        where: { providerIdentifier, deletedAt: null },
        select: { id: true },
      });
      return rows.map((row) => row.id);
    }

    const configModel = (
      this._integration.model as unknown as {
        orgProviderConfiguration?: {
          findMany: (args: {
            where: { identifier: string };
            select: { id: true; clientId: true };
          }) => Promise<Array<{ id: string; clientId: string | null }>>;
        };
      }
    ).orgProviderConfiguration;
    const configs = configModel
      ? await configModel.findMany({
          where: { identifier: providerIdentifier },
          select: { id: true, clientId: true },
        })
      : [];
    const envToken = getEnvClientInfo(providerIdentifier)?.token?.trim();
    const includeEnvFallback = !!envToken && envToken === normalizedToken;
    const matchingConfigIds: string[] = [];
    for (const config of configs) {
      // Keyless rows resolve the platform env app (the only credential source
      // left for them), so include them only when this drain is for that env
      // token — never widen a BYO-token scope.
      if (!config.clientId) {
        if (includeEnvFallback) matchingConfigIds.push(config.id);
        continue;
      }
      try {
        const decrypted = decryptStoredSecret(config.clientId)?.trim();
        if (!decrypted) {
          if (includeEnvFallback) matchingConfigIds.push(config.id);
        } else if (decrypted === normalizedToken) {
          matchingConfigIds.push(config.id);
        }
      } catch {
        // A config row that cannot be decrypted is not a usable match.
      }
    }

    const scopes: Array<Record<string, unknown>> = [];
    if (matchingConfigIds.length) {
      scopes.push({ providerConfigId: { in: matchingConfigIds } });
    }
    if (includeEnvFallback) {
      scopes.push({ providerConfigId: null });
    }
    if (!scopes.length) {
      return [];
    }
    const rows = await integrationModel.findMany({
      where: {
        providerIdentifier,
        deletedAt: null,
        OR: scopes,
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  // Resolve stored comments that a bot-wide comment queue refers to. A nested
  // reply's `reply_to_message.message_id` is another comment, not the post, so
  // a post lookup by that id misses. Match (chat, platform comment id) instead
  // and return the post/org the comment belongs to; the sync service then stores
  // the reply with `parentPlatformCommentId` set to this comment. Like the post
  // lookup below this crosses organizations when the bot is shared (env app),
  // and may not compare the encrypted integration token in SQL. When the
  // caller resolved the bot's candidate integrations, scope to those ids so
  // matching numeric message ids in unrelated tenants are not fetched or
  // token-decrypted.
  async getCommentsByCommentQueueReplyTargets(
    providerIdentifier: string,
    chatIds: string[],
    platformCommentIds: string[],
    integrationIds?: string[]
  ) {
    if (!chatIds.length || !platformCommentIds.length) {
      return [];
    }
    if (integrationIds && !integrationIds.length) {
      return [];
    }
    const chats = new Set(chatIds);
    const candidates = await this._socialComment.model.socialComment.findMany({
      where: {
        platformCommentId: { in: platformCommentIds },
        ...(integrationIds ? { integrationId: { in: integrationIds } } : {}),
        post: {
          deletedAt: null,
          integration: {
            is: {
              providerIdentifier,
              deletedAt: null,
            },
          },
        },
      },
      select: {
        platformCommentId: true,
        postId: true,
        organizationId: true,
        integrationId: true,
        raw: true,
        post: {
          select: {
            integration: { select: { token: true } },
          },
        },
      },
    });

    const targets: Array<{
      chatPlatformId: string;
      platformCommentId: string;
      postId: string;
      organizationId: string;
      integrationId: string;
    }> = [];
    for (const candidate of candidates) {
      const chatPlatformId = this._commentChatId(candidate);
      if (!chatPlatformId || !chats.has(chatPlatformId)) continue;
      targets.push({
        chatPlatformId,
        platformCommentId: candidate.platformCommentId,
        postId: candidate.postId,
        organizationId: candidate.organizationId,
        integrationId: candidate.integrationId,
      });
    }
    return targets;
  }

  // A comment's chat is in its stored raw payload (Telegram `raw.chat.id`).
  // Legacy rows without a usable payload fall back to the post's connected chat
  // — correct for same-chat replies, but never for a discussion group, so a row
  // that cannot be placed is skipped instead of guessed.
  private _commentChatId(candidate: {
    raw?: string | null;
    post?: { integration?: { token?: string | null } | null } | null;
  }): string | undefined {
    if (candidate.raw) {
      try {
        const chatId = JSON.parse(candidate.raw)?.chat?.id;
        if (chatId !== undefined && chatId !== null) {
          return String(chatId);
        }
      } catch {
        // Not JSON: fall through to the post chat.
      }
    }
    const token = candidate.post?.integration?.token;
    if (!token) return undefined;
    try {
      return decryptIntegrationTokens({ token }).token || undefined;
    } catch {
      return undefined;
    }
  }

  // Resolve the posts a bot-wide comment queue refers to. The caller drains one
  // bot shared by every channel/org that uses it, so targets are matched by the
  // chat the update came from plus the replied-to message id. Message ids are
  // per chat (`postPlatformId` alone would collide across chats and across
  // providers), and a shared bot can carry another organization's replies, so
  // this is deliberately not scoped to one org: each comment is written with
  // its target post's own `organizationId`.
  //
  // `Integration.token` is stored v2:-encrypted with a random IV, so it cannot
  // be compared in SQL. Query by provider and release id, then decrypt each
  // candidate and keep the ones whose token is one of the drained chats.
  async getPostsByCommentQueueTargets(
    providerIdentifier: string,
    chatIds: string[],
    releaseIds: string[],
    integrationIds?: string[]
  ) {
    if (!chatIds.length || !releaseIds.length) {
      return [];
    }
    if (integrationIds && !integrationIds.length) {
      return [];
    }
    const chats = new Set(chatIds);
    const wantedReleaseIds = new Set(releaseIds);
    // Telegram albums store a comma-separated compound release id ('42,43').
    // Match each incoming message id at a token boundary, then verify with the
    // same split used elsewhere (the SQL LIKE patterns are a superset filter).
    const releaseIdMatches = releaseIds.flatMap((id) => [
      { releaseId: { startsWith: `${id},` } },
      { releaseId: { startsWith: `${id}, ` } },
      { releaseId: { endsWith: `,${id}` } },
      { releaseId: { endsWith: `, ${id}` } },
      { releaseId: { contains: `,${id},` } },
      { releaseId: { contains: `,${id}, ` } },
      { releaseId: { contains: `, ${id},` } },
      { releaseId: { contains: `, ${id}, ` } },
    ]);
    const candidates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        ...(integrationIds ? { integrationId: { in: integrationIds } } : {}),
        integration: {
          is: {
            providerIdentifier,
            deletedAt: null,
          },
        },
        OR: [
          { releaseId: { in: releaseIds } },
          ...releaseIdMatches,
        ],
      },
      select: {
        id: true,
        releaseId: true,
        integrationId: true,
        organizationId: true,
        integration: { select: { token: true } },
      },
    });

    const targets: typeof candidates = [];
    for (const candidate of candidates) {
      if (
        !candidate.releaseId ||
        !splitReleaseIds(candidate.releaseId).some((id) => wantedReleaseIds.has(id))
      ) {
        continue;
      }
      if (!candidate.integration?.token) continue;
      try {
        const { token } = decryptIntegrationTokens({
          token: candidate.integration.token,
        });
        if (!token || !chats.has(token)) continue;
        targets.push({ ...candidate, integration: { token } });
      } catch {
        // A row that cannot be decrypted is not a usable target; skip it rather
        // than failing the whole drain.
        continue;
      }
    }
    return targets;
  }

  /**
   * Soft-delete comments by id. Re-applying `snapshotAt` in the delete closes
   * the race between selecting reconciliation candidates and writing them: a
   * row inserted or updated in between no longer matches and is preserved.
   */
  softDeleteCommentsByIds(ids: string[], orgId: string, snapshotAt?: Date) {
    if (!ids.length) {
      return Promise.resolve({ count: 0 });
    }
    return this._socialComment.model.socialComment.updateMany({
      where: {
        id: { in: ids },
        post: { organizationId: orgId, deletedAt: null },
        ...(snapshotAt ? { updatedAt: { lte: snapshotAt } } : {}),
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
        OR: [
          { parentPostId: null },
          {
            integration: {
              is: {
                providerIdentifier: { notIn: PARENT_COMMENT_PROVIDER_IDS },
              },
            },
          },
        ],
        // Never sync disabled, removed, or credential-blocked channels. Their
        // credentials are unavailable or need explicit user repair before polling.
        integration: {
          is: {
            disabled: false,
            deletedAt: null,
            refreshNeeded: false,
            commentsRefreshNeeded: false,
            inBetweenSteps: false,
          },
        },
        // Page by id, not cursor+skip: a failed token refresh during the sweep
        // sets refreshNeeded/inBetweenSteps on a channel, so that channel's
        // posts leave the filter. A cursor anchor that is gone would make
        // skip: 1 drop the next matching post.
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      include: { integration: true },
      take: 50,
      orderBy: { id: 'asc' },
    }).then((posts) => posts.map(decryptPostIntegrationTokens));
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

  updateCommentStatus(
    commentId: string,
    organizationId: string,
    status: string,
    handledById?: string,
  ) {
    // `handled` records who closed the thread and when. Moving back to any other
    // state reopens it, so the audit fields are cleared.
    const data =
      status === 'handled'
        ? {
            status,
            handledAt: new Date(),
            ...(handledById ? { handledById } : {}),
          }
        : { status, handledAt: null, handledById: null };

    return this._socialComment.model.socialComment.update({
      where: { id: commentId, organizationId, deletedAt: null },
      data,
    });
  }

  assignComment(commentId: string, organizationId: string, assigneeId: string | null) {
    return this._socialComment.model.socialComment.update({
      where: { id: commentId, organizationId, deletedAt: null },
      data: { assigneeId },
    });
  }

  // ── Saved replies ──────────────────────────────────────────────────────────

  getSavedReplies(organizationId: string, brandId?: string) {
    // Brand-scoped replies are offered alongside the org-wide ones so switching
    // brands never hides the shared library.
    return this._savedReply.model.inboxSavedReply.findMany({
      where: {
        organizationId,
        deletedAt: null,
        ...(brandId ? { OR: [{ brandId: null }, { brandId }] } : {}),
      },
      orderBy: [{ usageCount: 'desc' }, { createdAt: 'desc' }],
    });
  }

  getSavedReply(id: string, organizationId: string) {
    return this._savedReply.model.inboxSavedReply.findFirst({
      where: { id, organizationId, deletedAt: null },
    });
  }

  createSavedReply(
    organizationId: string,
    createdById: string,
    data: CreateSavedReplyDto,
  ) {
    return this._savedReply.model.inboxSavedReply.create({
      data: {
        organizationId,
        createdById,
        name: data.name,
        content: data.content,
        brandId: data.brandId ?? null,
      },
    });
  }

  updateSavedReply(
    id: string,
    organizationId: string,
    data: UpdateSavedReplyDto,
  ) {
    return this._savedReply.model.inboxSavedReply.update({
      where: { id, organizationId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.content !== undefined ? { content: data.content } : {}),
        ...(data.brandId !== undefined ? { brandId: data.brandId } : {}),
      },
    });
  }

  deleteSavedReply(id: string, organizationId: string) {
    return this._savedReply.model.inboxSavedReply.update({
      where: { id, organizationId },
      data: { deletedAt: new Date() },
    });
  }

  incrementSavedReplyUsage(id: string, organizationId: string) {
    return this._savedReply.model.inboxSavedReply.updateMany({
      where: { id, organizationId, deletedAt: null },
      data: { usageCount: { increment: 1 } },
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
      // Unread means "stored after the user marked the thread read", not
      // "posted on the platform after it". A comment posted before the user
      // marked the thread read but synced afterwards must still be unread —
      // platform timestamps can be older than lastReadAt by the sync lag.
      where.createdAt = { gt: readState.lastReadAt };
    }
    return this._socialComment.model.socialComment.count({ where });
  }

  // ── CommentsActivity extraction (D1): comment-sweep data access ──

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
  getPostsForCommentDigest(orgId: string, cutoff: Date) {
    const commentWhere = {
      createdAt: { gt: cutoff },
      isOwn: false,
      status: 'needs_reply',
      deletedAt: null,
    };
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        socialComments: { some: commentWhere },
      },
      include: {
        socialComments: {
          where: commentWhere,
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        _count: { select: { socialComments: { where: commentWhere } } },
        integration: true,
      },
    });
  }
}
