import { describe, expect, it } from 'vitest';
import { isLegacyLinkedinCommentId } from './social-legacy-comments';

describe('isLegacyLinkedinCommentId', () => {
  it.each([
    'urn:li:share:123',
    'urn:li:ugcPost:123',
    'urn:li:activity:123',
  ])('detects the pre-v1.7.0 parent post URN %s', (value) => {
    expect(isLegacyLinkedinCommentId(value)).toBe(true);
  });

  it.each([
    'comment-123',
    'urn:li:comment:(urn:li:activity:123,456)',
    '',
    null,
    undefined,
  ])('does not flag a real comment id (%s)', (value) => {
    expect(isLegacyLinkedinCommentId(value as string)).toBe(false);
  });
});
