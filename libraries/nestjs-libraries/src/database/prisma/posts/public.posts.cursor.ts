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

export function comparePublicPostsKeys(
  a: PublicPostsCursor,
  b: PublicPostsCursor
): number {
  if (a.publishDateMs !== b.publishDateMs) {
    return a.publishDateMs - b.publishDateMs;
  }
  return a.id.localeCompare(b.id);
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
 * Cursors returned before keyset pagination were numeric offsets. Keep
 * accepting them (and numeric strings from query parsing) so in-flight clients
 * and stored cursors continue to work; new responses always emit opaque keyset
 * cursors.
 */
export function parseLegacyPublicPostsOffset(
  cursor: string | number | null | undefined
): number | null {
  if (cursor == null) {
    return null;
  }
  if (typeof cursor === 'number') {
    if (Number.isInteger(cursor) && cursor >= 0 && Number.isSafeInteger(cursor)) {
      return cursor;
    }
    throw new BadRequestException('Invalid cursor');
  }
  if (/^\d+$/.test(cursor)) {
    const parsed = Number(cursor);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}
