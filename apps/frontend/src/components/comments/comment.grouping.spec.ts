import { describe, it, expect } from 'vitest';
import { groupCommentsByPost } from './comment.grouping';

const comment = (
  id: string,
  postId: string | undefined,
  createdAt: string,
  content = 'post'
) => ({
  id,
  platformCreatedAt: createdAt,
  post: postId ? { id: postId, content } : undefined,
});

describe('groupCommentsByPost', () => {
  it('groups replies under their post and drops empty groups', () => {
    const groups = groupCommentsByPost([
      comment('c1', 'p1', '2024-01-02T10:00:00Z'),
      comment('c2', 'p1', '2024-01-01T10:00:00Z'),
      comment('c3', 'p2', '2024-01-03T10:00:00Z'),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.key === 'p1')?.comments.map((c) => c.id)).toEqual([
      'c1',
      'c2',
    ]);
  });

  it('orders groups by newest activity, not by the first row seen', () => {
    const groups = groupCommentsByPost([
      comment('old', 'p1', '2024-01-01T10:00:00Z'),
      comment('new', 'p2', '2024-01-05T10:00:00Z'),
      // p1's newest reply is newer than p2's, so p1 must move to the top.
      comment('p1-newest', 'p1', '2024-01-06T10:00:00Z'),
    ]);

    expect(groups.map((g) => g.key)).toEqual(['p1', 'p2']);
    expect(groups[0].comments.map((c) => c.id)).toEqual(['p1-newest', 'old']);
  });

  it('preserves API priority order and date tie-breaking when requested', () => {
    const groups = groupCommentsByPost(
      [
        comment('high-older', 'p1', '2024-01-01T10:00:00Z'),
        comment('low-newer', 'p2', '2024-01-05T10:00:00Z'),
        comment('low-older', 'p1', '2024-01-03T10:00:00Z'),
      ],
      true
    );

    expect(groups.map((g) => g.key)).toEqual(['p1', 'p2']);
    expect(groups[0].comments.map((c) => c.id)).toEqual([
      'high-older',
      'low-older',
    ]);
  });

  it('keeps comments with no post preview in one fallback group', () => {
    const groups = groupCommentsByPost([
      comment('a', undefined, '2024-01-01T10:00:00Z'),
      comment('b', undefined, '2024-01-02T10:00:00Z'),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('unknown-post');
    expect(groups[0].comments.map((c) => c.id)).toEqual(['b', 'a']);
  });
});
