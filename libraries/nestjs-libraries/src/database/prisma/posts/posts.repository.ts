import { PrismaRepository, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Post as PostBody } from '@postmill-ai/nestjs-libraries/dtos/posts/create.post.dto';
import {
  CreationMethod,
  Post,
  Prisma,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.list.dto';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import utc from 'dayjs/plugin/utc';
import { v4 as uuidv4 } from 'uuid';
import { CreateTagDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.tag.dto';
import { decryptPostIntegrationTokens } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
import { redactSecrets } from '@postmill-ai/provider-kernel';
import type { PostRelease, SocialPublishedPost } from '@postmill-ai/provider-kernel';
import {
  ATTACHED_CAMPAIGN_APPROVAL_RESET,
  campaignAssignmentApprovalReset,
  DETACHED_CAMPAIGN_APPROVAL_RESET,
} from '@postmill-ai/nestjs-libraries/database/prisma/posts/campaign-approval';
import {
  comparePublicPostIds,
  comparePublicPostsKeys,
  decodePublicPostsCursor,
  parseLegacyPublicPostsOffset,
  publicPostsKey,
  PUBLIC_POSTS_LEGACY_CHUNK_SIZE,
  PUBLIC_POSTS_MAX_LIMIT,
  PublicPostsCursor,
} from './public.posts.cursor';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(utc);

// KAN-948: a stale PUBLISHING row that reached the provider, or that predates
// the claim marker, may have been accepted by the provider (the run can die
// between `post-social` and `update-post`). Those rows are never re-queued
// automatically — surface them to an operator. A row that was claimed but never
// attempted is safe to re-queue.
export const STALE_PUBLISHING_REVIEW_MESSAGE =
  'Publish outcome unknown: the publish run ended after claiming this post. Verify the channel before rescheduling.';

// KAN-1084: automatic recovery is age-bounded in both directions. A QUEUE row
// older than the 2-day window is not dispatched automatically (the user may have
// re-posted it by hand already), and a PUBLISHING row past the same window can no
// longer be re-queued safely. Both become retryable ERROR rows instead of staying
// misleadingly nonterminal forever.
export const AGED_OUT_QUEUE_ERROR =
  'This post missed its scheduled time by more than 2 days and was not published automatically. Verify the channel, then retry this post.';

export const AGED_OUT_PUBLISHING_ERROR =
  'Publishing was interrupted and could not be recovered automatically after 2 days. Verify the channel, then retry this post.';

export interface StalePublishingFlag {
  id: string;
  organizationId: string;
  integrationName: string;
}

export interface StalePublishingRecovery {
  reset: number;
  flagged: StalePublishingFlag[];
}

interface OccurrenceStream {
  post: any;
  iterator: Generator<Date>;
  nextDate: Date;
}

function compareOccurrenceStreams(a: OccurrenceStream, b: OccurrenceStream) {
  const diff = a.nextDate.getTime() - b.nextDate.getTime();
  return diff !== 0 ? diff : comparePublicPostIds(a.post.id, b.post.id);
}

// Small binary min-heap ordered by (occurrence publishDate, base post id). It
// merges the per-base-row occurrence streams without expanding whole windows.
class OccurrenceHeap {
  private _items: OccurrenceStream[] = [];

  get size() {
    return this._items.length;
  }

  peek(): OccurrenceStream | undefined {
    return this._items[0];
  }

  push(item: OccurrenceStream) {
    this._items.push(item);
    let index = this._items.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareOccurrenceStreams(this._items[parent], this._items[index]) <= 0) {
        break;
      }
      [this._items[parent], this._items[index]] = [
        this._items[index],
        this._items[parent],
      ];
      index = parent;
    }
  }

  pop(): OccurrenceStream | undefined {
    if (!this._items.length) {
      return undefined;
    }
    const root = this._items[0];
    const last = this._items.pop()!;
    if (this._items.length) {
      this._items[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (
          left < this._items.length &&
          compareOccurrenceStreams(this._items[left], this._items[smallest]) < 0
        ) {
          smallest = left;
        }
        if (
          right < this._items.length &&
          compareOccurrenceStreams(this._items[right], this._items[smallest]) < 0
        ) {
          smallest = right;
        }
        if (smallest === index) {
          break;
        }
        [this._items[index], this._items[smallest]] = [
          this._items[smallest],
          this._items[index],
        ];
        index = smallest;
      }
    }
    return root;
  }
}

