import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { PostsRepository } from './posts.repository';
import {
  decodePublicPostsCursor,
  encodePublicPostsCursor,
  parseLegacyPublicPostsOffset,
} from './public.posts.cursor';

type Row = Record<string, any>;

function getField(row: Row, field: string) {
  return field.split('.').reduce((value, key) => value?.[key], row);
}

function matchesCondition(row: Row, condition: Row = {}): boolean {
  if (condition.AND) {
    if (!condition.AND.every((part: Row) => matchesCondition(row, part))) {
      return false;
    }
  }
  if (condition.OR) {
    if (!condition.OR.some((part: Row) => matchesCondition(row, part))) {
      return false;
    }
  }
  for (const [field, expected] of Object.entries(condition)) {
    if (field === 'AND' || field === 'OR') continue;
    if (field === 'deletedAt') {
      if (expected === null && (row as any).deletedAt != null) return false;
      continue;
    }
    if (field === 'parentPostId') {
      if (expected === null && (row as any).parentPostId != null) return false;
      continue;
    }
    if (field === 'organizationId') {
      if ((row as any).organizationId !== expected) return false;
      continue;
    }
    if (field === 'integration') {
      const integration = (row as any).integration;
      if ((expected as any).deletedAt === null && integration?.deletedAt != null) {
        return false;
      }
      if (
        (expected as any).organizationId !== undefined &&
        integration?.organizationId !== (expected as any).organizationId
      ) {
        return false;
      }
      continue;
    }
    if (field === 'intervalInDays') {
      const value = (row as any).intervalInDays;
      const spec = expected as any;
      if (spec.not === null && value == null) return false;
      if (spec.gt != null && !(value > spec.gt)) return false;
      continue;
    }
    if (field === 'publishDate' || field === 'id') {
      const value = getField(row, field);
      const spec = expected as any;
      if (spec === null && value != null) return false;
      if (typeof spec === 'string' && value !== spec) return false;
      if (typeof spec === 'object' && spec !== null) {
        if (spec.not === null && value == null) return false;
        if (spec.gt != null) {
          const compare =
            field === 'publishDate'
              ? new Date(value).getTime() > new Date(spec.gt).getTime()
              : value > spec.gt;
          if (!compare) return false;
        }
        if (spec.gte != null) {
          const compare =
            field === 'publishDate'
              ? new Date(value).getTime() >= new Date(spec.gte).getTime()
              : value >= spec.gte;
          if (!compare) return false;
        }
        if (spec.lte != null) {
          const compare =
            field === 'publishDate'
              ? new Date(value).getTime() <= new Date(spec.lte).getTime()
              : value <= spec.lte;
          if (!compare) return false;
        }
      }
      continue;
    }
  }
  return true;
}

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

function makeRepository(rows: Row[]) {
  const findMany = vi.fn(async (args: any) => {
    const matched = rows
      .filter((row) => matchesCondition(row, args.where))
      .sort((a, b) => {
        const dateDiff =
          new Date(a.publishDate).getTime() - new Date(b.publishDate).getTime();
        return dateDiff !== 0 ? dateDiff : String(a.id).localeCompare(String(b.id));
      });
    return args.take ? matched.slice(0, args.take) : matched;
  });
  const repository = Object.create(PostsRepository.prototype) as PostsRepository;
  (repository as any)._post = { model: { post: { findMany } } };
  return { repository, findMany };
}

const baseQuery = (extra: Record<string, any> = {}) =>
  ({
    startDate: '2026-06-01T00:00:00.000Z',
    endDate: '2026-06-30T23:59:59.999Z',
    ...extra,
  }) as any;

describe('public posts keyset pagination', () => {
  it('bounds the base query and returned entries to page + lookahead over a large window', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(5, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository, findMany } = makeRepository(rows);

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
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].take).toBe(101);
    expect(findMany.mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([
        { publishDate: { lte: new Date('2026-06-30T23:59:59.999Z') } },
        { integration: { deletedAt: null, organizationId: 'org-1' } },
      ])
    );
  });

  it('does not re-read earlier non-recurring rows for deep keyset cursors', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      makeRow({
        id: `post-${String(i).padStart(5, '0')}`,
        publishDate: new Date(Date.UTC(2026, 5, 1, 9, 0, 0) + i * 60_000),
      })
    );
    const { repository, findMany } = makeRepository(rows);
    const cursorPost = rows[3999];
    const cursor = encodePublicPostsCursor(cursorPost);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 100, cursor }),
      undefined,
      { complete: true }
    );

    expect(result).toHaveLength(101);
    expect(result[0].id).toBe('post-04000');
    expect(result[100].id).toBe('post-04100');
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].take).toBe(101);
    expect(findMany.mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { intervalInDays: { not: null } },
            { publishDate: { gt: new Date(cursorPost.publishDate) } },
            { publishDate: new Date(cursorPost.publishDate), id: { gt: cursorPost.id } },
          ],
        },
      ])
    );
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
    let cursor: string | undefined;
    let pages = 0;

    while (true) {
      const result = await repository.getPosts(
        'org-1',
        baseQuery({ limit: 3, ...(cursor ? { cursor } : {}) }),
        undefined,
        { complete: true }
      );
      const page = result.slice(0, 3);
      seen.push(
        ...page.map((post: any) => `${post.id}@${post.publishDate.toISOString()}`)
      );
      pages += 1;
      if (result.length <= 3) break;
      cursor = encodePublicPostsCursor(page[page.length - 1]);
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

  it('rejects a malformed opaque cursor with 400', async () => {
    const { repository, findMany } = makeRepository([]);
    await expect(
      repository.getPosts(
        'org-1',
        baseQuery({ cursor: 'definitely-not-a-cursor' }),
        undefined,
        { complete: true }
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('round-trips cursor encoding and excludes channel-less drafts from the public query', async () => {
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
    ];
    const { repository } = makeRepository(rows);

    const result = await repository.getPosts(
      'org-1',
      baseQuery({ limit: 10 }),
      undefined,
      { complete: true }
    );

    expect(result.map((post: any) => post.id)).toEqual(['live']);
    const token = encodePublicPostsCursor(result[0]);
    expect(decodePublicPostsCursor(token)).toEqual({
      publishDateMs: new Date('2026-06-02T09:00:00.000Z').getTime(),
      id: 'live',
    });
  });
});
