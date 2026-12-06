import { describe, expect, it } from 'vitest';
import { hashtagsToText, normalizeHashtags, parseHashtags } from './hashtags';

describe('hashtag helpers', () => {
  it('normalizes leading hashes and deduplicates case-insensitively', () => {
    expect(normalizeHashtags(['#Launch', 'launch', '##day_2', 'bad-tag', '']))
      .toEqual(['Launch', 'day_2']);
  });

  it('parses manual whitespace and comma-separated input', () => {
    expect(parseHashtags('#one, #two\n#Three')).toEqual(['one', 'two', 'Three']);
    expect(hashtagsToText(['#one', 'two'])).toBe('#one #two');
  });

  it('rejects numeric and CSS-color-like tokens consistently', () => {
    expect(parseHashtags('#42 #1 #fff #abcdef #launch #day_2 #lancé')).toEqual([
      'launch',
      'day_2',
      'lancé',
    ]);
    expect(hashtagsToText(['#42', '#fff', '#valid'])).toBe('#valid');
  });
});
