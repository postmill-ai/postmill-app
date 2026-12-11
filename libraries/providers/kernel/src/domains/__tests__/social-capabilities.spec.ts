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
});
