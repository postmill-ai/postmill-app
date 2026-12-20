// Shared by the composer's link detection, the short-linking service, and the
// post-publish text sanitizers so they all recognize the same destinations.
//
// URLs may contain non-ASCII letters (for example `München`, a Unicode hostname
// or a CJK slug), but cannot contain unescaped emoji or CJK punctuation.
// Non-Latin letters join the URL in hostname labels (after `://`, `.` or `-`),
// after a delimiter that introduces a path segment, query value, fragment,
// namespace segment or handle, or as a continuation of the same run; Latin
// extended letters are allowed anywhere. This keeps `.../wiki/中文`,
// `.../wiki/お知らせ`, `?q=こんにちは`, `https://пример.рф/путь` and
// `.../Москва#История` whole while stopping glued prose
// (`.../pageをご覧ください`). A non-ASCII run immediately after an ASCII host's
// authority slash or after a root `?` is treated as prose, which keeps
// `https://example.com/查看详情` from shortening the wrong destination.
// The default pattern also stops at whitespace, quotes and the punctuation that
// separates adjacent text (`,` `;` `!`), then trims the punctuation that
// belongs to the surrounding sentence. That keeps balanced parentheses inside a
// URL (Wikipedia-style links) while leaving an unbalanced closing bracket, full
// stop, etc. in the text. It is also ReDoS-safe: every alternative consumes a
// single code point and trimming is a linear scan of the matched candidate.
const scriptExtensions = (name: string) => `\\p{Script_Extensions=${name}}`;
const LATIN_SCRIPT = `[${scriptExtensions('Latin')}]`;
const LATIN_URL_CHAR = `[${scriptExtensions('Latin')}\\p{M}]`;
const NON_LATIN_LETTER = `(?:(?!${LATIN_SCRIPT})\\p{L})`;
const ASCII_URL_CHAR = `[^\\s<>"',;!\\u0080-\\u{10FFFF}]`;
const URL_SEGMENT_BOUNDARY = `[/?=&#.:@%+,~_\\-]`;
const NON_LATIN_URL_CHAR = `(?<=${URL_SEGMENT_BOUNDARY}|${NON_LATIN_LETTER})${NON_LATIN_LETTER}`;
const URL_CHAR = `(?:${ASCII_URL_CHAR}|${LATIN_URL_CHAR}|${NON_LATIN_URL_CHAR})`;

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

const LATIN_CHAR = /\p{Script_Extensions=Latin}/u;
const HIRAGANA_CHAR = /\p{Script_Extensions=Hiragana}/u;
const KATAKANA_CHAR = /\p{Script_Extensions=Katakana}/u;
const HAN_CHAR = /\p{Script_Extensions=Han}/u;
const HANGUL_CHAR = /\p{Script_Extensions=Hangul}/u;
const LETTER_CHAR = /\p{L}/u;
const MARK_CHAR = /\p{M}/u;
const QUERY_KEY_CHAR = /[A-Za-z0-9%._~-]/;

// A glued hiragana run that starts with a grammatical particle is nearly always
// Japanese prose after a URL (for example `.../page/をご覧ください`), not part
// of a slug. Prefer preserving the prose when the boundary is ambiguous.
const JAPANESE_PARTICLE_STARTERS = new Set([
  'を',
  'の',
  'に',
  'は',
  'が',
  'で',
  'と',
  'も',
  'へ',
  'や',
]);

type ScriptFamily =
  | 'Latin'
  | 'Hiragana'
  | 'Katakana'
  | 'SharedKana'
  | 'Han'
  | 'Hangul'
  | 'Cyrillic'
  | 'Thai'
  | 'Greek'
  | 'Arabic'
  | 'Hebrew'
  | 'Other';

const scriptFamily = (char: string, codePoint: number): ScriptFamily => {
  if (LATIN_CHAR.test(char)) return 'Latin';
  const hiragana = HIRAGANA_CHAR.test(char);
  const katakana = KATAKANA_CHAR.test(char);
  // Shared Kana marks such as U+30FC (ー) and U+FF70 (ｰ) belong to both
  // Hiragana and Katakana. Keep them as continuations instead of treating
  // them as new Hiragana prose.
  if (hiragana && katakana) return 'SharedKana';
  if (hiragana) return 'Hiragana';
  if (katakana) return 'Katakana';
  if (HAN_CHAR.test(char)) return 'Han';
  if (HANGUL_CHAR.test(char)) return 'Hangul';
  if (codePoint >= 0x0400 && codePoint <= 0x052f) return 'Cyrillic';
  if (codePoint >= 0x0e00 && codePoint <= 0x0e7f) return 'Thai';
  if (codePoint >= 0x0370 && codePoint <= 0x03ff) return 'Greek';
  if (codePoint >= 0x0600 && codePoint <= 0x06ff) return 'Arabic';
  if (codePoint >= 0x0590 && codePoint <= 0x05ff) return 'Hebrew';
  return 'Other';
};

