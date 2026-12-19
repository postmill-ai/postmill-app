// Shared by the composer's link detection, the short-linking service, and the
// post-publish text sanitizers so they all recognize the same destinations.
//
// The default pattern deliberately stops at whitespace, quotes, non-ASCII
// characters (which cannot appear unescaped in a URL — CJK text and emoji
// commonly follow a link without a space) and the punctuation that separates
// adjacent text (`,` `;` `!`), then trims the punctuation that belongs to the
// surrounding sentence. That keeps balanced parentheses inside a URL
// (Wikipedia-style links) while leaving an unbalanced closing bracket, full
// stop, etc. in the text. It is also ReDoS-safe: the only quantifier is a
// single greedy character class, and trimming is a linear scan of the matched
// candidate.
export const linkRegex = () => /https?:\/\/[^\s<>"',;!\u0080-\uFFFF]+/g;

// Short-link providers must receive the complete destination URL: `,`, `;` and
// `!` are valid inside paths and query strings (for example `?ids=1,2`). Keep
// them in the candidate unless they immediately introduce another `http(s)://`
// URL, in which case they still separate two adjacent links. Every alternative
// consumes one character (or one separator plus a lookahead), so matching stays
// linear and ReDoS-safe.
export const permissiveLinkRegex = () =>
  /https?:\/\/(?:[^\s<>"',;!\u0080-\uFFFF]|[,;!](?!https?:\/\/))+/g;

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
