import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { PostsRepository } from './posts.repository';
import {
  comparePublicPostIds,
  comparePublicPostsKeys,
  decodePublicPostsCursor,
  encodePublicPostsCursor,
  parseLegacyPublicPostsOffset,
  publicPostsKey,
  PUBLIC_POSTS_LEGACY_CHUNK_SIZE,
  PUBLIC_POSTS_LEGACY_MAX_OFFSET,
  PublicPostsCursor,
} from './public.posts.cursor';

type Row = Record<string, any>;

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'post',
    content: 'content',
    publishDate: new Date('2026-06-01T09:00:00.000Z'),
    intervalInDays: null,
    releaseURL: null,
    deletedAt: null,
    parentPostId: null,
    organizationId: 'org-1',
    integration: { id: 'int-1', organizationId: 'org-1', deletedAt: null },
    campaign: null,
    image: null,
    settings: null,
    tags: [],
    ...overrides,
  };
}

/**
 * In-memory reference implementation of the SQL candidate query: filter rows
 * that can contribute an occurrence in the window, compute each row's first
 * occurrence at/after the cursor/window start, order by (occurrence, id), and
 * take a page. Mirrors `_queryPublicPostCandidates` so repository pagination
 * and heap behavior can be tested without a database.
 */
function findCandidates(
  rows: Row[],
  orgId: string,
  lowerDate: Date,
  endDate: Date,
  cursor: PublicPostsCursor | null,
  afterFirstKey: PublicPostsCursor | null,
  take: number
): Array<{ id: string; firstOccurrence: Date }> {
  const candidates: Array<{ id: string; firstOccurrence: Date }> = [];

  for (const row of rows) {
    if (row.deletedAt != null || row.parentPostId != null) continue;
    if (row.organizationId !== orgId) continue;
    if (
      !row.integration ||
      row.integration.deletedAt != null ||
      row.integration.organizationId !== orgId
    ) {
      continue;
    }

    const publish = new Date(row.publishDate);
    if (Number.isNaN(publish.getTime()) || publish > endDate) continue;

    const interval = row.intervalInDays;
    const recurring = Number.isInteger(interval) && interval > 0;
    let firstOccurrence: Date;

    if (!recurring) {
      if (publish < lowerDate) continue;
      firstOccurrence = publish;
      if (
        cursor &&
        firstOccurrence.getTime() === cursor.publishDateMs &&
        comparePublicPostIds(row.id, cursor.id) <= 0
      ) {
        continue;
      }
    } else {
      const stepMs = interval * 86400000;
      const diffMs = lowerDate.getTime() - publish.getTime();
      const steps = diffMs > 0 ? Math.ceil(diffMs / stepMs) : 0;
      firstOccurrence = new Date(publish.getTime() + steps * stepMs);
      if (
        cursor &&
        firstOccurrence.getTime() === cursor.publishDateMs &&
        comparePublicPostIds(row.id, cursor.id) <= 0
      ) {
        firstOccurrence = new Date(firstOccurrence.getTime() + stepMs);
      }
    }

    if (firstOccurrence > endDate) continue;
    const key = {
      publishDateMs: firstOccurrence.getTime(),
      id: row.id,
    };
    if (cursor && comparePublicPostsKeys(key, cursor) <= 0) continue;
    if (afterFirstKey && comparePublicPostsKeys(key, afterFirstKey) <= 0) {
      continue;
    }
    candidates.push({ id: row.id, firstOccurrence });
  }

  return candidates
    .sort((a, b) =>
      comparePublicPostsKeys(
        publicPostsKey({ publishDate: a.firstOccurrence, id: a.id }),
        publicPostsKey({ publishDate: b.firstOccurrence, id: b.id })
      )
    )
    .slice(0, take);
}

function makeRepository(rows: Row[]) {
  const findMany = vi.fn(async (args: any) => {
    const ids: string[] = args.where?.id?.in ?? [];
    return rows.filter(
      (row) =>
        ids.includes(row.id) &&
        row.organizationId === args.where?.organizationId &&
        row.deletedAt === args.where?.deletedAt &&
        row.parentPostId === args.where?.parentPostId
    );
  });
  const candidateQuery = vi.fn(
    async (
      orgId: string,
      lowerDate: Date,
      endDate: Date,
      cursor: PublicPostsCursor | null,
      afterFirstKey: PublicPostsCursor | null,
      take: number
    ) =>
      findCandidates(
        rows,
        orgId,
        lowerDate,
        endDate,
        cursor,
        afterFirstKey,
        take
      )
  );
  const repository = Object.create(PostsRepository.prototype) as PostsRepository;
  (repository as any)._post = { model: { post: { findMany } } };
  (repository as any)._queryPublicPostCandidates = candidateQuery;
  return { repository, findMany, candidateQuery };
}