type UrlPhase = 'authority' | 'path' | 'query' | 'fragment';

type NonLatinRun = {
  family: ScriptFamily;
  startedWithHiragana: boolean;
};

const canContinueRun = (
  run: NonLatinRun,
  family: ScriptFamily,
  inAuthority: boolean
): boolean => {
  if (run.family === family) return true;
  if (inAuthority) {
    // Hostname labels are unambiguous URL text and can mix Han, hiragana and
    // katakana (for example `例え.jp`).
    return true;
  }
  if (family === 'SharedKana') {
    return (
      run.family === 'Hiragana' ||
      run.family === 'Katakana' ||
      run.family === 'Han' ||
      run.family === 'SharedKana'
    );
  }
  if (run.family === 'SharedKana') {
    return family === 'Hiragana' || family === 'Katakana' || family === 'Han';
  }
  if (run.startedWithHiragana) {
    return family === 'Han' || family === 'Katakana';
  }
  // Japanese slugs mix Han and Katakana, but hiragana after a Han/Katakana slug
  // is treated as glued prose.
  if (run.family === 'Han' || run.family === 'Katakana') {
    return family === 'Han' || family === 'Katakana';
  }
  return false;
};

const canStartNonLatinRun = (
  phase: UrlPhase,
  previousChar: string,
  previousPreviousChar: string,
  lastPathSlashAllowed: boolean,
  pathSegmentHasContent: boolean,
  pathHasContent: boolean,
  queryHasContent: boolean,
  authorityHasNonLatin: boolean
): boolean => {
  if (previousChar === '=') {
    if (
      QUERY_KEY_CHAR.test(previousPreviousChar) &&
      (phase === 'query' ||
        (phase === 'path' && pathSegmentHasContent))
    ) {
      return true;
    }
    return false;
  }
  if (previousChar === '/') {
    if (phase !== 'path') return false;
    // A non-Latin hostname can be followed by a non-Latin path after the
    // authority slash (`https://пример.рф/путь`); for ASCII hosts that slash
    // is still a prose boundary (`https://example.com/查看详情`).
    return lastPathSlashAllowed || authorityHasNonLatin;
  }
  if (previousChar === '&') {
    return phase === 'query' && queryHasContent;
  }
  if (previousChar === '?') {
    // A bare non-ASCII query value (for example `/search?запрос`) is only
    // accepted after a non-empty path; a root `/?` stays a prose boundary.
    return phase === 'query' && pathHasContent;
  }
  if (previousChar === '#') {
    return phase === 'fragment';
  }
  if (previousChar === ':' || previousChar === '@') {
    return (
      (phase === 'path' && pathSegmentHasContent) ||
      (phase === 'query' && queryHasContent) ||
      phase === 'fragment'
    );
  }
  if (
    previousChar === '-' ||
    previousChar === '_' ||
    previousChar === '~' ||
    previousChar === '+'
  ) {
    return (
      (phase === 'path' && pathSegmentHasContent) ||
      (phase === 'query' && queryHasContent)
    );
  }
  return false;
};

