export const MAX_HASHTAG_SETS_PER_BRAND = 100;

const VALID_HASHTAG = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const HEX_COLOR_HASHTAG = /^(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/iu;

export const isValidHashtag = (value: string) => {
  const tag = value.trim().replace(/^#+/, '');
  return VALID_HASHTAG.test(tag) && !HEX_COLOR_HASHTAG.test(tag);
};

export const normalizeHashtags = (values: string[]) => {
  const seen = new Set<string>();
  const hashtags: string[] = [];

  for (const value of values) {
    const tag = value.trim().replace(/^#+/, '');
    if (!isValidHashtag(tag)) continue;
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hashtags.push(tag);
  }

  return hashtags;
};

export const parseHashtags = (value: string) =>
  normalizeHashtags(value.split(/[\s,]+/));

export const hashtagsToText = (values: string[]) =>
  normalizeHashtags(values)
    .map((tag) => `#${tag}`)
    .join(' ');
