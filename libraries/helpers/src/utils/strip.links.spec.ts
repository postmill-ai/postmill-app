import { describe, expect, it } from 'vitest';
import { hasLinks, linkRegex, stripLinks } from './strip.links';

describe('hasLinks', () => {
  it('detects URLs regardless of top-level-domain length', () => {
    expect(hasLinks('Read https://example.technology/path')).toBe(true);
    expect(hasLinks('https://example.software')).toBe(true);
  });

  it('still detects URLs with short top-level domains', () => {
    expect(hasLinks('Read https://example.com/path')).toBe(true);
  });

  it('returns false when the text has no URL', () => {
    expect(hasLinks('hello world')).toBe(false);
    expect(hasLinks(undefined)).toBe(false);
  });
});

describe('stripLinks', () => {
  it('removes URLs with long top-level domains', () => {
    expect(stripLinks('Read https://example.technology/path now')).toBe(
      'Read now'
    );
    expect(stripLinks('https://example.software')).toBe('');
  });

  it('removes URLs with short top-level domains', () => {
    expect(stripLinks('Read https://example.com/path now')).toBe('Read now');
  });
});

describe('linkRegex', () => {
  it('matches the full URL for long top-level domains', () => {
    expect(
      'see https://example.technology/path?q=1 then'.match(linkRegex())?.[0]
    ).toBe('https://example.technology/path?q=1');
  });
});
