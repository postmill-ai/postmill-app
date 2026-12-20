// Shared by the composer's link detection, the short-linking service, and the
// post-publish text sanitizers so they all recognize the same destinations.
//
// URLs may contain non-ASCII letters (for example `München` or a CJK slug),
// but cannot contain unescaped emoji or CJK punctuation. CJK prose is often
// glued directly to an ASCII URL without a space (`.../pageをご覧ください`), so
// CJK letters only join the URL at a segment boundary (after an ASCII URL
// delimiter or another CJK letter). That keeps `.../wiki/東京` whole while
// stopping `.../pageをご覧ください` before the glued text. The default pattern
// also stops at whitespace, quotes and the punctuation that separates adjacent
// text (`,` `;` `!`), then trims the punctuation that belongs to the
// surrounding sentence. That keeps balanced parentheses inside a URL
// (Wikipedia-style links) while leaving an unbalanced closing bracket, full
// stop, etc. in the text. It is also ReDoS-safe: every alternative consumes a
// single code point and trimming is a linear scan of the matched candidate.
const CJK_SCRIPT =
  '[\\p{Script_Extensions=Han}\\p{Script_Extensions=Hiragana}\\p{Script_Extensions=Katakana}\\p{Script_Extensions=Hangul}]';
const CJK_LETTER = `(?=[\\p{L}])${CJK_SCRIPT}`;
const NON_CJK_LETTER = `(?:(?!${CJK_SCRIPT})\\p{L}|\\p{M})`;
const ASCII_URL_CHAR = `[^\\s<>"',;!\\u0080-\\u{10FFFF}]`;
const URL_CHAR = `(?:${ASCII_URL_CHAR}|${NON_CJK_LETTER})`;
const URL_SEGMENT_BOUNDARY = `[/?=&#.:@%+,~_\\-]`;
const CJK_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|${CJK_SCRIPT})${CJK_LETTER}`;

export const linkRegex = () =>
  new RegExp(`https?:\\/\\/(?:${URL_CHAR}|${CJK_URL_CHAR})+`, 'gu');

// Short-link providers must receive the complete destination URL: `,`, `;` and
// `!` are valid inside paths and query strings (for example `?ids=1,2`). Keep
// them in the candidate unless they immediately introduce another `http(s)://`
// URL, in which case they still separate two adjacent links. Every alternative
// consumes one character (or one separator plus a lookahead), so matching stays
// linear and ReDoS-safe.
export const permissiveLinkRegex = () =>
  new RegExp(
    `https?:\\/\\/(?:${URL_CHAR}|${CJK_URL_CHAR}|[,;!](?!https?:\\/\\/))+`,
    'gu'
  );

const TRAILING_URL_PUNCTUATION = /[)\]}>.,;:!?'"<]$/;

const OPENING_FOR_CLOSING: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

const count = (text: string, char: string) => text.split(char).length - 1;

// Trim punctuation that ends the sentence, not the URL. A closing bracket stays
// when the URL opened it, e.g. https://en.wikipedia.org/wiki/Mercury_(planet).
const trimTrailingUrlPunctuation = (url: string) => {
  let end = url.length;
  const opened: Record<string, number> = {};
  const closed: Record<string, number> = {};

  for (const [closing, opening] of Object.entries(OPENING_FOR_CLOSING)) {
    opened[closing] = count(url, opening);
    closed[closing] = count(url, closing);
  }

  while (end > 0 && TRAILING_URL_PUNCTUATION.test(url[end - 1])) {
    const char = url[end - 1];
    if (char in OPENING_FOR_CLOSING) {
      if (opened[char] >= closed[char]) break;
      closed[char]--;
    }
    end--;
  }

  return url.slice(0, end);
};

const extractWith = (text: string | null | undefined, regex: RegExp) =>
  ((text || '').match(regex) ?? []).map(trimTrailingUrlPunctuation);

const replaceWith = (
  text: string,
  regex: RegExp,
  replacer: (url: string) => string
) =>
  text.replace(regex, (matchedUrl) => {
    const url = trimTrailingUrlPunctuation(matchedUrl);
    return `${replacer(url)}${matchedUrl.slice(url.length)}`;
  });

export function extractLinks(text?: string | null): string[] {
  return extractWith(text, linkRegex());
}

export function extractPermissiveLinks(text?: string | null): string[] {
  return extractWith(text, permissiveLinkRegex());
}

export function replaceLinks(
  text: string,
  replacer: (url: string) => string
): string {
  return replaceWith(text, linkRegex(), replacer);
}

export function replacePermissiveLinks(
  text: string,
  replacer: (url: string) => string
): string {
  return replaceWith(text, permissiveLinkRegex(), replacer);
}

export function hasLinks(text?: string | null): boolean {
  return !!(text || '').match(linkRegex());
}

export function stripLinks(text?: string | null): string {
  return (
    replaceLinks(text || '', () => '')
      // collapse the whitespace / empty anchor leftovers the removed link left behind
      .replace(/<a\b[^>]*>\s*<\/a>/gi, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ +\n/g, '\n')
      .trim()
  );
}
