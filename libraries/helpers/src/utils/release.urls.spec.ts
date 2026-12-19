import { describe, it, expect } from 'vitest';
import {
  formatReleaseUrlsWithDestinations,
  releaseUrlDestinationLabel,
  splitReleaseUrls,
} from './release.urls';

describe('splitReleaseUrls', () => {
  it('returns an empty list for missing or non-string values', () => {
    expect(splitReleaseUrls(undefined)).toEqual([]);
    expect(splitReleaseUrls(null)).toEqual([]);
    expect(splitReleaseUrls('')).toEqual([]);
    expect(splitReleaseUrls('missing')).toEqual([]);
  });

  it('keeps a single URL as-is', () => {
    expect(splitReleaseUrls('https://x.com/user/status/1')).toEqual([
      'https://x.com/user/status/1',
    ]);
  });

  it('splits a comma-joined list into separate http(s) URLs', () => {
    expect(
      splitReleaseUrls(
        'https://www.reddit.com/r/a/comments/1/post/,https://www.reddit.com/r/b/comments/2/post/'
      )
    ).toEqual([
      'https://www.reddit.com/r/a/comments/1/post/',
      'https://www.reddit.com/r/b/comments/2/post/',
    ]);
  });

  it('trims whitespace and ignores non-http entries', () => {
    expect(
      splitReleaseUrls(
        ' https://a.example/post/1 , javascript:alert(1),https://b.example/post/2 '
      )
    ).toEqual(['https://a.example/post/1', 'https://b.example/post/2']);
  });

  it('keeps an encoded comma inside a single URL', () => {
    expect(
      splitReleaseUrls('https://a.example/search?q=one%2Ctwo%2Cthree')
    ).toEqual(['https://a.example/search?q=one%2Ctwo%2Cthree']);
  });

  it('deduplicates repeated permalinks', () => {
    expect(
      splitReleaseUrls('https://a.example/1,https://a.example/1')
    ).toEqual(['https://a.example/1']);
  });
});

describe('releaseUrlDestinationLabel', () => {
  it('labels a Reddit permalink with its subreddit', () => {
    expect(
      releaseUrlDestinationLabel(
        'https://www.reddit.com/r/selfhosted/comments/abc123/post/'
      )
    ).toBe('r/selfhosted');
  });

  it('does not label a Warpcast permalink with its author', () => {
    expect(
      releaseUrlDestinationLabel('https://warpcast.com/alice/0xabc')
    ).toBeNull();
  });

  it('returns null when the URL does not encode a destination', () => {
    expect(releaseUrlDestinationLabel('https://lemmy.world/post/123')).toBeNull();
    expect(releaseUrlDestinationLabel('not-a-url')).toBeNull();
  });
});

describe('formatReleaseUrlsWithDestinations', () => {
  it('names each destination alongside its release URL', () => {
    expect(
      formatReleaseUrlsWithDestinations(
        'https://www.reddit.com/r/one/comments/abc123/post/,https://www.reddit.com/r/two/comments/def456/post/'
      )
    ).toBe(
      'r/one (https://www.reddit.com/r/one/comments/abc123/post/), r/two (https://www.reddit.com/r/two/comments/def456/post/)'
    );
  });

  it('falls back to the URL when no destination is encoded and ignores invalid values', () => {
    expect(
      formatReleaseUrlsWithDestinations(
        'https://warpcast.com/alice/0xabc, not-a-url'
      )
    ).toBe('https://warpcast.com/alice/0xabc');
    expect(formatReleaseUrlsWithDestinations(undefined)).toBe('');
  });
});
