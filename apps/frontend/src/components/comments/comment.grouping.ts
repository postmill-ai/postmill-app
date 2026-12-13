export interface GroupableInboxComment {
  id: string;
  platformCreatedAt: string;
  post?: {
    id?: string;
    content?: string;
    publishDate?: string;
    brandId?: string | null;
    brand?: { id: string; name?: string | null } | null;
    integration?: {
      name: string;
      providerIdentifier: string;
      picture?: string;
    };
  } | null;
}

export interface InboxCommentGroup<T extends GroupableInboxComment> {
  key: string;
  post?: T['post'];
  comments: T[];
  /** Newest comment timestamp in the group — the default group order key. */
  latestAt: number;
}

/**
 * Group a flat, already-loaded inbox page (or accumulated pages) by post.
 *
 * By default, groups are ordered by their newest comment (newest activity first)
 * and the comments inside each group keep that same newest-first order. When
 * preserveOrder is true, first-seen group order and incoming comment order are
 * retained for API-sorted priority/date results. Comments whose post preview is
 * missing share one fallback group so nothing is dropped.
 */
export function groupCommentsByPost<T extends GroupableInboxComment>(
  comments: T[],
  preserveOrder = false
): InboxCommentGroup<T>[] {
  const groups = new Map<string, InboxCommentGroup<T>>();

  for (const comment of comments) {
    const key = comment.post?.id ?? 'unknown-post';
    const existing = groups.get(key);
    const timestamp = Date.parse(comment.platformCreatedAt) || 0;

    if (existing) {
      existing.comments.push(comment);
      existing.latestAt = Math.max(existing.latestAt, timestamp);
      if (!existing.post && comment.post) existing.post = comment.post;
    } else {
      groups.set(key, {
        key,
        post: comment.post ?? undefined,
        comments: [comment],
        latestAt: timestamp,
      });
    }
  }

  if (preserveOrder) return Array.from(groups.values());

  for (const group of groups.values()) {
    group.comments.sort(
      (a, b) =>
        (Date.parse(b.platformCreatedAt) || 0) -
        (Date.parse(a.platformCreatedAt) || 0)
    );
  }

  return Array.from(groups.values()).sort((a, b) => b.latestAt - a.latestAt);
}
