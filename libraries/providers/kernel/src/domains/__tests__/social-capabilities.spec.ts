import { describe, it, expect } from 'vitest';
import {
  PARENT_COMMENT_ANALYTICS_PROVIDER_IDS,
  PARENT_COMMENT_PROVIDER_IDS,
  PROVIDER_CAPABILITIES,
} from '../social-capabilities';

describe('PROVIDER_CAPABILITIES', () => {
  it('exposes the mastodon entry', () => {
    expect(PROVIDER_CAPABILITIES['mastodon']).toBeDefined();
  });

  it('distinguishes parent comments from standalone thread posts', () => {
    expect(PARENT_COMMENT_PROVIDER_IDS).toEqual([
      'linkedin',
      'linkedin-page',
      'reddit',
      'instagram',
      'instagram-standalone',
      'slack',
      'lemmy',
      'vk',
      'moltbook',
      'whop',
      'skool',
      'peertube',
    ]);
    expect(PARENT_COMMENT_ANALYTICS_PROVIDER_IDS).toEqual([
      'linkedin',
      'linkedin-page',
      'reddit',
      'instagram',
      'instagram-standalone',
      'facebook',
      'slack',
      'lemmy',
      'vk',
      'moltbook',
      'whop',
      'skool',
      'peertube',
    ]);
    expect(PROVIDER_CAPABILITIES['x'].threadChildrenAreComments).toBeUndefined();
    expect(
      PROVIDER_CAPABILITIES['threads'].threadChildrenAreComments
    ).toBeUndefined();
    // Facebook comment ids expose replies through `GET /{comment-id}/comments`,
    // so comment sync keeps them even though post analytics must skip them.
    expect(
      PROVIDER_CAPABILITIES['facebook'].threadChildrenAreComments
    ).toBeUndefined();
    expect(
      PROVIDER_CAPABILITIES['facebook'].threadChildrenAreAnalyticsComments
    ).toBe(true);
  });

  it('does not advertise the orphaned mastodon-custom identifier (6.8)', () => {
    // No kernel module registers `mastodon-custom`, so it must not appear in the
    // capability matrix — advertising it would resolve to `undefined` at runtime.
    expect(
      (PROVIDER_CAPABILITIES as Record<string, unknown>)['mastodon-custom']
    ).toBeUndefined();
  });

  it('does not advertise Medium comments — the adapter has no comment action', () => {
    // medium's adapter reports `commentsCapabilities.read === false` (no comment
    // sync, replies refused), so advertising `comments: true` put a Replies
    // badge and a comments entry in the public catalog that never worked.
    expect(PROVIDER_CAPABILITIES['medium'].comments).toBe(false);
  });

  it('does not advertise Discourse comments — the adapter has no comment action', () => {
    // Same drift as medium: Discourse only implements `comment()` (a reply into
    // the topic) and never overrides `commentsCapabilities`, so it cannot read
    // comments and the matrix must not advertise the inbox.
    expect(PROVIDER_CAPABILITIES['discourse'].comments).toBe(false);
  });
});
