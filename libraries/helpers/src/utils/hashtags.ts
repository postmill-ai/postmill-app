export const MAX_HASHTAG_SETS_PER_BRAND = 100;

const VALID_HASHTAG = /^(?=[\p{N}_]*\p{L})[\p{L}\p{N}_]+$/u;

export const isValidHashtag = (value: string) =>
  VALID_HASHTAG.test(value.trim().replace(/^#+/, ''));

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
