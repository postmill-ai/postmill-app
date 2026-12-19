import { BadRequestException } from '@nestjs/common';

/**
 * Keyset position for the public `/public/v1/posts` listing. The listing is
 * ordered by expanded `publishDate` then `id`, so both fields are required to
 * resume strictly after a returned post without materializing the whole window.
 */
export interface PublicPostsCursor {
  publishDateMs: number;
  id: string;
}

export const PUBLIC_POSTS_MAX_LIMIT = 100;

// Legacy numeric-offset cursors are walked in bounded chunks; reject offsets
// deeper than this so a crafted cursor cannot force unbounded work.
export const PUBLIC_POSTS_LEGACY_MAX_OFFSET = 10_000;
export const PUBLIC_POSTS_LEGACY_CHUNK_SIZE = 500;

export function publicPostsKey(post: {
  publishDate: Date | string;
  id: string;
}): PublicPostsCursor {
  const publishDateMs =
    post.publishDate instanceof Date
      ? post.publishDate.getTime()
      : new Date(post.publishDate).getTime();
  if (!Number.isFinite(publishDateMs)) {
    throw new BadRequestException('Post is missing a valid publishDate');
  }
  return { publishDateMs, id: post.id };
}

/**
 * Deterministic id ordering shared by the heap, cursor checks, and SQL
 * (`COLLATE "C"` / UTF-8 byte order). `localeCompare` depends on the host's
 * ICU/locale data, so two same-timestamp posts could order differently between
 * the heap and a cursor predicate and be skipped or duplicated across pages.
 * Comparing Unicode code points matches PostgreSQL's `C` collation for UTF-8.
 */
export function comparePublicPostIds(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const aCodePoint = a.codePointAt(i)!;
    const bCodePoint = b.codePointAt(j)!;
    if (aCodePoint !== bCodePoint) {
      return aCodePoint < bCodePoint ? -1 : 1;
    }
    i += aCodePoint > 0xffff ? 2 : 1;
    j += bCodePoint > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

export function comparePublicPostsKeys(
  a: PublicPostsCursor,
  b: PublicPostsCursor
): number {
  if (a.publishDateMs !== b.publishDateMs) {
    return a.publishDateMs - b.publishDateMs;
  }
  return comparePublicPostIds(a.id, b.id);
}

export function encodePublicPostsCursor(post: {
  publishDate: Date | string;
  id: string;
}): string {
  const publishDate =
    post.publishDate instanceof Date
      ? post.publishDate
      : new Date(post.publishDate);
  if (Number.isNaN(publishDate.getTime())) {
    throw new BadRequestException('Cannot encode cursor without a publishDate');
  }
  return Buffer.from(
    JSON.stringify({ v: 1, d: publishDate.toISOString(), i: post.id }),
    'utf8'
  ).toString('base64url');
}

export function decodePublicPostsCursor(cursor: string): PublicPostsCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { v?: unknown; d?: unknown; i?: unknown };
    if (
      parsed?.v !== 1 ||
      typeof parsed.d !== 'string' ||
      typeof parsed.i !== 'string' ||
      !parsed.i
    ) {
      throw new Error('invalid cursor payload');
    }
    const publishDateMs = Date.parse(parsed.d);
    if (!Number.isFinite(publishDateMs)) {
      throw new Error('invalid cursor date');
    }
    return { publishDateMs, id: parsed.i };
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
}

/**
 * Cursors returned by the original public listing were numeric offsets. Keep
 * accepting them (and numeric strings from query parsing) so in-flight clients
 * and stored cursors continue to work; the legacy numeric offset is still
 * returned in `cursor`, while new responses also expose the opaque keyset
 * cursor as the additive `nextCursor` field.
 */
export function parseLegacyPublicPostsOffset(
  cursor: string | number | null | undefined
): number | null {
  if (cursor == null) {
    return null;
  }
  if (typeof cursor === 'number') {
    if (Number.isInteger(cursor) && cursor >= 0 && Number.isSafeInteger(cursor)) {
      if (cursor > PUBLIC_POSTS_LEGACY_MAX_OFFSET) {
        throw new BadRequestException('Legacy cursor offset is too large');
      }
      return cursor;
    }
    throw new BadRequestException('Invalid cursor');
  }
  if (/^\d+$/.test(cursor)) {
    const parsed = Number(cursor);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      if (parsed > PUBLIC_POSTS_LEGACY_MAX_OFFSET) {
        throw new BadRequestException('Legacy cursor offset is too large');
      }
      return parsed;
    }
  }
  return null;
}