const baseQuery = (extra: Record<string, any> = {}) =>
  ({
    startDate: '2026-06-01T00:00:00.000Z',
    endDate: '2026-06-30T23:59:59.999Z',
    ...extra,
  }) as any;

describe('public posts keyset pagination', () => {
  it('bounds the base rows read and returned entries to page + lookahead over a large window', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(5, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository, findMany, candidateQuery } = makeRepository(rows);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 100 }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(101);
    expect(result[0].id).toBe('post-00000');
    expect(result[99].id).toBe('post-00099');
    expect(result[100].id).toBe('post-00100');
    expect(candidateQuery).toHaveBeenCalledTimes(1);
    expect(candidateQuery.mock.calls[0][5]).toBe(101);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.id.in).toHaveLength(101);
  });

  it('does not re-read earlier non-recurring rows for deep keyset cursors', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(5, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository, findMany, candidateQuery } = makeRepository(rows);
    const cursorPost = rows[3999];
    const nextCursor = encodePublicPostsCursor(cursorPost);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 100, nextCursor }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(101);
    expect(result[0].id).toBe('post-04000');
    expect(result[100].id).toBe('post-04100');
    expect(candidateQuery).toHaveBeenCalledTimes(1);
    expect(candidateQuery.mock.calls[0][4]).toBeNull();
    expect(candidateQuery.mock.calls[0][5]).toBe(101);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.id.in).toHaveLength(101);
  });

  it('reads only page + lookahead across a large set of old recurring series', async () => {
    const rows = Array.from({ length: 500 }, (_, i) =>
      makeRow({
        id: `series-${String(i).padStart(3, '0')}`,
        publishDate: new Date('2026-01-01T09:00:00.000Z'),
        intervalInDays: 7,
      })
    );
    const { repository, findMany, candidateQuery } = makeRepository(rows);

    const firstPage = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 100 }),
      undefined,
      { complete: true }
    );

    expect(firstPage).toHaveLength(101);
    expect(firstPage[0]).toMatchObject({
      id: 'series-000',
      publishDate: new Date('2026-06-04T09:00:00.000Z'),
    });
    expect(firstPage[100].id).toBe('series-100');
    expect(candidateQuery).toHaveBeenCalledTimes(1);
    expect(candidateQuery.mock.calls[0][5]).toBe(101);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.id.in).toHaveLength(101);

    findMany.mockClear();
    candidateQuery.mockClear();
    const deepCursor = encodePublicPostsCursor({
      id: 'series-399',
      publishDate: new Date('2026-06-04T09:00:00.000Z'),
    });
    const deepPage = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 100, nextCursor: deepCursor }),
      undefined,
      { complete: true }
    );

    expect(deepPage).toHaveLength(101);
    expect(deepPage[0]).toMatchObject({
      id: 'series-400',
      publishDate: new Date('2026-06-04T09:00:00.000Z'),
    });
    expect(deepPage[99].id).toBe('series-499');
    expect(deepPage[100]).toMatchObject({
      id: 'series-000',
      publishDate: new Date('2026-06-11T09:00:00.000Z'),
    });
    expect(candidateQuery).toHaveBeenCalledTimes(1);
    expect(candidateQuery.mock.calls[0][5]).toBe(101);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.id.in).toHaveLength(101);
  });

  it('orders same-timestamp ties by code point across cursor pages (no skips or duplicates)', async () => {
    const rows = [
      makeRow({
        id: 'a_b',
        publishDate: new Date('2026-05-01T09:00:00.000Z'),
        intervalInDays: 1,
      }),
      makeRow({
        id: 'a-b',
        publishDate: new Date('2026-05-01T09:00:00.000Z'),
        intervalInDays: 1,
      }),
    ];
    // Node's localeCompare orders a_b before a-b, opposite to code-point order.
    expect('a_b'.localeCompare('a-b')).toBeLessThan(0);
    expect(comparePublicPostIds('a-b', 'a_b')).toBeLessThan(0);

    const { repository } = makeRepository(rows);
    const seen: string[] = [];
    let nextCursor: string | undefined;

    for (let pages = 0; pages < 20; pages += 1) {
      const result = await repository.getPosts(
        'org-1',
        {
          startDate: '2026-06-01T00:00:00.000Z',
          endDate: '2026-06-03T23:59:59.999Z',
          limit: 1,
          ...(nextCursor ? { nextCursor } : {}),
        } as any,
        undefined,
        { complete: true }
      );
      const page = result.slice(0, 1);
      seen.push(
        ...page.map(
          (post: any) => `${post.id}@${post.publishDate.toISOString()}`
        )
      );
      if (result.length <= 1) break;
      nextCursor = encodePublicPostsCursor(page[page.length - 1]);
    }

    expect(seen).toEqual([
      'a-b@2026-06-01T09:00:00.000Z',
      'a_b@2026-06-01T09:00:00.000Z',
      'a-b@2026-06-02T09:00:00.000Z',
      'a_b@2026-06-02T09:00:00.000Z',
      'a-b@2026-06-03T09:00:00.000Z',
      'a_b@2026-06-03T09:00:00.000Z',
    ]);
  });

  it('expands only the page lookahead of a recurring series instead of the whole window', async () => {
    const rows = [
      makeRow({
        id: 'daily',
        publishDate: new Date('2026-06-01T09:00:00.000Z'),
        intervalInDays: 1,
      }),
    ];
    const { repository } = makeRepository(rows);
    const original = (repository as any)._iterPostOccurrences.bind(repository);
    let yielded = 0;
    (repository as any)._iterPostOccurrences = (
      ...args: unknown[]
    ) => {
      const iterator = original(...args) as Generator<Date>;
      return (function* () {
        for (const value of iterator) {
          yielded += 1;
          yield value;
        }
      })();
    };

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 5 }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(6);
    expect(result.map((post: any) => post.publishDate.toISOString())).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-02T09:00:00.000Z',
      '2026-06-03T09:00:00.000Z',
      '2026-06-04T09:00:00.000Z',
      '2026-06-05T09:00:00.000Z',
      '2026-06-06T09:00:00.000Z',
    ]);
    // 30 days in the window; only page + lookahead (+ one advance after pop)
    // should ever be materialized from the lazy recurrence iterator.
    expect(yielded).toBeLessThanOrEqual(7);
  });

  it('pages through interleaved recurring and ordinary rows without gaps or duplicates', async () => {
    const rows = [
      makeRow({
        id: 'weekly',
        publishDate: new Date('2026-05-01T12:00:00.000Z'),
        intervalInDays: 7,
      }),
      makeRow({
        id: 'ordinary-a',
        publishDate: new Date('2026-06-03T12:00:00.000Z'),
      }),
      makeRow({
        id: 'ordinary-b',
        publishDate: new Date('2026-06-03T12:00:00.000Z'),
      }),
      makeRow({
        id: 'ordinary-c',
        publishDate: new Date('2026-06-20T12:00:00.000Z'),
      }),
    ];
    const { repository } = makeRepository(rows);
    const seen: string[] = [];
    let nextCursor: string | undefined;
    let pages = 0;

    while (true) {
      const result = await repository.getPosts(
        'org-1',
        baseQuery({ limit: 3, ...(nextCursor ? { nextCursor } : {}) }),
        undefined,
        { complete: true }
      );
      const page = result.slice(0, 3);
      seen.push(
        ...page.map((post: any) => `${post.id}@${post.publishDate.toISOString()}`)
      );
      pages += 1;
      if (result.length <= 3) break;
      nextCursor = encodePublicPostsCursor(page[page.length - 1]);
      expect(pages).toBeLessThan(20);
    }

    expect(seen).toEqual([
      'ordinary-a@2026-06-03T12:00:00.000Z',
      'ordinary-b@2026-06-03T12:00:00.000Z',
      'weekly@2026-06-05T12:00:00.000Z',
      'weekly@2026-06-12T12:00:00.000Z',
      'weekly@2026-06-19T12:00:00.000Z',
      'ordinary-c@2026-06-20T12:00:00.000Z',
      'weekly@2026-06-26T12:00:00.000Z',
    ]);
  });

  it('keeps accepting legacy numeric offset cursors', async () => {
    const rows = Array.from({ length: 250 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(3, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository } = makeRepository(rows);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 50, cursor: '200' }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(50);
    expect(result[0].id).toBe('post-200');
    expect(result[49].id).toBe('post-249');
    expect(parseLegacyPublicPostsOffset(200)).toBe(200);
    expect(parseLegacyPublicPostsOffset('200')).toBe(200);
    expect(parseLegacyPublicPostsOffset('not-a-cursor')).toBeNull();
  });

  it('rejects a malformed nextCursor with 400', async () => {
    const { repository, findMany, candidateQuery } = makeRepository([]);
    await expect(
      repository.getPosts(
        'org-1',
        baseQuery({ nextCursor: 'definitely-not-a-cursor' }),
        undefined,
        { complete: true }
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(candidateQuery).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('bounds queries for a large legacy offset by chunking candidates', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(5, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository, findMany, candidateQuery } = makeRepository(rows);
    const offset = 4000;

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 1, cursor: String(offset) }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(2);
    expect(result[0].id).toBe('post-04000');
    expect(result[1].id).toBe('post-04001');
    // The old limit+1 chunking issued roughly offset/2 queries; chunking at
    // PUBLIC_POSTS_LEGACY_CHUNK_SIZE bounds both candidate and post reads.
    const maxChunks = Math.ceil(
      (offset + 2) / PUBLIC_POSTS_LEGACY_CHUNK_SIZE
    );
    expect(candidateQuery.mock.calls.length).toBeLessThanOrEqual(maxChunks);
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(maxChunks);
    expect(
      candidateQuery.mock.calls.every(
        (call) => call[5] === PUBLIC_POSTS_LEGACY_CHUNK_SIZE
      )
    ).toBe(true);
  });

  it('rejects a legacy offset beyond the bound with 400 before querying', async () => {
    const { repository, findMany, candidateQuery } = makeRepository([]);

    await expect(
      repository.getPosts(
        'org-1',
        baseQuery({
          limit: 1,
          cursor: String(PUBLIC_POSTS_LEGACY_MAX_OFFSET + 1),
        }),
        undefined,
        { complete: true }
      )
    ).rejects.toMatchObject({ status: 400 });
    expect(() =>
      parseLegacyPublicPostsOffset('999999999')
    ).toThrow(BadRequestException);
    expect(candidateQuery).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects a malformed legacy cursor with 400', async () => {
    const { repository, findMany, candidateQuery } = makeRepository([]);
    await expect(
      repository.getPosts(
        'org-1',
        baseQuery({ cursor: 'definitely-not-a-cursor' }),
        undefined,
        { complete: true }
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(candidateQuery).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('still accepts an opaque cursor passed as cursor for pre-v2 in-flight clients', async () => {
    const rows = [
      makeRow({ id: 'post-a', publishDate: new Date('2026-06-01T09:00:00.000Z') }),
      makeRow({ id: 'post-b', publishDate: new Date('2026-06-01T10:00:00.000Z') }),
    ];
    const { repository } = makeRepository(rows);
    const cursor = encodePublicPostsCursor(rows[0]);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 10, cursor } as any),
      undefined,
      { complete: true }
    );

    expect(result.map((post: any) => post.id)).toEqual(['post-b']);
  });

  it('round-trips cursor encoding and excludes channel-less drafts and out-of-window recurring rows', async () => {
    const rows = [
      makeRow({ id: 'live', publishDate: new Date('2026-06-02T09:00:00.000Z') }),
      makeRow({
        id: 'draft-without-channel',
        state: 'DRAFT',
        publishDate: new Date('2026-06-03T09:00:00.000Z'),
        integration: null,
      }),
      makeRow({
        id: 'future-recurring',
        publishDate: new Date('2026-07-15T09:00:00.000Z'),
        intervalInDays: 7,
      }),
      makeRow({
        id: 'old-recurring-outside-window',
        publishDate: new Date('2026-01-01T09:00:00.000Z'),
        intervalInDays: 400,
      }),
    ];
    const { repository, findMany } = makeRepository(rows);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 10 }),
      undefined,
      { complete: true }
    );

    expect(result.map((post: any) => post.id)).toEqual(['live']);
    expect(findMany.mock.calls[0][0].where.id.in).toEqual(['live']);
    const token = encodePublicPostsCursor(result[0]);
    expect(decodePublicPostsCursor(token)).toEqual({
      publishDateMs: new Date('2026-06-02T09:00:00.000Z').getTime(),
      id: 'live',
    });
  });
});
