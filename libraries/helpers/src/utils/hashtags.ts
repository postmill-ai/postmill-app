const VALID_HASHTAG = /^[\p{L}\p{N}_]+$/u;

export const normalizeHashtags = (values: string[]) => {
  const seen = new Set<string>();
  const hashtags: string[] = [];

  for (const value of values) {
    const tag = value.trim().replace(/^#+/, '');
    if (!VALID_HASHTAG.test(tag)) continue;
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
