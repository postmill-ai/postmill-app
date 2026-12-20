// Shared by the composer's link detection, the short-linking service, and the
// post-publish text sanitizers so they all recognize the same destinations.
//
// URLs may contain non-ASCII letters (for example `München` or a CJK slug),
// but cannot contain unescaped emoji or CJK punctuation. CJK prose is often
// glued directly to an ASCII URL without a space (`.../pageをご覧ください`), so
// non-Latin letters only join the URL at a segment boundary or as a
// continuation of the same script run. Latin extended letters are allowed
// anywhere. Kana prose (hiragana) never starts a URL run, so glued Japanese
// particles after a trailing delimiter stay outside the URL, while Han,
// Katakana and Hangul slugs after a segment delimiter (such as `/wiki/中文`)
// match whole. The default pattern also stops at whitespace, quotes and the
// punctuation that separates adjacent text (`,` `;` `!`), then trims the
// punctuation that belongs to the surrounding sentence. That keeps balanced
// parentheses inside a URL (Wikipedia-style links) while leaving an unbalanced
// closing bracket, full stop, etc. in the text. It is also ReDoS-safe: every
// alternative consumes a single code point and trimming is a linear scan of
// the matched candidate.
const scriptExtensions = (name: string) => `\\p{Script_Extensions=${name}}`;
const scriptClass = (name: string) => `[${scriptExtensions(name)}]`;
const letterOfScript = (name: string) =>
  `(?=[\\p{L}])${scriptExtensions(name)}`;
const LATIN_SCRIPT = scriptClass('Latin');
const HAN_SCRIPT = scriptClass('Han');
const KATAKANA_SCRIPT = scriptClass('Katakana');
const HANGUL_SCRIPT = scriptClass('Hangul');
const CJK_SCRIPT = `[${scriptExtensions('Han')}${scriptExtensions('Hiragana')}${scriptExtensions('Katakana')}${scriptExtensions('Hangul')}]`;
const URL_SEGMENT_BOUNDARY = `[/?=&#.:@%+,~_\\-]`;
const ASCII_URL_CHAR = `[^\\s<>"',;!\\u0080-\\u{10FFFF}]`;
const LATIN_URL_CHAR = `[${scriptExtensions('Latin')}\\p{M}]`;
const OTHER_NON_LATIN_LETTER = `(?:(?!${CJK_SCRIPT})(?!${LATIN_SCRIPT})\\p{L})`;
const OTHER_NON_LATIN_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|[^\\x00-\\x7F])${OTHER_NON_LATIN_LETTER}`;
// Japanese prose and slugs often mix Han and Katakana, so those two scripts may
// continue each other after a segment boundary. Hiragana is deliberately not
// included: hiragana glued after a URL (or after a Han slug) is almost always
// prose, not part of the destination.
const HAN_KATAKANA_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|${HAN_SCRIPT}|${KATAKANA_SCRIPT})${letterOfScript('Han')}`;
const KATAKANA_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|${HAN_SCRIPT}|${KATAKANA_SCRIPT})${letterOfScript('Katakana')}`;
const HANGUL_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|${HANGUL_SCRIPT})${letterOfScript('Hangul')}`;
const URL_CHAR = `(?:${ASCII_URL_CHAR}|${LATIN_URL_CHAR}|${OTHER_NON_LATIN_URL_CHAR}|${HAN_KATAKANA_URL_CHAR}|${KATAKANA_URL_CHAR}|${HANGUL_URL_CHAR})`;

export const linkRegex = () =>
  new RegExp(`https?:\\/\\/(?:${URL_CHAR})+`, 'gu');

// Short-link providers must receive the complete destination URL: `,`, `;` and
// `!` are valid inside paths and query strings (for example `?ids=1,2`). Keep
// them in the candidate unless they immediately introduce another `http(s)://`
// URL, in which case they still separate two adjacent links. Every alternative
// consumes one character (or one separator plus a lookahead), so matching stays
// linear and ReDoS-safe.
export const permissiveLinkRegex = () =>
  new RegExp(
    `https?:\\/\\/(?:${URL_CHAR}|[,;!](?!https?:\\/\\/))+`,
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