// Trim non-Latin prose glued to a URL after a delimiter (`.../查看详情`,
// `.../?查看详情`) while keeping legitimate non-Latin slugs/query values whole.
// Linear in the length of the URL candidate.
const trimGluedNonLatinProse = (url: string): string => {
  const schemeEnd = url.indexOf('://') + 3;
  if (schemeEnd < 3) return url;

  let phase: UrlPhase = 'authority';
  let pathSegmentHasContent = false;
  let pathHasContent = false;
  let lastPathSlashAllowed = false;
  let queryHasContent = false;
  let authorityHasNonLatin = false;
  let run: NonLatinRun | null = null;
  let previousChar = '';
  let previousPreviousChar = '';

  for (let index = schemeEnd; index < url.length; ) {
    const codePoint = url.codePointAt(index)!;
    const char = String.fromCodePoint(codePoint);
    const nextIndex = index + char.length;

    if (codePoint < 0x80) {
      run = null;
      if (phase === 'authority') {
        if (char === '/') {
          phase = 'path';
          pathSegmentHasContent = false;
          lastPathSlashAllowed = false;
        } else if (char === '?') {
          phase = 'query';
          queryHasContent = false;
          lastPathSlashAllowed = false;
        } else if (char === '#') {
          phase = 'fragment';
          lastPathSlashAllowed = false;
        }
      } else if (phase === 'path') {
        if (char === '/') {
          lastPathSlashAllowed = pathSegmentHasContent;
          pathSegmentHasContent = false;
        } else if (char === '?') {
          phase = 'query';
          queryHasContent = false;
          lastPathSlashAllowed = false;
        } else if (char === '#') {
          phase = 'fragment';
          lastPathSlashAllowed = false;
        } else {
          pathSegmentHasContent = true;
          pathHasContent = true;
          lastPathSlashAllowed = false;
        }
      } else if (phase === 'query') {
        if (char === '#') {
          phase = 'fragment';
          lastPathSlashAllowed = false;
        } else {
          queryHasContent = true;
          lastPathSlashAllowed = false;
        }
      } else {
        lastPathSlashAllowed = false;
      }
      previousPreviousChar = previousChar;
      previousChar = char;
      index = nextIndex;
      continue;
    }

    const isMark = MARK_CHAR.test(char);
    if (!isMark && !LETTER_CHAR.test(char)) {
      return url.slice(0, index);
    }
    const family = scriptFamily(char, codePoint);
    const isAuthority = phase === 'authority';
    if (isAuthority) authorityHasNonLatin = true;
    if (family === 'Latin' || isMark) {
      if (!isMark) run = null;
      if (phase === 'path') {
        pathSegmentHasContent = true;
        pathHasContent = true;
        lastPathSlashAllowed = false;
      } else if (phase === 'query') {
        queryHasContent = true;
        lastPathSlashAllowed = false;
      }
      previousPreviousChar = previousChar;
      previousChar = char;
      index = nextIndex;
      continue;
    }

    if (run && canContinueRun(run, family, isAuthority)) {
      if (phase === 'path') {
        pathSegmentHasContent = true;
        pathHasContent = true;
        lastPathSlashAllowed = false;
      } else if (phase === 'query') {
        queryHasContent = true;
        lastPathSlashAllowed = false;
      }
      previousPreviousChar = previousChar;
      previousChar = char;
      index = nextIndex;
      continue;
    }

    if (isAuthority) {
      // Non-Latin hostname labels may start after `://`, `.` or `-`.
      if (
        previousChar !== '' &&
        previousChar !== '.' &&
        previousChar !== '-'
      ) {
        return url.slice(0, index);
      }
    } else if (
      !canStartNonLatinRun(
        phase,
        previousChar,
        previousPreviousChar,
        lastPathSlashAllowed,
        pathSegmentHasContent,
        pathHasContent,
        queryHasContent,
        authorityHasNonLatin
      )
    ) {
      return url.slice(0, index);
    }
    if (
      !isAuthority &&
      family === 'Hiragana' &&
      JAPANESE_PARTICLE_STARTERS.has(char)
    ) {
      return url.slice(0, index);
    }

    run = { family, startedWithHiragana: family === 'Hiragana' };
    if (phase === 'path') {
      pathSegmentHasContent = true;
      pathHasContent = true;
      lastPathSlashAllowed = false;
    } else if (phase === 'query') {
      queryHasContent = true;
      lastPathSlashAllowed = false;
    }
    previousPreviousChar = previousChar;
    previousChar = char;
    index = nextIndex;
  }

  return url;
};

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

const cleanMatchedUrl = (matchedUrl: string) =>
  trimTrailingUrlPunctuation(trimGluedNonLatinProse(matchedUrl));

const extractWith = (text: string | null | undefined, regex: RegExp) =>
  ((text || '').match(regex) ?? []).map(cleanMatchedUrl);

const replaceWith = (
  text: string,
  regex: RegExp,
  replacer: (url: string) => string
) =>
  text.replace(regex, (matchedUrl) => {
    const url = cleanMatchedUrl(matchedUrl);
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
