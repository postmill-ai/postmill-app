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

  it('requires a letter while allowing digits and CSS-color-like words', () => {
    expect(
      parseHashtags(
        '#42 #1 #_ #coffee #cafe #beef #dad #feed #decade #fff #100DaysOfCode #5G #3Dprinting #2026goals #launch #lancé'
      )
    ).toEqual([
      'coffee',
      'cafe',
      'beef',
      'dad',
      'feed',
      'decade',
      'fff',
      '100DaysOfCode',
      '5G',
      '3Dprinting',
      '2026goals',
      'launch',
      'lancé',
    ]);
    expect(hashtagsToText(['#42', '#1', '#fff', '#valid'])).toBe('#fff #valid');
  });
});