// KAN-2598: claim at most this many stale PUBLISHING rows per hourly sweep. A
// large outage backlog is drained across sweeps instead of creating one
// unbounded burst of durable cancel/notification steps. Rows are processed
// oldest-first and leave PUBLISHING as they are handled, so later sweeps
// continue from the remaining backlog without a separate stored cursor.
export const STALE_PUBLISHING_BATCH_SIZE = 50;

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>,
    private _socialComment: PrismaRepository<'socialComment'>,
    private _postCommentRead: PrismaRepository<'postCommentRead'>,
    private _transaction: PrismaTransaction
  ) {}

  private async _enrichWithUnreadComments(posts: any[], userId: string): Promise<void> {
    const postIds = posts.map(p => p.id);
    const unreadMap = new Map<string, number>();

    if (postIds.length > 0) {
      // Compare against when the comment was first stored (`createdAt`), not the
      // platform timestamp: comments posted before the post was marked read but
      // synced afterwards must still show as unread.
      const unreadRows = await this._socialComment.$queryRaw<
        Array<{ post_id: string; unread: number }>
      >`
        SELECT
          sc."postId" AS post_id,
          COUNT(*)::int AS unread
        FROM "SocialComment" sc
        LEFT JOIN "PostCommentRead" pcr
          ON pcr."postId" = sc."postId" AND pcr."userId" = ${userId}
        WHERE
          sc."postId" IN (${Prisma.join(postIds)})
          AND sc."deletedAt" IS NULL
          AND sc."isOwn" = false
          AND (pcr."lastReadAt" IS NULL OR sc."createdAt" > pcr."lastReadAt")
        GROUP BY sc."postId"
      `;

      for (const { post_id, unread } of unreadRows) {
        unreadMap.set(post_id, unread);
      }
    }

    for (const post of posts) {
      (post as any).unreadComments = unreadMap.get(post.id) || 0;
    }
  }

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integrationId: { not: null },
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          // 2.1: restore the 3-hour grace this "three hours" finder implied — only
          // recover posts overdue by >3h, so a run legitimately mid-publish (provider
          // 5xx backoff, slow media upload) at the top of the hour isn't cancelled.
          lt: dayjs.utc().subtract(3, 'hour').toDate(),
        },
        state: 'QUEUE',
        pausedAt: null,
        organization: { pausedAt: null },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
            // 4.13: include the pinned version so the recovery-enqueue path can
            // resolve the exact adapter (and reject a retired one).
            providerVersion: true,
          },
        },
        publishDate: true,
        settings: true,
      },
    });
  }

  getOldPosts(
    orgId: string,
    date: string,
    options?: { take?: number; page?: number }
  ) {
    const take = options?.take && options.take > 0 ? options.take : 100;
    const page = options?.page && options.page > 0 ? options.page : 1;
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs.utc(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      take,
      skip: (page - 1) * take,
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  updateImages(id: string, images: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        image: images,
      },
    });
  }

  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
      },
    });
  }

  private _mapPostPayload(post: any) {
    // Derive a compact media type from the (heavy) image JSON and the per-post
    // heading colour from `settings`, then strip the raw `image`/`settings` so the
    // calendar payload stays lean.
    const { image, settings, campaign, ...rest } = post;
    let color: string | null = null;
    if (settings) {
      try {
        color = JSON.parse(settings)?.color ?? null;
      } catch {
        color = null;
      }
    }
    return {
      ...rest,
      mediaType: this._computeMediaType(image),
      color,
      campaignColor: campaign && !campaign.deletedAt ? campaign.color ?? null : null,
      thumb: this._computeThumb(image),
    };
  }

  // Lazily yield one base post's occurrences in the window starting from the
  // SQL-computed first occurrence (already after the keyset cursor).
  private *_iterPostOccurrences(
    post: any,
    firstOccurrence: Date,
    endDate: Date
  ): Generator<Date> {
    const end = dayjs.utc(endDate);
    let current = dayjs.utc(firstOccurrence);
    const interval = post.intervalInDays;
    const recurring =
      interval != null && Number.isInteger(interval) && interval > 0;

    if (!recurring) {
      if (!current.isAfter(end)) {
        yield current.toDate();
      }
      return;
    }

    while (!current.isAfter(end)) {
      yield current.toDate();
      current = current.add(interval, 'days');
    }
  }

  private _sqlUtcTimestamp(date: Date): string {
    return date.toISOString().replace('T', ' ').replace(/Z$/, '');
  }

  private _parseOccurrenceDate(value: Date | string): Date {
    if (value instanceof Date) return value;
    const iso = value.includes('T') ? value : value.replace(' ', 'T');
    return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
  }

  /**
   * Return at most `take` base posts that can contribute an occurrence in the
   * requested window, ordered by their *first occurrence* key rather than the
   * base row's publishDate. That lets the heap fetch only rows whose next
   * occurrence can reach the requested page + lookahead, even when thousands
   * of old recurring series exist.
   *
   * Non-recurring rows must fall inside [lowerDate, endDate]. Recurring rows
   * use SQL date arithmetic to advance their publishDate to the first
   * occurrence at/after lowerDate; a same-timestamp cursor tie advances a
   * recurring row by one interval (or excludes a non-recurring row) so the
   * result key is strictly after the cursor. All id ordering uses COLLATE "C"
   * to match the JS code-point comparator and avoid database-collation drift.
   */
  private _queryPublicPostCandidates(
    orgId: string,
    lowerDate: Date,
    endDate: Date,
    cursor: PublicPostsCursor | null,
    afterFirstKey: PublicPostsCursor | null,
    take: number
  ): Promise<Array<{ id: string; firstOccurrence: Date | string }>> {
    const lowerSql = this._sqlUtcTimestamp(lowerDate);
    const endSql = this._sqlUtcTimestamp(endDate);
    const cursorDateSql = cursor
      ? this._sqlUtcTimestamp(new Date(cursor.publishDateMs))
      : null;
    const cursorId = cursor?.id ?? null;
    const afterDateSql = afterFirstKey
      ? this._sqlUtcTimestamp(new Date(afterFirstKey.publishDateMs))
      : null;
    const afterId = afterFirstKey?.id ?? null;

    return this._post.$queryRaw<
      Array<{ id: string; firstOccurrence: Date | string }>
    >`
      WITH base AS (
        SELECT
          p."id",
          p."publishDate",
          p."intervalInDays",
          CASE
            WHEN p."intervalInDays" IS NOT NULL AND p."intervalInDays" > 0 THEN
              p."publishDate" + make_interval(
                days => (
                  CASE
                    WHEN ${lowerSql}::timestamp <= p."publishDate" THEN 0
                    ELSE (
                      (
                        ROUND(EXTRACT(EPOCH FROM (${lowerSql}::timestamp - p."publishDate")) * 1000)::bigint
                        + (p."intervalInDays"::bigint * 86400000) - 1
                      ) / (p."intervalInDays"::bigint * 86400000)
                    )::int * p."intervalInDays"
                  END
                )
              )
            ELSE p."publishDate"
          END AS "nextOccurrence"
        FROM "Post" p
        INNER JOIN "Integration" i ON i."id" = p."integrationId"
        WHERE p."deletedAt" IS NULL
          AND p."parentPostId" IS NULL
          AND p."organizationId" = ${orgId}
          AND p."publishDate" IS NOT NULL
          AND i."deletedAt" IS NULL
          AND i."organizationId" = ${orgId}
          AND p."publishDate" <= ${endSql}::timestamp
          AND (
            (p."intervalInDays" IS NOT NULL AND p."intervalInDays" > 0)
            OR p."publishDate" >= ${lowerSql}::timestamp
          )
      ),
      resolved AS (
        SELECT
          b."id",
          CASE
            WHEN ${cursorDateSql}::timestamp IS NOT NULL
              AND b."intervalInDays" IS NOT NULL AND b."intervalInDays" > 0
              AND b."nextOccurrence" = ${cursorDateSql}::timestamp
              AND (b."id" COLLATE "C") <= (${cursorId}::text COLLATE "C")
            THEN b."nextOccurrence" + make_interval(days => b."intervalInDays")
            ELSE b."nextOccurrence"
          END AS "firstOccurrence"
        FROM base b
      )
      SELECT r."id", r."firstOccurrence"
      FROM resolved r
      WHERE r."firstOccurrence" <= ${endSql}::timestamp
        AND (
          ${cursorDateSql}::timestamp IS NULL
          OR r."firstOccurrence" > ${cursorDateSql}::timestamp
          OR (
            r."firstOccurrence" = ${cursorDateSql}::timestamp
            AND (r."id" COLLATE "C") > (${cursorId}::text COLLATE "C")
          )
        )
        AND (
          ${afterDateSql}::timestamp IS NULL
          OR r."firstOccurrence" > ${afterDateSql}::timestamp
          OR (
            r."firstOccurrence" = ${afterDateSql}::timestamp
            AND (r."id" COLLATE "C") > (${afterId}::text COLLATE "C")
          )
        )
      ORDER BY r."firstOccurrence" ASC, (r."id" COLLATE "C") ASC
      LIMIT ${take}
    `;
  }

  /**
   * Bounded public listing: walks base rows in first-occurrence keyset chunks
   * and merges their recurrence occurrences lazily via a min-heap. The SQL
   * query filters old recurring series to ones whose next occurrence at/after
   * the cursor is inside the window and orders by that occurrence, so app work
   * is bounded to the requested page + one lookahead entry.
   */
  private async _getPublicPostsPage(
    orgId: string,
    query: GetPostsDto,
    startDate: Date,
    endDate: Date,
    postSelect: Prisma.PostSelect
  ): Promise<any[]> {
    const limit = Math.min(
      Math.max(1, query.limit ?? PUBLIC_POSTS_MAX_LIMIT),
      PUBLIC_POSTS_MAX_LIMIT
    );
    const rawCursor = query.cursor as string | number | null | undefined;
    const rawNextCursor = query.nextCursor;
    let afterCursor: PublicPostsCursor | null = null;
    let legacyOffset = 0;
    if (rawNextCursor != null) {
      afterCursor = decodePublicPostsCursor(String(rawNextCursor));
    } else if (rawCursor != null) {
      const offset = parseLegacyPublicPostsOffset(rawCursor);
      if (offset != null) {
        legacyOffset = offset;
      } else {
        afterCursor = decodePublicPostsCursor(String(rawCursor));
      }
    }

    const lowerDate = afterCursor
      ? new Date(Math.max(startDate.getTime(), afterCursor.publishDateMs))
      : startDate;

    // Legacy numeric offsets discard entries one at a time; fetch them in
    // larger fixed chunks so a deep offset cannot trigger one query per row.
    const chunkSize =
      legacyOffset > 0
        ? Math.max(limit + 1, PUBLIC_POSTS_LEGACY_CHUNK_SIZE)
        : limit + 1;
    const needed = limit + 1;
    const heap = new OccurrenceHeap();
    const results: any[] = [];
    let lastFetchedKey: PublicPostsCursor | null = null;
    let exhausted = false;
    let skipRemaining = legacyOffset;

    while (results.length < needed) {
      // Only emit the heap minimum once the last fetched base row's first
      // occurrence key is at/after it: every occurrence from an un-fetched
      // row has a key >= that row's first occurrence, so nothing can precede
      // the heap minimum.
      while (!exhausted) {
        const min = heap.peek();
        if (
          min &&
          lastFetchedKey &&
          comparePublicPostsKeys(
            publicPostsKey({ publishDate: min.nextDate, id: min.post.id }),
            lastFetchedKey
          ) <= 0
        ) {
          break;
        }

        const candidates = await this._queryPublicPostCandidates(
          orgId,
          lowerDate,
          endDate,
          afterCursor,
          lastFetchedKey,
          chunkSize
        );
        if (!candidates.length) {
          exhausted = true;
          break;
        }

        const ids = candidates.map((candidate) => candidate.id);
        const posts = await this._post.model.post.findMany({
          where: {
            id: { in: ids },
            organizationId: orgId,
            deletedAt: null,
            parentPostId: null,
          },
          select: postSelect,
        });
        const byId = new Map(posts.map((post) => [post.id, post]));

        for (const candidate of candidates) {
          const post = byId.get(candidate.id);
          if (!post) continue;
          const firstOccurrence = this._parseOccurrenceDate(
            candidate.firstOccurrence
          );
          const iterator = this._iterPostOccurrences(
            post,
            firstOccurrence,
            endDate
          );
          const first = iterator.next();
          if (!first.done) {
            heap.push({ post, iterator, nextDate: first.value });
          }
        }

        const lastCandidate = candidates[candidates.length - 1];
        lastFetchedKey = publicPostsKey({
          publishDate: this._parseOccurrenceDate(
            lastCandidate.firstOccurrence
          ),
          id: lastCandidate.id,
        });
        if (candidates.length < chunkSize) {
          exhausted = true;
        }
      }

      const stream = heap.pop();
      if (!stream) {
        break;
      }
      const item = {
        ...stream.post,
        publishDate: stream.nextDate,
        actualDate: stream.post.publishDate,
      };
      const next = stream.iterator.next();
      if (!next.done) {
        heap.push({ ...stream, nextDate: next.value });
      }
      if (skipRemaining > 0) {
        skipRemaining -= 1;
        continue;
      }
      results.push(item);
    }

    return results;
  }

  async getPosts(
    orgId: string,
    query: GetPostsDto,
    userId?: string,
    options: { complete?: boolean } = {},
  ) {
    // Use the provided start and end dates directly
    const startDate = dayjs.utc(query.startDate).toDate();
    // 4.3b: clamp the window server-side to ~92 days. A caller-supplied multi-year
    // range multiplied by a small `intervalInDays` in the expansion loop below would
    // otherwise generate an unbounded number of synthetic posts (DoS).
    const MAX_WINDOW_DAYS = 92;
    const requestedEnd = dayjs.utc(query.endDate);
    const maxEnd = dayjs.utc(startDate).add(MAX_WINDOW_DAYS, 'day');
    const endDate = (requestedEnd.isAfter(maxEnd) ? maxEnd : requestedEnd).toDate();

    const postSelect = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      releaseId: true,
      state: true,
      error: true,
      pausedAt: true,
      intervalInDays: true,
      group: true,
      creationMethod: true,
      campaignId: true,
      campaign: { select: { color: true, deletedAt: true } },
      approvalStatus: true,
      image: true,
      settings: true,
      lastViews: true,
      lastLikes: true,
      lastComments: true,
      commentCount: true,
      tags: {
        select: {
          tag: true,
        },
      },
      integration: {
        select: {
          id: true,
          providerIdentifier: true,
          providerConfigId: true,
          refreshNeeded: true,
          name: true,
          picture: true,
          // Channel handle — the calendar's mini-post cards render it as @handle.
          profile: true,
        },
      },
    } satisfies Prisma.PostSelect;

    if (options.complete) {
      const page = await this._getPublicPostsPage(
        orgId,
        query,
        startDate,
        endDate,
        postSelect
      );
      if (userId) {
        await this._enrichWithUnreadComments(page, userId);
      }
      return page.map((post) => this._mapPostPayload(post));
    }

    const list = await this._post.model.post.findMany({
      where: {
        AND: [
          {
            OR: [
              {
                organizationId: orgId,
              },
            ],
          },
          {
            OR: [
              {
                publishDate: {
                  gte: startDate,
                  lte: endDate,
                },
              },
              {
                intervalInDays: {
                  not: null,
                },
              },
            ],
          },
          { publishDate: { not: null } },
          {
            OR: [
              {
                integration: {
                  deletedAt: null,
                  organizationId: orgId,
                },
              },
              { state: State.DRAFT, integration: null },
            ],
          },
        ],
        deletedAt: null,
        parentPostId: null,
      },
      take: 1000,
      select: postSelect,
    });

    const posts = list.reduce((all, post) => {
      if (post.intervalInDays == null) {
        return [...all, post];
      }

      if (!Number.isInteger(post.intervalInDays) || post.intervalInDays <= 0) {
        const publishDate = dayjs.utc(post.publishDate);
        return publishDate.isSameOrAfter(startDate) && !publishDate.isAfter(endDate)
          ? [...all, post]
          : all;
      }

      const addMorePosts = [];
      const firstDate = dayjs.utc(post.publishDate);
      const daysToStart = dayjs.utc(startDate).diff(firstDate, 'day', true);
      const firstOffset = Math.max(
        0,
        Math.ceil(daysToStart / post.intervalInDays)
      );
      let startingDate = firstDate.add(
        firstOffset * post.intervalInDays,
        'days'
      );
      while (dayjs.utc(endDate).isSameOrAfter(startingDate)) {
        addMorePosts.push({
          ...post,
          publishDate: startingDate.toDate(),
          actualDate: post.publishDate,
        });

        startingDate = startingDate.add(post.intervalInDays, 'days');
      }

      return [...all, ...addMorePosts];
    }, [] as any[]);

    if (userId) {
      await this._enrichWithUnreadComments(posts, userId);
    }

    return posts.map((post) => this._mapPostPayload(post));
  }

  async getUndatedDrafts(orgId: string) {
    const drafts = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.DRAFT,
        publishDate: null,
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        content: true,
        publishDate: true,
        state: true,
        group: true,
        intervalInDays: true,
        campaignId: true,
        approvalStatus: true,
        creationMethod: true,
        image: true,
        tags: { select: { tag: true } },
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            profile: true,
          },
        },
      },
    });

    return drafts.map(({ image, ...draft }) => ({
      ...draft,
      mediaType: this._computeMediaType(image),
    }));
  }

  // Lean media preview for the calendar cards: first media item's path plus the
  // total media count. Never returns the full `image` JSON.
  private _computeThumb(
    imageJson?: string | null
  ): { path: string; count: number } | null {
    if (!imageJson) return null;
    try {
      const arr = JSON.parse(imageJson);
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const first = arr.find(
        (m: any) => typeof m?.path === 'string' && m.path.length > 0
      );
      if (!first) return null;
      return {
        path: isVideoPath(first.path) || !first.thumbnail
          ? first.path
          : first.thumbnail,
        count: arr.length,
      };
    } catch {
      return null;
    }
  }

  private _computeMediaType(imageJson?: string | null): 'none' | 'image' | 'video' {
    if (!imageJson) return 'none';
    try {
      const arr = JSON.parse(imageJson);
      if (!Array.isArray(arr) || arr.length === 0) return 'none';
      const isVideo = (m: any) =>
        typeof m?.path === 'string' && isVideoPath(m.path);
      return arr.some(isVideo) ? 'video' : 'image';
    } catch {
      return 'none';
    }
  }

  // Sets the heading colour on every post in a group (stored in `settings` JSON).
  // A null/empty colour clears the post-specific override.
  async setGroupColor(orgId: string, group: string, color: string | null) {
    const posts = await this._post.model.post.findMany({
      where: { organizationId: orgId, group, deletedAt: null },
      select: { id: true, settings: true },
    });
    // 4.3f: batch the per-post updates into a single transaction instead of N awaited
    // round-trips.
    const updates = posts.map((post) => {
      let settings: any = {};
      try {
        settings = post.settings ? JSON.parse(post.settings) : {};
      } catch {
        settings = {};
      }
      if (color) settings.color = color;
      else delete settings.color;
      return this._post.model.post.update({
        where: { id: post.id, organizationId: orgId },
        data: { settings: JSON.stringify(settings) },
      });
    });
    if (updates.length) {
      await this._transaction.model.$transaction(updates);
    }
    return { color: color || null };
  }

  async getPostsList(orgId: string, query: GetPostsListDto, userId?: string) {
    const page = query.page || 0;
    const limit = query.limit || 20;
    const skip = page * limit;

    const stateFilter = query.state || 'all';
    const stateAndDate =
      stateFilter === 'scheduled'
        ? {
            state: State.QUEUE,
          }
        : stateFilter === 'draft'
        ? { state: State.DRAFT }
        : stateFilter === 'published'
        ? { state: State.PUBLISHED }
        : {
            state: {
              in: [State.QUEUE, State.DRAFT, State.PUBLISHED, State.ERROR],
            },
          };

    // Only the scheduled view is upcoming; draft, published and all-states
    // lists include past rows, so show the newest first.
    const orderDirection: 'asc' | 'desc' =
      stateFilter === 'scheduled' ? 'asc' : 'desc';

    const where = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      ...stateAndDate,
      // Only scheduled work is upcoming. Drafts, published posts and the
      // all-states view remain visible after their date passes.
      ...(stateFilter === 'scheduled'
        ? { publishDate: { gte: dayjs.utc().toDate() } }
        : {}),
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      intervalInDays: null as number | null,

      ...(stateFilter === 'draft'
        ? {
            OR: [
              { integration: null },
              {
                integration: {
                  deletedAt: null as any,
                  organizationId: orgId,
                },
              },
            ],
          }
        : {
            integration: {
              deletedAt: null as any,
              organizationId: orgId,
            },
          }),
    };

    const [posts, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          publishDate: orderDirection,
        },
        select: {
          id: true,
          content: true,
          publishDate: true,
          releaseURL: true,
          releaseId: true,
          state: true,
          intervalInDays: true,
          group: true,
          creationMethod: true,
          lastViews: true,
          lastLikes: true,
          lastComments: true,
          commentCount: true,
          tags: {
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
              // Channel handle — the list view renders the same mini-post cards.
              profile: true,
            },
          },
        },
      }),
      this._post.model.post.count({ where }),
    ]);

    if (userId) {
      await this._enrichWithUnreadComments(posts, userId);
    }

    return {
      posts,
      total,
      page,
      limit,
      hasMore: skip + posts.length < total,
    };
  }

  async deletePost(orgId: string, group: string) {
    // Collect ALL parent (channel-root) post ids BEFORE the soft-delete: every
    // parent has its own pending Inngest publish run (one post/publish per
    // channel), and post/cancel matches a single postId — the caller needs the
    // full list to cancel the whole group.
    const posts = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        group,
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });

    const { count } = await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return { count, post: posts[0] ?? null, posts };
  }

  /**
   * Soft-delete every active group for a channel in a single statement and
   * return all parent (channel-root) post ids so the caller can cancel their
   * pending publish runs. Parent ids are read before the soft-delete, matching
   * deletePost's ordering.
   */
  async deletePostsForGroups(orgId: string, groups: string[]) {
    if (!groups.length) {
      return { count: 0, posts: [] as Array<{ id: string }> };
    }

    const posts = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        group: { in: groups },
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });

    const { count } = await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group: { in: groups },
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return { count, posts };
  }

  /**
   * Hard-delete imported snapshots in a group. Imported rows hold content and
   * media URLs obtained from the platform, so legal data-deletion requests must
   * remove them instead of soft-deleting them (which would keep the payload).
   *
   * Dependents without an `onDelete: Cascade` relation are removed first so the
   * post rows can be deleted; comments/analytics/comment-reads cascade.
   */
  async deleteImportedPostsByGroup(orgId: string, group: string) {
    return this._transaction.model.$transaction(async (tx) => {
      const posts = await tx.post.findMany({
        where: {
          organizationId: orgId,
          group,
          creationMethod: CreationMethod.IMPORT,
        },
        select: { id: true },
      });
      const ids = posts.map((post) => post.id);
      if (!ids.length) {
        return { count: 0, ids };
      }

      await tx.comments.deleteMany({ where: { postId: { in: ids } } });
      await tx.errors.deleteMany({ where: { postId: { in: ids } } });
      await tx.tagsPosts.deleteMany({ where: { postId: { in: ids } } });
      const { count } = await tx.post.deleteMany({ where: { id: { in: ids } } });
      return { count, ids };
    });
  }

  // Publish-time delete guard: cheap deletedAt re-read by primary key. A group
  // delete landing after the atomic publish claim (state PUBLISHING) is
  // otherwise never re-checked before postSocial/postComment publish.
  async isDeleted(id: string): Promise<boolean> {
    const post = await this._post.model.post.findUnique({
      where: { id },
      select: { deletedAt: true },
    });
    return !post || !!post.deletedAt;
  }

  // No pagination/cap here on purpose: the `where: { group }` already bounds this to a single
  // group's posts, which feeds arrangePostsByGroup() to reconstruct the parent/child thread tree.
  // A page cap would silently truncate that tree. The unbounded per-org scan that D3 bounds is
  // getOldPosts (above), not this group-scoped read.
  getPostsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        organizationId: orgId,
        deletedAt: null,
      },
      include: {
        integration: true,
        analyticsSnapshots: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
        tags: {
          select: {
            tag: true,
          },
        },
      },
    }).then((posts) => posts.map(decryptPostIntegrationTokens));
  }

  // Lightweight guard read for channel cleanup: one query returns the distinct
  // (group, creationMethod) pairs for active posts in the given groups, without
  // loading full post rows or decrypting integration tokens.
  getGroupCreationMethods(orgId: string, groups: string[]) {
    if (!groups.length) {
      return Promise.resolve(
        [] as Array<{ group: string; creationMethod: CreationMethod }>
      );
    }

    return this._post.model.post.groupBy({
      by: ['group', 'creationMethod'],
      where: {
        organizationId: orgId,
        group: { in: groups },
        deletedAt: null,
      },
    });
  }

  getPostsByGroupIncludingDeleted(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        organizationId: orgId,
      },
      include: {
        integration: true,
      },
      orderBy: { createdAt: 'asc' },
    }).then((posts) => posts.map(decryptPostIntegrationTokens));
  }

  async getPost(
    id: string,
    organizationId: string,
    includeIntegration = false,
    isFirst?: boolean
  ) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        organizationId,
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
              integration: true,
              analyticsSnapshots: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { createdAt: true },
              },
              tags: {
                select: {
                  tag: true,
                },
              },
            }
          : {}),
        childrenPost: true,
      },
    });
    return decryptPostIntegrationTokens(post);
  }

  updatePost(
    id: string,
    postId: string,
    releaseURL: string,
    orgId: string,
    settings?: Record<string, any>,
    additionalReleases?: PostRelease[]
  ) {
    return this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators — always
        // scope the write so a mis-threaded id can't touch another org's row.
        organizationId: orgId,
      },
      data: {
        state: 'PUBLISHED',
        releaseURL,
        releaseId: postId,
        ...(settings !== undefined ? { settings: JSON.stringify(settings) } : {}),
        additionalReleases: additionalReleases?.length
          ? (additionalReleases.map((release) => ({
              postId: release.postId,
              releaseURL: release.releaseURL ?? null,
            })) as Prisma.InputJsonValue)
          : Prisma.DbNull,
      },
    });
  }

  updatePostSettings(id: string, settings: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators.
        organizationId: orgId,
      },
      data: { settings },
    });
  }

  /**
   * Persist a partial fan-out publish result (some platform targets already
   * accepted) without flipping the row to PUBLISHED. The row stays in its
   * current/ERROR state until every target succeeds, while the stored ids and
   * links are retained so a retry can merge them instead of duplicating work.
   */
  savePartialPost(id: string, releaseId: string, releaseURL: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators.
        organizationId: orgId,
      },
      data: {
        ...(releaseId ? { releaseId } : {}),
        ...(releaseURL ? { releaseURL } : {}),
      },
    });
  }

  async updateReleaseId(id: string, orgId: string, releaseId: string) {
    try {
      return await this._post.model.post.update({
        where: {
          id,
          organizationId: orgId,
          releaseId: 'missing',
        },
        data: {
          releaseId: String(releaseId),
        },
      });
    } catch (err: any) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new BadRequestException(
          'This platform post is already linked to another post'
        );
      }
      throw err;
    }
  }

  getFutureQueuedPosts(orgId: string, after: Date) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: 'QUEUE',
        pausedAt: null,
        publishDate: { gt: after },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        state: true,
        pausedAt: true,
        intervalInDays: true,
        integrationId: true,
        integration: {
          select: {
            name: true,
            picture: true,
            providerIdentifier: true,
            providerVersion: true,
          },
        },
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  getHeldPosts(orgId: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        pausedAt: { not: null },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        state: true,
        pausedAt: true,
        intervalInDays: true,
        integrationId: true,
        integration: {
          select: {
            name: true,
            picture: true,
            providerIdentifier: true,
            providerVersion: true,
          },
        },
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  getRecurringPublishedPosts(orgId: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: 'PUBLISHED',
        // KAN-635: legacy rows may hold zero or negative intervals; only a
        // positive interval is a recurring series.
        intervalInDays: { gt: 0 },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        publishDate: true,
        intervalInDays: true,
        integrationId: true,
        integration: {
          select: { providerIdentifier: true, providerVersion: true },
        },
      },
    });
  }

  async markMissedQueuedPosts(orgId: string, before: Date, pausedAt: Date) {
    const { count } = await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        state: 'QUEUE',
        pausedAt: null,
        publishDate: { lte: before },
        deletedAt: null,
        parentPostId: null,
      },
      data: { pausedAt },
    });
    return count;
  }

  async markPostPaused(id: string, orgId: string, pausedAt: Date) {
    const { count } = await this._post.model.post.updateMany({
      where: { id, organizationId: orgId, pausedAt: null, deletedAt: null },
      data: { pausedAt },
    });
    return count;
  }

  // 0.7: atomic publish state-claim. Flips exactly one QUEUE post to PUBLISHING and
  // returns the affected row count — the worker aborts the run when count === 0 so a
  // recovery enqueue racing a live run (or a "post now" during sleep) can't double-post.
  // D2: org-scoped so a leaked id cannot claim another tenant's post.
  // KAN-948: the claim and its durable marker are one atomic write. A recovery
  // sweep that later finds this row stale can tell it was at least claimed and
  // refuses to put it back on the automatic publish path. `publishAttemptedAt`
  // is cleared so an attempt stamp from an earlier cycle cannot carry over.
  async claimForPublish(
    id: string,
    orgId: string,
    runId?: string
  ): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: {
        id,
        organizationId: orgId,
        organization: { pausedAt: null },
        state: 'QUEUE',
        pausedAt: null,
        deletedAt: null,
        publishDate: { not: null },
        integrationId: { not: null },
      },
      data: {
        state: 'PUBLISHING',
        publishClaimedAt: new Date(),
        publishAttemptedAt: null,
        ...(runId ? { publishRunId: runId } : {}),
      },
    });
    return count;
  }

  // KAN-2817: a follow-up thread child is claimed by the run that has just
  // published (or seeded) its parent. Children can legitimately be DRAFT (a
  // draft thread whose root was scheduled through changePostStatus) or ERROR
  // (a root failed and its children were aged out, then the root was retried).
  // The root and retried child still use the strict QUEUE-only claim above;
  // this child-only claim accepts all three pre-publish states. PUBLISHING is
  // excluded so another run (or stale recovery) keeps ownership, and
  // PUBLISHED is excluded so recurring reposts keep their zero-row rule.
  async claimChildForPublish(
    id: string,
    orgId: string,
    runId?: string
  ): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: {
        id,
        organizationId: orgId,
        organization: { pausedAt: null },
        parentPostId: { not: null },
        state: { in: [State.QUEUE, State.DRAFT, State.ERROR] },
        pausedAt: null,
        deletedAt: null,
        publishDate: { not: null },
        integrationId: { not: null },
      },
      data: {
        state: 'PUBLISHING',
        publishClaimedAt: new Date(),
        publishAttemptedAt: null,
        ...(runId ? { publishRunId: runId } : {}),
      },
    });
    return count;
  }

  // KAN-948: stamp the row immediately before the provider call. The stamp has
  // to happen at the attempt, not at the claim: a run can die during
  // `get-posts-list`, a pause check or a token refresh without ever reaching the
  // provider, and that row is safe to re-queue.
  async markPublishAttempt(id: string, orgId: string): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: { id, organizationId: orgId, state: 'PUBLISHING' },
      data: { publishAttemptedAt: new Date() },
    });
    return count;
  }

  async claimForRepeat(
    id: string,
    orgId: string,
    repeatGeneration: number,
    occurrenceDate: Date
  ): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: {
        id,
        organizationId: orgId,
        organization: { pausedAt: null },
        state: 'PUBLISHED',
        intervalInDays: { not: null },
        repeatGeneration,
        deletedAt: null,
        OR: [
          { lastRepeatOccurrence: null },
          { lastRepeatOccurrence: { lt: occurrenceDate } },
        ],
      },
      data: { lastRepeatOccurrence: occurrenceDate },
    });
    return count;
  }

  startRepeatGeneration(id: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        state: 'PUBLISHED',
        intervalInDays: { not: null },
        deletedAt: null,
      },
      data: { repeatGeneration: { increment: 1 }, lastRepeatOccurrence: null },
      select: { repeatGeneration: true },
    });
  }

  // KAN-442: live claim re-read for resume redispatch. A post due right at
  // resume may be claimed (QUEUE -> PUBLISHING) by its original run between the
  // pause transition and the resume redispatch; the redispatch must leave it to
  // that run instead of cancelling it and marking it "Already posted".
  getPublishState(id: string, orgId: string) {
    return this._post.model.post.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      select: { state: true, pausedAt: true },
    });
  }

  // KAN-1084: QUEUE rows older than the finder's 2-day window are not recovered
  // automatically. Surface them as a retryable failure so the user (who may have
  // re-posted by hand already) decides whether to publish; never dispatch an
  // unexpected months-old post on the first sweep after an outage or upgrade.
  //
  // KAN-2776: thread children (`parentPostId` set) need the same treatment as
  // roots — the finder only dispatches root rows, so a stranded QUEUE child can
  // never be published automatically — but their stored `publishDate` is the
  // shared root schedule, not their actual due time. The root run waits each
  // child's `delay` sequentially, so a long thread's later children can still be
  // legitimately scheduled more than 2 days after the root date. Only age out a
  // child once its own scheduled due time (the freshest publish date along its
  // ancestor chain — the shared root date, or a retried child/ancestor's fresh
  // publish date — plus the cumulative delays from there through the child) is
  // more than 2 days overdue, and never while an ancestor is actively
  // publishing under a fresh claim.
  async flagAgedOutQueueAsError(): Promise<number> {
    const cutoff = dayjs.utc().subtract(2, 'day').toDate();
    const queuedWhere = {
      state: 'QUEUE' as const,
      deletedAt: null,
      integrationId: { not: null },
      pausedAt: null,
      organization: { pausedAt: null },
    };

    // Roots keep the original age window: their publishDate is their schedule.
    const { count: rootCount } = await this._post.model.post.updateMany({
      where: {
        ...queuedWhere,
        parentPostId: null,
        publishDate: { lt: cutoff },
      },
      data: {
        state: 'ERROR',
        error: AGED_OUT_QUEUE_ERROR,
      },
    });

    const candidates = await this._post.model.post.findMany({
      where: {
        ...queuedWhere,
        parentPostId: { not: null },
        publishDate: { lt: cutoff },
      },
      select: {
        id: true,
        parentPostId: true,
        publishDate: true,
        delay: true,
        group: true,
        organizationId: true,
      },
    });

    if (!candidates.length) {
      return rootCount;
    }

    const groups = Array.from(
      new Set(candidates.map((post: any) => post.group).filter(Boolean))
    );
    const threadRows = groups.length
      ? await this._post.model.post.findMany({
          where: { group: { in: groups }, deletedAt: null },
          select: {
            id: true,
            parentPostId: true,
            publishDate: true,
            delay: true,
            state: true,
            updatedAt: true,
            group: true,
            organizationId: true,
          },
        })
      : [];
    const postsById = new Map<string, any>();
    for (const row of threadRows) {
      postsById.set(row.id, row);
    }
    // Always use the freshest candidate snapshot if the group query omitted a
    // row (for example a mock/partial query), so the child itself is present.
    for (const row of candidates) {
      if (!postsById.has(row.id)) {
        postsById.set(row.id, row);
      }
    }

    const now = dayjs.utc();
    const clampDelayMinutes = (value: unknown) => {
      const minutes = Number(value ?? 0);
      return Number.isFinite(minutes)
        ? Math.min(1440, Math.max(0, minutes))
        : 0;
    };
    const flagChildIds: string[] = [];

    for (const child of candidates) {
      if (!child.publishDate) {
        continue;
      }
      const childPublishDate = dayjs.utc(child.publishDate);
      let dueDate = childPublishDate.add(
        clampDelayMinutes(child.delay),
        'minute'
      );

      // Walk the thread chain up to its root to derive the child's actual
      // scheduled due time. The root's `delay` is ignored by the publisher
      // (only follow-ups sleep), and each subsequent item waits its own delay.
      const chain: any[] = [];
      const seen = new Set<string>();
      let current: any = child;
      let root: any = null;
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        chain.unshift(current);
        if (!current.parentPostId) {
          root = current;
          break;
        }
        const parent = postsById.get(current.parentPostId);
        if (!parent) {
          break;
        }
        current = parent;
      }

      if (root?.publishDate) {
        // An ancestor (root or retried child) currently publishing with a fresh
        // claim is alive; its later children are about to be scheduled/waited
        // for by that run, even if the shared root publishDate is old (for
        // example a recovered/post-now run or a resumed retry).
        const hasActivePublishingAncestor = chain.some(
          (ancestor: any) =>
            ancestor.state === 'PUBLISHING' &&
            ancestor.updatedAt &&
            dayjs.utc(ancestor.updatedAt).isAfter(now.subtract(3, 'hour'))
        );
        if (hasActivePublishingAncestor) {
          continue;
        }

        // The live schedule starts from the freshest publishDate along the
        // ancestor chain: normally the shared root publishDate, but a retried
        // child/ancestor has its own fresh publishDate set by retryPost and its
        // resumed run waits its delay (then every later child's delay) from
        // there. Ignore the root's own delay (only follow-ups sleep), and count
        // the delay of the fresh node itself when it is a follow-up.
        let baseIndex = 0;
        let baseDate = dayjs.utc(chain[0].publishDate);
        for (let index = 1; index < chain.length; index++) {
          const candidateDate = chain[index]?.publishDate;
          if (candidateDate && dayjs.utc(candidateDate).isAfter(baseDate)) {
            baseIndex = index;
            baseDate = dayjs.utc(candidateDate);
          }
        }
        let cumulativeDelay = 0;
        for (
          let index = baseIndex === 0 ? 1 : baseIndex;
          index < chain.length;
          index++
        ) {
          cumulativeDelay += clampDelayMinutes(chain[index]?.delay);
        }
        dueDate = baseDate.add(cumulativeDelay, 'minute');
      }

      if (dueDate.isBefore(dayjs.utc(cutoff))) {
        flagChildIds.push(child.id);
      }
    }

    if (!flagChildIds.length) {
      return rootCount;
    }

    const { count: childCount } = await this._post.model.post.updateMany({
      where: {
        ...queuedWhere,
        parentPostId: { not: null },
        id: { in: flagChildIds },
        // Re-check the age predicate so a child retried/rescheduled between
        // the read and this write is not flipped to ERROR.
        publishDate: { lt: cutoff },
      },
      data: {
        state: 'ERROR',
        error: AGED_OUT_QUEUE_ERROR,
      },
    });

    return rootCount + childCount;
  }

  // KAN-1084: older PUBLISHING rows fall outside recoverStalePublishing's 2-day
  // floor. They may already have been accepted by the provider, so putting them
  // back on the automatic publish path would risk a double post. Mark them ERROR
  // with an actionable message so they stop being misleadingly nonterminal and
  // the normal Retry path (ERROR only) can reschedule them.
  //
  // Staleness is also measured from updatedAt, not only publishDate: the finder
  // dispatches an overdue row with `postNow: true`, and the claim flips it to
  // PUBLISHING without changing publishDate. A recovered run can queue behind
  // per-organization concurrency for a while, so publishDate alone would flag a
  // live run at the next sweep. `updatedAt` is bumped by the claim and by every
  // later write, so only rows untouched for the same 3-hour grace the recovery
  // uses are treated as orphaned.
  async flagAgedOutPublishingAsError(): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: {
        state: 'PUBLISHING',
        deletedAt: null,
        integrationId: { not: null },
        pausedAt: null,
        organization: { pausedAt: null },
        publishDate: {
          lt: dayjs.utc().subtract(2, 'day').toDate(),
        },
        updatedAt: {
          lt: dayjs.utc().subtract(3, 'hour').toDate(),
        },
      },
      data: {
        state: 'ERROR',
        error: AGED_OUT_PUBLISHING_ERROR,
      },
    });
    return count;
  }

  // 0.7 follow-up: recover posts orphaned in PUBLISHING by a terminal Inngest run
  // loss *after* the atomic claim (the claim moves QUEUE -> PUBLISHING, but if the
  // run then dies unrecoverably the row is stuck: the missing-post finder only
  // matches QUEUE).
  //
  // KAN-948: neither the atomic claim nor a release id is proof the current run
  // never published. A run can publish, then lose both `update-post` and
  // `mark-error` (e.g. a long DB outage), leaving the row PUBLISHING with a stale
  // release id from an earlier cycle. Re-queueing that row republishes it.
  //
  // For claimed rows staleness is measured from the claim, not `publishDate`:
  // a recovery-enqueued run already has an old `publishDate`, and using it would
  // flag every live run at the next hourly sweep. Rows with no claim marker
  // (claimed by pre-deploy pods) keep the old `publishDate` clock, so a run that
  // is still in flight during a rolling deploy is not failed and cancelled. The
  // 2-day `publishDate` floor stays.
  //
  // Partition:
  //   - claimed but never attempted (publishClaimedAt set, publishAttemptedAt
  //     null) on a root row -> reset to QUEUE so the finder retries
  //   - claimed but never attempted on a thread child (parentPostId set) -> the
  //     root-only finder can never dispatch it and Retry only accepts ERROR, so
  //     resetting to QUEUE would strand it; flag ERROR for manual retry instead
  //     (KAN-2776)
  //   - attempted or unstamped (no claim marker at all, e.g. rows already
  //     PUBLISHING at deploy) -> outcome unknown; flag ERROR for review
  // The flagging pass moves the row out of PUBLISHING, so it is idempotent.
  async recoverStalePublishing(): Promise<StalePublishingRecovery> {
    const staleWhere = (ids?: string[]) => {
      const now = dayjs.utc();
      return {
        ...(ids ? { id: { in: ids } } : {}),
        state: 'PUBLISHING' as const,
        deletedAt: null,
        integrationId: { not: null },
        publishDate: { gte: now.subtract(2, 'day').toDate() },
        OR: [
          {
            publishClaimedAt: null,
            publishDate: { lt: now.subtract(3, 'hour').toDate() },
          },
          { publishClaimedAt: { lt: now.subtract(3, 'hour').toDate() } },
        ],
      };
    };

    const stale = await this._post.model.post.findMany({
      where: staleWhere(),
      select: {
        id: true,
        organizationId: true,
        parentPostId: true,
        publishClaimedAt: true,
        publishAttemptedAt: true,
        integration: { select: { name: true } },
      },
      // KAN-2598: bound each sweep and keep a stable oldest-first order so
      // remaining backlog rows are picked up by later sweeps as this batch
      // leaves PUBLISHING.
      orderBy: [{ publishDate: 'asc' }, { id: 'asc' }],
      take: STALE_PUBLISHING_BATCH_SIZE,
    });

    const resetIds: string[] = [];
    const flagRows: StalePublishingFlag[] = [];

    for (const post of stale) {
      if (
        post.publishClaimedAt &&
        !post.publishAttemptedAt &&
        !post.parentPostId
      ) {
        resetIds.push(post.id);
      } else {
        flagRows.push({
          id: post.id,
          organizationId: post.organizationId,
          integrationName: post.integration?.name ?? '',
        });
      }
    }

    // Scope every write to the stale state/window again: a live run may have
    // completed between the read above and these writes.
    let reset = 0;
    if (resetIds.length) {
      ({ count: reset } = await this._post.model.post.updateMany({
        where: { ...staleWhere(resetIds), publishAttemptedAt: null },
        data: { state: 'QUEUE' },
      }));
    }

    // Flag every eligible row in one atomic statement and report only rows this
    // pass actually moved. A live run can write PUBLISHED between the read and
    // the write; that row must not be sent `post/cancel` (it would kill the
    // run's publish tail). A single batch update also means a mid-batch write
    // failure cannot commit only a subset of the flags: the retried Inngest
    // recovery step still sees every row in PUBLISHING and reports all of them
    // for cancel/review-notice side effects.
    if (!flagRows.length) {
      return { reset, flagged: [] };
    }

    const updated = await this._post.model.post.updateManyAndReturn({
      where: staleWhere(flagRows.map((row) => row.id)),
      data: { state: 'ERROR', error: STALE_PUBLISHING_REVIEW_MESSAGE },
      select: { id: true },
    });
    const updatedIds = new Set(updated.map((row) => row.id));
    const flagged = flagRows.filter((row) => updatedIds.has(row.id));

    return { reset, flagged };
  }

  private _redactSensitive(value: string): string {
    return redactSecrets(value);
  }

  private _serializeError(err: any): string {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return err.message || err.name;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }

  async changePostStatus(
    id: string,
    state: State,
    orgId: string,
    publishDate?: Date
  ) {
    const { count } = await this._post.model.post.updateMany({
      where: {
        id,
        organizationId: orgId,
        state: { in: [State.DRAFT, State.QUEUE, State.ERROR] },
        deletedAt: null,
      },
      data: {
        state,
        ...(publishDate ? { publishDate } : {}),
      },
    });
    return count;
  }

  async changeState(id: string, state: State, orgId: string, err?: any, body?: any) {
    const update = await this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators — always
        // scope the write so a mis-threaded id can't touch another org's row.
        organizationId: orgId,
      },
      data: {
        state,
        ...(err
          ? { error: this._redactSensitive(this._serializeError(err)) }
          : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    });

    if (state === 'ERROR' && err && body) {
      try {
        const safeErr = this._redactSensitive(this._serializeError(err));
        const safeBody = this._redactSensitive(
          typeof body === 'string' ? body : JSON.stringify(body)
        );
        await this._errors.model.errors.create({
          data: {
            message: safeErr,
            organizationId: update.organizationId,
            platform: update.integration?.providerIdentifier ?? 'unknown',
            postId: update.id,
            body: safeBody,
          },
        });
      } catch (err) {}
    }

    return update;
  }

  getErrorsByPostIds(postIds: string[]) {
    return this._errors.model.errors.findMany({
      where: {
        postId: { in: postIds },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  changeHeldRepeatDate(orgId: string, id: string, date: string) {
    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
        state: 'PUBLISHED',
        pausedAt: { not: null },
      },
      data: { publishDate: dayjs.utc(date).toDate(), pausedAt: null },
    });
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    isDraft: boolean,
    action: 'schedule' | 'update' = 'schedule',
    isPublished = false
  ) {
    // Defense-in-depth behind PostsService's published-post guard: never move a
    // PUBLISHED row back to QUEUE or clear its release metadata. A published
    // post may only have its date changed, even when reached with
    // action='schedule' (e.g. by a caller that bypasses the service).
    const reschedule = action === 'schedule' && !isPublished;

    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
        // Keep the atomic not-published predicate for the schedule path so a
        // post that becomes published or starts publishing between the service
        // read and this write is refused instead of re-queued.
        ...(reschedule
          ? { state: { notIn: ['PUBLISHED', 'PUBLISHING'] } }
          : {}),
      },
      data: {
        publishDate: dayjs.utc(date).toDate(),
        pausedAt: null,
        // schedule: set state to QUEUE (or DRAFT if it was a draft)
        // update: don't change the state
        ...(reschedule
          ? {
              state: isDraft ? 'DRAFT' : 'QUEUE',
              releaseId: null,
              releaseURL: null,
            }
          : {}),
      },
    });
  }

  getPostRootsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        state: true,
        publishDate: true,
        integrationId: true,
        creationMethod: true,
        integration: {
          select: {
            providerIdentifier: true,
            providerVersion: true,
          },
        },
      },
    });
  }

  async changeGroupDate(
    orgId: string,
    posts: { id: string; state: State }[],
    date: string,
    action: 'schedule' | 'update'
  ) {
    return this._transaction.model.$transaction(async (tx) => {
      const updated: Post[] = [];
      for (const post of posts) {
        updated.push(
          await tx.post.update({
            where: {
              organizationId: orgId,
              id: post.id,
              // Keep the atomic not-published predicate for the schedule path so
              // a root that is claimed by a publish run between the service read
              // and this write is refused instead of re-queued. One refusal
              // rolls back the whole group transaction.
              ...(action === 'schedule'
                ? { state: { notIn: ['PUBLISHED', 'PUBLISHING'] } }
                : {}),
            },
            data: {
              publishDate: dayjs.utc(date).toDate(),
              pausedAt: null,
              ...(action === 'schedule'
                ? {
                    state: post.state === 'DRAFT' ? 'DRAFT' : 'QUEUE',
                    releaseId: null,
                    releaseURL: null,
                  }
                : {}),
            },
          })
        );
      }
      return updated;
    });
  }

  countExistingPostsByIds(orgId: string, ids: string[]) {
    if (!ids.length) {
      return 0;
    }
    return this._post.model.post.count({
      where: {
        id: { in: ids },
        organizationId: orgId,
        deletedAt: null,
        state: { in: ['QUEUE', 'PUBLISHED'] },
      },
    });
  }

  countPostsFromDay(orgId: string, date: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        creationMethod: { not: CreationMethod.IMPORT },
        publishDate: {
          gte: date,
        },
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            // 4.3e: exclude soft-deleted rows from the PUBLISHED branch too, so a
            // deleted post isn't counted against the quota (the QUEUE branch already
            // filtered it). Quota semantic: deleting a *scheduled* post frees its slot.
            deletedAt: null,
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  async importPublishedPosts(
    orgId: string,
    integrationId: string,
    providerIdentifier: string,
    posts: SocialPublishedPost[]
  ): Promise<{ inserted: number; skipped: number }> {
    const data = posts
      .filter((post) =>
        post.id &&
        post.url &&
        dayjs(post.publishedAt).isValid()
      )
      .slice(0, 50)
      .map((post) => ({
        organizationId: orgId,
        integrationId,
        content: post.text || '',
        publishDate: dayjs(post.publishedAt).toDate(),
        group: uuidv4(),
        state: State.PUBLISHED,
        creationMethod: CreationMethod.IMPORT,
        releaseId: post.id,
        releaseURL: post.url,
        image: JSON.stringify(post.media || []),
        settings: JSON.stringify({ __type: providerIdentifier }),
      }));

    if (!data.length) {
      return { inserted: 0, skipped: posts.length };
    }

    const result = await this._post.model.post.createMany({
      data,
      skipDuplicates: true,
    });
    return { inserted: result.count, skipped: data.length - result.count };
  }

  async hasPublishedPostForUpdate(
    orgId: string,
    postIds: string[],
    groups: string[]
  ) {
    if (!postIds.length && !groups.length) {
      return false;
    }
    const post = await this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        state: State.PUBLISHED,
        deletedAt: null,
        OR: [
          ...(postIds.length ? [{ id: { in: postIds } }] : []),
          ...(groups.length ? [{ group: { in: groups } }] : []),
        ],
      },
      select: { id: true },
    });
    return !!post;
  }

  private async _upsertPostValues(
    db: {
      post: any;
      tagsPosts: any;
      tags: any;
    },
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string | undefined,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter: number | undefined,
    campaignId: string | undefined,
    brandId: string | undefined,
    createdById: string | undefined,
    group: string,
  ) {
    const posts: Prisma.PostGetPayload<{
      select: {
        id: true;
        state: true;
        integration: {
          select: {
            id: true;
            providerIdentifier: true;
            providerVersion: true;
          };
        };
      };
    }>[] = [];

    for (const value of body.value) {
      const updateData = (type: 'create' | 'update') => ({
        publishDate: date ? dayjs.utc(date).toDate() : null,
        ...(body.integration?.id
          ? {
              integration: {
                connect: {
                  id: body.integration.id,
                  organizationId: orgId,
                },
              },
            }
          : type === 'update'
          ? { integration: { disconnect: true } }
          : {}),
        ...(posts?.[posts.length - 1]?.id
          ? {
              parentPost: {
                connect: {
                  id: posts[posts.length - 1]?.id,
                },
              },
            }
          : type === 'update'
          ? {
              parentPost: {
                disconnect: true,
              },
            }
          : {}),
        content: value.content,
        delay: value.delay || 0,
        group,
        intervalInDays: inter ? +inter : null,

        ...(type === 'create' ? { creationMethod } : {}),
        ...(type === 'create' && createdById ? { createdById } : {}),
        ...(state === 'update'
          ? {}
          : {
              state:
                state === 'draft' ? ('DRAFT' as const) : ('QUEUE' as const),
            }),
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        ...(state === 'draft' && campaignId ? { approvalStatus: 'pending' as const } : {}),
        organization: {
          connect: {
            id: orgId,
          },
        },
      });

      posts.push(
        await db.post.upsert({
          where: {
            // 0.1: org-scope the upsert key (extendedWhereUnique). A client-supplied
            // `value.id` belonging to another org fails this where and falls through to
            // `create` (which never sets `id`, so a fresh server cuid is minted) — closing
            // the cross-tenant hijack and id-squatting.
            id: value.id || uuidv4(),
            organizationId: orgId,
          },
          create: {
            ...updateData('create'),
            ...(campaignId
              ? { campaign: { connect: { id: campaignId, organizationId: orgId } } }
              : {}),
            ...(brandId
              ? { brand: { connect: { id: brandId, organizationId: orgId } } }
              : {}),
          },
          update: {
            ...updateData('update'),
            // A resubmitted id may still be soft-deleted by an older, buggy
            // per-channel group save. Editing it must bring the row back.
            deletedAt: null,
          },
          select: {
            id: true,
            state: true,
            integration: {
              select: {
                id: true,
                providerIdentifier: true,
                providerVersion: true,
              },
            },
          },
        })
      );

      if (posts.length === 1) {
        await db.tagsPosts.deleteMany({
          where: {
            post: {
              id: posts[0].id,
              organizationId: orgId,
            },
          },
        });

        if (tags.length) {
          const tagsList = await db.tags.findMany({
            where: {
              orgId: orgId,
              deletedAt: null,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await db.post.update({
              where: {
                id: posts[posts.length - 1].id,
                organizationId: orgId,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    return posts;
  }

  private async _reconcileGroup(
    db: { post: any },
    orgId: string,
    group: string,
  ) {
    const previousPost = (
      await db.post.findFirst({
        where: {
          group,
          // 0.2: org-scope the group cleanup so a guessed foreign group uuid
          // can't leak a foreign post id or soft-delete another org's thread.
          organizationId: orgId,
          deletedAt: null,
          parentPostId: null,
        },
        select: {
          id: true,
        },
      })
    )?.id;

    await db.post.updateMany({
      where: {
        group,
        // 0.2: org-scope the group cleanup (see above).
        organizationId: orgId,
        deletedAt: null,
      },
      data: {
        parentPostId: null,
        deletedAt: new Date(),
      },
    });

    return previousPost;
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string | undefined,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    campaignId?: string,
    brandId?: string,
    createdById?: string,
  ) {
    const posts = await this._upsertPostValues(
      {
        post: this._post.model.post,
        tagsPosts: this._tagsPosts?.model?.tagsPosts,
        tags: this._tags?.model?.tags,
      },
      state,
      orgId,
      date,
      body,
      tags,
      creationMethod,
      inter,
      campaignId,
      brandId,
      createdById,
      uuidv4()
    );

    const previousPost = body.group
      ? await this._reconcileGroup(
          { post: this._post.model.post },
          orgId,
          body.group
        )
      : undefined;

    return { previousPost, posts };
  }

  /**
   * Persist every channel body of one edited group together.
   *
   * `createOrUpdatePost` mints a fresh group per body and reconciles the old
   * group after each one. When a group edit arrives as one body per channel,
   * the first body's reconcile soft-deletes the rows the later bodies are
   * about to update. Upsert all bodies into one shared group first, then
   * reconcile the old group exactly once.
   */
  async createOrUpdatePostGroup(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string | undefined,
    bodies: PostBody[],
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    campaignId?: string,
    brandId?: string,
    createdById?: string,
  ) {
    const oldGroup = bodies.find((body) => body.group)?.group;
    const group = uuidv4();

    return this._transaction.model.$transaction(async (tx) => {
      const results: Prisma.PostGetPayload<{
        select: {
          id: true;
          state: true;
          integration: {
            select: {
              id: true;
              providerIdentifier: true;
              providerVersion: true;
            };
          };
        };
      }>[][] = [];

      for (const body of bodies) {
        results.push(
          await this._upsertPostValues(
            {
              post: tx.post,
              tagsPosts: tx.tagsPosts,
              tags: tx.tags,
            },
            state,
            orgId,
            date,
            body,
            tags,
            creationMethod,
            inter,
            campaignId,
            brandId,
            createdById,
            group
          )
        );
      }

      const previousPost = oldGroup
        ? await this._reconcileGroup({ post: tx.post }, orgId, oldGroup)
        : undefined;

      return { previousPost, posts: results.flat(), results };
    });
  }

  /**
   * Persist every selected channel/thread/tag/old-group change for one create
   * or update request in a single transaction. Either the whole request lands
   * or none of it does, so callers can dispatch publishing workflows only
   * after this resolves.
   */
  async createOrUpdatePosts(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string | undefined,
    bodies: PostBody[],
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    campaignId?: string,
    brandId?: string,
    createdById?: string,
  ) {
    return this._transaction.model.$transaction(
      async (tx) => {
        const db = {
          post: tx.post,
          tagsPosts: tx.tagsPosts,
          tags: tx.tags,
        };

        // A group edit submits one body per channel. Persisting each body on
        // its own would mint a separate group and reconcile (soft-delete) the
        // old group after the first body, dropping the remaining channels.
        // Bodies that share a group value share one fresh group and reconcile
        // the old group once, while the whole request stays in one transaction.
        const groupCounts = new Map<string, number>();
        for (const body of bodies) {
          if (body.group) {
            groupCounts.set(body.group, (groupCounts.get(body.group) || 0) + 1);
          }
        }
        const sharedGroups = new Map<string, string>();
        for (const [oldGroup, count] of groupCounts) {
          if (count > 1) {
            sharedGroups.set(oldGroup, uuidv4());
          }
        }

        const oldGroups: string[] = [];
        const upserted: { posts: any[] }[] = [];

        for (const body of bodies) {
          const group = (body.group ? sharedGroups.get(body.group) : undefined) || uuidv4();
          if (body.group && !oldGroups.includes(body.group)) {
            oldGroups.push(body.group);
          }
          const posts = await this._upsertPostValues(
            db,
            state,
            orgId,
            date,
            body,
            tags,
            creationMethod,
            inter,
            campaignId,
            brandId,
            createdById,
            group
          );
          upserted.push({ posts });
        }

        // Reconcile only after every upsert so an old-group cleanup cannot
        // soft-delete a row that a later body in the same request is updating.
        const previousByGroup = new Map<string, string | undefined>();
        for (const oldGroup of oldGroups) {
          previousByGroup.set(oldGroup, await this._reconcileGroup(db, orgId, oldGroup));
        }

        const included = new Set<string>();
        return upserted.map(({ posts }, index) => {
          const oldGroup = bodies[index].group;
          let previousPost: string | undefined;
          if (oldGroup && !included.has(oldGroup)) {
            previousPost = previousByGroup.get(oldGroup);
            included.add(oldGroup);
          }
          return { previousPost, posts };
        });
      },
      { timeout: 30000, maxWait: 10000 }
    );
  }

  async getPostById(id: string, org: string) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        organizationId: org,
        deletedAt: null,
      },
      include: {
        integration: true,
      },
    });
    return decryptPostIntegrationTokens(post);
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: post.category,
        topic: post.topic,
        content: post.content,
        hook: post.hook,
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs,
    integrationIds?: string[]
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        ...(integrationIds
          ? { integrationId: { in: integrationIds } }
          : {}),
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
      // 4.3e: only `publishDate` is read below — avoid fetching full (heavy) rows.
      select: { publishDate: true },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  async getAvailablePostingDates(
    orgId: string,
    candidates: Date[],
    integrationIds?: string[]
  ) {
    if (!candidates.length) return [];

    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        ...(integrationIds
          ? { integrationId: { in: integrationIds } }
          : {}),
        publishDate: { in: candidates },
      },
      select: { publishDate: true },
    });
    const occupied = new Set(
      dates.map(({ publishDate }) => publishDate.getTime())
    );

    return candidates.filter(
      (candidate) =>
        dayjs.utc(candidate).isAfter(dayjs.utc()) &&
        !occupied.has(candidate.getTime())
    );
  }

  async getComments(orgId: string, postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        organizationId: orgId,
        postId,
        deletedAt: null,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  async updatePostTags(
    orgId: string,
    postId: string,
    tags: { value: string; label: string }[]
  ) {
    const tagList = await this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
        name: { in: tags.map((tag) => tag.label).filter(Boolean) },
      },
      select: { id: true },
    });
    const tagIds = [...new Set(tagList.map((tag) => tag.id))];

    await this._transaction.model.$transaction(async (tx) => {
      await tx.tagsPosts.deleteMany({
        where: { postId, post: { organizationId: orgId } },
      });
      if (tagIds.length) {
        await tx.tagsPosts.createMany({
          data: tagIds.map((tagId) => ({ postId, tagId })),
        });
      }
    });

    return this.getPost(postId, orgId, true);
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        // 0.3: org-scope the tag write (mirror deleteTag) — the orgId param was dead,
        // letting any user rename/recolor any org's tag by id. P2025 surfaces as 404.
        id,
        orgId,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  deleteTag(id: string, orgId: string) {
    return this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  createComment(
    orgId: string,
    userId: string,
    postId: string,
    content: string
  ) {
    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
      },
    });
  }

  async updateCommentCount(postId: string, count: number, orgId: string) {
    return this._post.model.post.update({
      where: { id: postId, organizationId: orgId },
      data: { commentCount: count },
    });
  }

  getPostByForWebhookId(postId: string, orgId: string) {
    return this._post.model.post.findMany({
      where: {
        id: postId,
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  getTotalPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getScheduledPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        publishDate: { gte: dayjs.utc().toDate() },
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getPublishedPostCountSince(orgId: string, since: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.PUBLISHED,
        publishDate: { gte: since },
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getDraftPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.DRAFT,
        deletedAt: null,
        parentPostId: null,
        OR: [
          { integrationId: null },
          { integration: { deletedAt: null, organizationId: orgId } },
        ],
      },
    });
  }

  getFailedPosts(orgId: string, since: Date, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.ERROR,
        deletedAt: null,
        parentPostId: null,
        updatedAt: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        content: true,
        error: true,
        publishDate: true,
        updatedAt: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getFailedPostCount(orgId: string, since: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.ERROR,
        deletedAt: null,
        parentPostId: null,
        updatedAt: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getTopPosts(orgId: string, since: Date, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.PUBLISHED,
        deletedAt: null,
        parentPostId: null,
        publishDate: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'desc' },
      take: 50,
      select: {
        id: true,
        content: true,
        publishDate: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  /**
   * Campaign drafts created before the approval flow — or tagged into a campaign
   * without one — carry no stored approval status. The campaign UI and the
   * scheduling gate already treat those as pending, so the dashboard must too;
   * a plain (non-campaign) draft has no approval flow and stays excluded.
   * Drafts attached to soft-deleted campaigns are also excluded because those
   * campaigns are no longer listed or actionable under /campaigns.
   */
  private _pendingApprovalWhere(orgId: string): Prisma.PostWhereInput {
    return {
      organizationId: orgId,
      state: State.DRAFT,
      deletedAt: null,
      parentPostId: null,
      AND: [
        {
          OR: [
            { integrationId: null },
            { integration: { deletedAt: null, organizationId: orgId } },
          ],
        },
        {
          OR: [
            { campaignId: null },
            { campaign: { deletedAt: null, organizationId: orgId } },
          ],
        },
        {
          campaignId: { not: null },
          OR: [
            { approvalStatus: 'pending' },
            { approvalStatus: null },
          ],
        },
      ],
    };
  }

  getPendingApprovalPosts(orgId: string, limit: number) {
    return this._post.model.post.findMany({
      where: this._pendingApprovalWhere(orgId),
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        content: true,
        publishDate: true,
        createdAt: true,
        campaign: {
          select: {
            id: true,
            name: true,
          },
        },
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getPendingApprovalPostCount(orgId: string) {
    return this._post.model.post.count({
      where: this._pendingApprovalWhere(orgId),
    });
  }

  getScheduledPostDates(orgId: string, from: Date, to: Date) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        deletedAt: null,
        parentPostId: null,
        publishDate: { gte: from, lte: to },
        integration: { deletedAt: null, organizationId: orgId },
      },
      select: {
        publishDate: true,
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  async retryPost(id: string, orgId: string, publishDate: Date) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        state: State.QUEUE,
        error: null,
        publishDate,
      },
      include: {
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  async getCampaignDrafts(campaignId: string, orgId: string) {
    const include = {
      integration: { select: { id: true, name: true, providerIdentifier: true, picture: true } },
    };
    // Roots are the drafts attached to the campaign. Follow-ups must be loaded
    // by thread `group`, not by `campaignId`: editing a campaign draft from the
    // calendar or attaching a draft via `setPostCampaign` stores the campaign
    // on the root row only, so child rows can have `campaignId: null`.
    const roots = await this._post.model.post.findMany({
      where: {
        campaignId,
        organizationId: orgId,
        state: State.DRAFT,
        deletedAt: null,
        parentPostId: null,
        OR: [
          { integrationId: null },
          { integration: { deletedAt: null, organizationId: orgId } },
        ],
      },
      orderBy: { publishDate: 'asc' },
      include,
    });
    if (!roots.length) return roots;

    const followUps = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        parentPostId: { not: null },
        group: { in: [...new Set(roots.map((root) => root.group))] },
      },
      orderBy: { createdAt: 'asc' },
      include,
    });
    return [...roots, ...followUps];
  }

  getCampaignPosts(campaignId: string, orgId: string) {
    return this._post.model.post.findMany({
      where: {
        campaignId,
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
        OR: [
          { integrationId: null },
          { integration: { deletedAt: null, organizationId: orgId } },
        ],
      },
      orderBy: { publishDate: 'desc' },
      include: {
        integration: { select: { id: true, name: true, providerIdentifier: true, picture: true } },
      },
    });
  }

  async updateApprovalStatus(
    id: string,
    orgId: string,
    status: 'pending' | 'approved' | 'rejected',
    approvedById?: string
  ) {
    return this._post.model.post.updateMany({
      where: { id, organizationId: orgId, state: State.DRAFT },
      data: {
        approvalStatus: status,
        approvedById: status === 'approved' ? approvedById : null,
        approvedAt: status === 'approved' ? new Date() : null,
        clientApprovedBy: null,
        clientApprovedAt: null,
        clientChangesRequestedBy: null,
        clientChangesRequestedAt: null,
        clientChangeNote: null,
      },
    });
  }

  async updatePostMetadata(
    orgId: string,
    postId: string,
    campaignId?: string | null,
    tagIds?: string[]
  ) {
    const root = await this._post.model.post.findFirst({
      where: {
        id: postId,
        organizationId: orgId,
        parentPostId: null,
        deletedAt: null,
      },
      select: { group: true },
    });
    if (!root) {
      return null;
    }

    const roots = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        group: root.group,
        parentPostId: null,
        deletedAt: null,
      },
      select: { id: true },
    });
    const rootIds = roots.map((post) => post.id);
    const operations: Prisma.PrismaPromise<any>[] = [];

    if (campaignId !== undefined) {
      const groupWhere = {
        organizationId: orgId,
        group: root.group,
        deletedAt: null,
      };
      if (campaignId === null) {
        operations.push(
          this._post.model.post.updateMany({
            where: groupWhere,
            data: {
              campaignId: null,
              ...DETACHED_CAMPAIGN_APPROVAL_RESET,
            },
          })
        );
      } else {
        // A group can mix campaigns and DRAFT/non-draft rows, so approval is
        // compared per row. Any DRAFT coming from a different campaign (or
        // detached) starts a fresh destination-campaign review; non-draft rows
        // moving between campaigns clear approval state to null instead of
        // becoming pending approval. Rows already in the destination and
        // detached non-draft rows attaching keep their approval state.
        operations.push(
          this._post.model.post.updateMany({
            where: {
              ...groupWhere,
              state: State.DRAFT,
              OR: [{ campaignId: null }, { campaignId: { not: campaignId } }],
            },
            data: { campaignId, ...ATTACHED_CAMPAIGN_APPROVAL_RESET },
          })
        );
        operations.push(
          this._post.model.post.updateMany({
            where: {
              ...groupWhere,
              state: { not: State.DRAFT },
              campaignId: { not: null },
              NOT: { campaignId },
            },
            data: { campaignId, ...DETACHED_CAMPAIGN_APPROVAL_RESET },
          })
        );
        operations.push(
          this._post.model.post.updateMany({
            where: {
              ...groupWhere,
              OR: [
                { campaignId },
                { campaignId: null, state: { not: State.DRAFT } },
              ],
            },
            data: { campaignId },
          })
        );
      }
    }

    if (tagIds !== undefined) {
      operations.push(
        this._tagsPosts.model.tagsPosts.deleteMany({
          where: { postId: { in: rootIds } },
        })
      );
      if (tagIds.length && rootIds.length) {
        operations.push(
          this._tagsPosts.model.tagsPosts.createMany({
            data: rootIds.flatMap((id) => tagIds.map((tagId) => ({ postId: id, tagId }))),
            skipDuplicates: true,
          })
        );
      }
    }

    if (operations.length) {
      await this._transaction.model.$transaction(operations);
    }
    return { group: root.group, channels: rootIds.length };
  }

  async setPostCampaign(id: string, orgId: string, campaignId: string | null) {
    const current =
      campaignId === null
        ? null
        : await this._post.model.post.findFirst({
            where: { id, organizationId: orgId },
            select: { campaignId: true, state: true },
          });
    return this._post.model.post.updateMany({
      where: { id, organizationId: orgId },
      data: {
        campaignId,
        ...campaignAssignmentApprovalReset(
          current?.campaignId,
          campaignId,
          current?.state
        ),
      },
    });
  }

  getUpcomingPosts(orgId: string, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        publishDate: { gte: dayjs.utc().toDate() },
        deletedAt: null,
        parentPostId: null,
        intervalInDays: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'asc' },
      take: limit,
      select: {
        id: true,
        content: true,
        publishDate: true,
        integration: {
          select: {
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }
}
