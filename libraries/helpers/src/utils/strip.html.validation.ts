import striptags from 'striptags';
import DOMPurify from 'isomorphic-dompurify';
import { sanitizeTextStyleAttributes } from './text.style';

/**
 * Normalize an HTML fragment. isomorphic-dompurify runs in both Node and the
 * browser, so the helper stays client-safe and never pulls a Node-only parser
 * into frontend bundles.
 */
export const normalizeHtml = (html: string): string => {
  // Explicit allow-list: these tags + attributes are what the downstream
  // `stripHtmlValidation` branches need (mentions, html/markdown/normal paths).
  // `false` does NOT mean "allow all" in DOMPurify, so a concrete list is
  // required to avoid silently stripping spans, mention attributes, etc.
  const config: any = {
    ALLOWED_TAGS: [
      'a',
      'br',
      'h1',
      'h2',
      'h3',
      'li',
      'p',
      'span',
      'strong',
      'em',
      's',
      'code',
      'u',
      'ul',
    ],
    ALLOWED_ATTR: [
      'href',
      'data-mention-id',
      'data-mention-name',
      'data-text-style',
    ],
  };
  return sanitizeTextStyleAttributes(String(DOMPurify.sanitize(html, config)));
};

/**
 * Turn hard breaks into newlines. Applied after block/list newline
 * normalization, so the structural newlines introduced by `<p>`/`<li>` are
 * still collapsed while Shift+Enter breaks are preserved.
 */
const convertHardBreaks = (html: string): string =>
  html.replace(/<br\s*\/?>/gi, '\n');

const bold = {
  a: '𝗮',
  b: '𝗯',
  c: '𝗰',
  d: '𝗱',
  e: '𝗲',
  f: '𝗳',
  g: '𝗴',
  h: '𝗵',
  i: '𝗶',
  j: '𝗷',
  k: '𝗸',
  l: '𝗹',
  m: '𝗺',
  n: '𝗻',
  o: '𝗼',
  p: '𝗽',
  q: '𝗾',
  r: '𝗿',
  s: '𝘀',
  t: '𝘁',
  u: '𝘂',
  v: '𝘃',
  w: '𝘄',
  x: '𝘅',
  y: '𝘆',
  z: '𝘇',
  A: '𝗔',
  B: '𝗕',
  C: '𝗖',
  D: '𝗗',
  E: '𝗘',
  F: '𝗙',
  G: '𝗚',
  H: '𝗛',
  I: '𝗜',
  J: '𝗝',
  K: '𝗞',
  L: '𝗟',
  M: '𝗠',
  N: '𝗡',
  O: '𝗢',
  P: '𝗣',
  Q: '𝗤',
  R: '𝗥',
  S: '𝗦',
  T: '𝗧',
  U: '𝗨',
  V: '𝗩',
  W: '𝗪',
  X: '𝗫',
  Y: '𝗬',
  Z: '𝗭',
  '1': '𝟭',
  '2': '𝟮',
  '3': '𝟯',
  '4': '𝟰',
  '5': '𝟱',
  '6': '𝟲',
  '7': '𝟳',
  '8': '𝟴',
  '9': '𝟵',
  '0': '𝟬',
};

const underlineMap = {
  a: 'a̲',
  b: 'b̲',
  c: 'c̲',
  d: 'd̲',
  e: 'e̲',
  f: 'f̲',
  g: 'g̲',
  h: 'h̲',
  i: 'i̲',
  j: 'j̲',
  k: 'k̲',
  l: 'l̲',
  m: 'm̲',
  n: 'n̲',
  o: 'o̲',
  p: 'p̲',
  q: 'q̲',
  r: 'r̲',
  s: 's̲',
  t: 't̲',
  u: 'u̲',
  v: 'v̲',
  w: 'w̲',
  x: 'x̲',
  y: 'y̲',
  z: 'z̲',
  A: 'A̲',
  B: 'B̲',
  C: 'C̲',
  D: 'D̲',
  E: 'E̲',
  F: 'F̲',
  G: 'G̲',
  H: 'H̲',
  I: 'I̲',
  J: 'J̲',
  K: 'K̲',
  L: 'L̲',
  M: 'M̲',
  N: 'N̲',
  O: 'O̲',
  P: 'P̲',
  Q: 'Q̲',
  R: 'R̲',
  S: 'S̲',
  T: 'T̲',
  U: 'U̲',
  V: 'V̲',
  W: 'W̲',
  X: 'X̲',
  Y: 'Y̲',
  Z: 'Z̲',
  '1': '1̲',
  '2': '2̲',
  '3': '3̲',
  '4': '4̲',
  '5': '5̲',
  '6': '6̲',
  '7': '7̲',
  '8': '8̲',
  '9': '9̲',
  '0': '0̲',
};

const createUnicodeMap = (
  uppercaseStart: number,
  lowercaseStart: number,
  digitStart?: number
): Record<string, string> => {
  const entries: Array<[string, string]> = [];
  for (let index = 0; index < 26; index += 1) {
    entries.push([
      String.fromCharCode(65 + index),
      String.fromCodePoint(uppercaseStart + index),
    ]);
    entries.push([
      String.fromCharCode(97 + index),
      String.fromCodePoint(lowercaseStart + index),
    ]);
  }
  if (digitStart !== undefined) {
    for (let index = 0; index < 10; index += 1) {
      entries.push([
        String.fromCharCode(48 + index),
        String.fromCodePoint(digitStart + index),
      ]);
    }
  }
  return Object.fromEntries(entries);
};

const italic = createUnicodeMap(0x1d608, 0x1d622);
const boldItalic = createUnicodeMap(0x1d63c, 0x1d656);
const monospace = createUnicodeMap(0x1d670, 0x1d68a, 0x1d7f6);
const script = {
  ...createUnicodeMap(0x1d49c, 0x1d4b6),
  B: 'ℬ',
  E: 'ℰ',
  F: 'ℱ',
  H: 'ℋ',
  I: 'ℐ',
  L: 'ℒ',
  M: 'ℳ',
  R: 'ℛ',
  e: 'ℯ',
  g: 'ℊ',
  o: 'ℴ',
};
const smallCaps: Record<string, string> = {
  a: 'ᴀ',
  b: 'ʙ',
  c: 'ᴄ',
  d: 'ᴅ',
  e: 'ᴇ',
  f: 'ꜰ',
  g: 'ɢ',
  h: 'ʜ',
  i: 'ɪ',
  j: 'ᴊ',
  k: 'ᴋ',
  l: 'ʟ',
  m: 'ᴍ',
  n: 'ɴ',
  o: 'ᴏ',
  p: 'ᴘ',
  q: 'ꞯ',
  r: 'ʀ',
  s: 'ꜱ',
  t: 'ᴛ',
  u: 'ᴜ',
  v: 'ᴠ',
  w: 'ᴡ',
  y: 'ʏ',
  z: 'ᴢ',
};

const alphabetMaps: Record<string, Record<string, string>> = {
  bold,
  italic,
  boldItalic,
  script,
  smallCaps,
  monospace,
};

export const stripHtmlValidation = (
  type: 'none' | 'normal' | 'markdown' | 'html',
  val: string,
  replaceBold = false,
  none = false,
  plain = false,
  convertMentionFunction?: (idOrHandle: string, name: string) => string
): string => {
  if (plain) {
    return val;
  }

  const value = normalizeHtml(val);

  if (type === 'none') {
    return striptags(value)
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&amp;/gi, '&');
  }

  if (type === 'html') {
    return striptags(convertMention(value, convertMentionFunction), [
      'ul',
      'li',
      'h1',
      'h2',
      'h3',
      'p',
      'strong',
      'em',
      's',
      'code',
      'u',
      'a',
    ])
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&amp;/gi, '&');
  }

  if (type === 'markdown') {
    return striptags(
      convertMention(
        value
          .replace(/<h1>([.\s\S]*?)<\/h1>/g, (match, p1) => {
            return `<h1># ${p1}</h1>\n`;
          })
          .replace(/&nbsp;/gi, ' ')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/&amp;/gi, '&')
          .replace(/<h2>([.\s\S]*?)<\/h2>/g, (match, p1) => {
            return `<h2>## ${p1}</h2>\n`;
          })
          .replace(/<h3>([.\s\S]*?)<\/h3>/g, (match, p1) => {
            return `<h3>### ${p1}</h3>\n`;
          })
          .replace(/<u>([.\s\S]*?)<\/u>/g, (match, p1) => {
            return `<u>__${p1}__</u>`;
          })
          .replace(/<strong>([.\s\S]*?)<\/strong>/g, (match, p1) => {
            return `<strong>**${p1}**</strong>`;
          })
          .replace(/<em>([.\s\S]*?)<\/em>/g, (match, p1) => {
            return `<em>*${p1}*</em>`;
          })
          .replace(/<s>([.\s\S]*?)<\/s>/g, (match, p1) => {
            return `<s>~~${p1}~~</s>`;
          })
          .replace(/<code>([.\s\S]*?)<\/code>/g, (match, p1) => {
            return `<code>\`${p1}\`</code>`;
          })
          .replace(/<li.*?>([.\s\S]*?)<\/li.*?>/gm, (match, p1) => {
            return `<li>- ${p1.replace(/\n/gm, '')}</li>`;
          })
          .replace(/<p>([.\s\S]*?)<\/p>/g, (match, p1) => {
            return `<p>${p1}</p>\n`;
          })
          .replace(
            /<a.*?href="([.\s\S]*?)".*?>([.\s\S]*?)<\/a>/g,
            (match, p1, p2) => {
              return `<a href="${p1}">[${p2}](${p1})</a>`;
            }
          ),
        convertMentionFunction
      )
    )
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<');
  }

  if (value.indexOf('<p>') === -1 && !none) {
    return value;
  }

  const html = (value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/^<p[^>]*>/i, '')
    .replace(/<p[^>]*>/gi, '\n')
    .replace(/<\/p>/gi, '');

  if (none) {
    return striptags(convertHardBreaks(html))
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<');
  }

  if (replaceBold) {
    const processedHtml = convertMention(
      convertToAscii(
        convertHardBreaks(
          html
            .replace(
              /<a.*?href="([.\s\S]*?)".*?>([.\s\S]*?)<\/a>/g,
              (match, p1, p2) => {
                return `<a href="${p1}">${p1}</a>`;
              }
            )
            .replace(/<ul>/, '\n<ul>')
            .replace(/<\/ul>\n/, '</ul>')
            .replace(/<li.*?>([.\s\S]*?)<\/li.*?>/gm, (match, p1) => {
              return `<li><p>- ${p1.replace(/\n/gm, '')}\n</p></li>`;
            })
        )
      ),
      convertMentionFunction
    );

    return striptags(processedHtml)
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/&𝗹𝘁;/gi, '<')
      .replace(/&𝗴𝘁;/gi, '>')
      .replace(/&g̲t̲;/gi, '>')
      .replace(/&l̲t̲;/gi, '<');
  }

  // Strip all other tags
  return striptags(convertHardBreaks(html), ['ul', 'li', 'h1', 'h2', 'h3'])
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<');
};

/**
 * Replace mentions with a caller-provided rendering.
 *
 * The opening tag must be the one that owns `data-mention-id`: a loose
 * `.*?` here starts at any earlier `<span>` and swallows the text between it
 * and the mention (a styled word before a mention used to disappear).
 */
export const replaceMentionSpans = (
  value: string,
  replace: (idOrHandle: string, name: string) => string
): string =>
  value.replace(
    /<span\b[^>]*\bdata-mention-id="([^"]*)"[^>]*>([\s\S]*?)<\/span>/gi,
    (_match, id: string, name: string) => replace(id, name)
  );

export const convertMention = (
  value: string,
  process?: (idOrHandle: string, name: string) => string
) => {
  if (!process) {
    return value;
  }

  return replaceMentionSpans(
    value,
    (id, name) => `<span>` + process(id, name) + `</span>`
  );
};

/**
 * Script and small caps have no native Markdown/HTML equivalent, so the
 * publish path falls back to plain text for those channels. Previews render
 * through the normal (Unicode) converter, so they must drop these two spans
 * first or they show styling the published post will not carry.
 */
export const stripUnsupportedTextStyles = (
  value: string,
  editor: string | undefined
): string => {
  if (editor !== 'markdown' && editor !== 'html') {
    return value;
  }

  return value.replace(
    /<span\b[^>]*\bdata-text-style\s*=\s*(["'])(?:script|small-caps)\1[^>]*>([\s\S]*?)<\/span>/gi,
    (_match, _quote: string, inner: string) => inner
  );
};

type ActiveTextMark = {
  tag: string;
  styles: string[];
};

const stylesForOpeningTag = (tag: string): ActiveTextMark | null => {
  const tagName = tag.match(/^<([a-z0-9]+)\b/i)?.[1]?.toLowerCase();
  if (!tagName) {
    return null;
  }

  const styles =
    tagName === 'strong'
      ? ['bold']
      : tagName === 'em'
        ? ['italic']
        : tagName === 'u'
          ? ['underline']
          : tagName === 's'
            ? ['strikethrough']
            : tagName === 'code'
              ? ['monospace']
              : tagName === 'span'
                ? [
                    tag.match(
                      /data-text-style\s*=\s*(["'])(script|small-caps)\1/i
                    )?.[2] || '',
                  ].filter(Boolean)
                : [];

  return styles.length ? { tag: tagName, styles } : null;
};

const convertStyledCharacter = (char: string, styles: Set<string>): string => {
  const alphabetStyle = styles.has('script')
    ? 'script'
    : styles.has('small-caps')
      ? 'smallCaps'
      : styles.has('monospace')
        ? 'monospace'
        : styles.has('bold') && styles.has('italic')
          ? 'boldItalic'
          : styles.has('bold')
            ? 'bold'
            : styles.has('italic')
              ? 'italic'
              : undefined;

  let converted = alphabetStyle
    ? alphabetMaps[alphabetStyle][char] || char
    : char;
  if (underlineMap[char as keyof typeof underlineMap]) {
    if (styles.has('underline')) {
      converted += '̲';
    }
    if (styles.has('strikethrough')) {
      converted += '̶';
    }
  }
  return converted;
};

// Tokens that must survive styling untouched. The email local part and domain
// labels are bounded to their RFC sizes: an unbounded `+` here rescans the
// rest of an unbroken token from every position and turns conversion
// quadratic (an 80k-character caption took ~28s before the bound).
const UNCONVERTED_TEXT_TOKENS =
  /&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|https?:\/\/[^\s<>"']+|(?<![\p{L}\p{N}_.@/-])www\.[^\s<>"']+|[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,10}|(?<![\p{L}\p{N}_@])@[\p{L}\p{N}._-]+|(?<![\p{L}\p{N}_#])#[\p{L}\p{N}_]+/giu;

const INLINE_TEXT_TAGS = new Set([
  'a',
  'code',
  'em',
  's',
  'span',
  'strong',
  'u',
]);

type ProtectedTextRange = {
  start: number;
  end: number;
};

type ParsedHtmlToken = {
  value: string;
  styles: Set<string> | null;
  inline: boolean;
};

const convertStyledCharacters = (value: string, styles: Set<string>): string =>
  Array.from(value, (char) => convertStyledCharacter(char, styles)).join('');

const convertStyledText = (
  value: string,
  styles: Set<string>,
  protectedRanges: ProtectedTextRange[]
): string => {
  let converted = '';
  let lastIndex = 0;

  for (const range of protectedRanges) {
    converted += convertStyledCharacters(
      value.slice(lastIndex, range.start),
      styles
    );
    converted += value.slice(range.start, range.end);
    lastIndex = range.end;
  }

  return (
    converted + convertStyledCharacters(value.slice(lastIndex), styles)
  );
};

export const convertToAscii = (value: string): string => {
  const openTags: Array<{ tag: string; mark: ActiveTextMark | null }> = [];
  const currentStyles = () =>
    new Set(openTags.flatMap((frame) => frame.mark?.styles || []));
  const tokens = value.match(/<\/?[a-z][^>]*>|[^<]+/gi) || [];
  const parsedTokens: ParsedHtmlToken[] = tokens.map((token) => {
    if (!token.startsWith('<')) {
      return {
        value: token,
        styles: currentStyles(),
        inline: true,
      };
    }

    const closingTag = token.match(/^<\/([a-z0-9]+)\s*>/i);
    if (closingTag) {
      const tagName = closingTag[1].toLowerCase();
      // Pop the frame this closing tag actually opened. A mention span has no
      // mark of its own; matching only by tag name used to pop the enclosing
      // style span instead and stop styling the text after the mention.
      const index = openTags.map((frame) => frame.tag).lastIndexOf(tagName);
      if (index !== -1) {
        openTags.splice(index, 1);
      }
      return { value: token, styles: null, inline: INLINE_TEXT_TAGS.has(tagName) };
    }

    const tagName = token.match(/^<([a-z0-9]+)\b/i)?.[1]?.toLowerCase() || '';
    if (tagName && tagName !== 'br' && !token.endsWith('/>')) {
      openTags.push({ tag: tagName, mark: stylesForOpeningTag(token) });
    }
    return { value: token, styles: null, inline: INLINE_TEXT_TAGS.has(tagName) };
  });

  const convertedTokens = parsedTokens.map((token) => token.value);
  let inlineRun: Array<{
    index: number;
    value: string;
    styles: Set<string>;
  }> = [];

  const flushInlineRun = () => {
    if (!inlineRun.length) {
      return;
    }

    const text = inlineRun.map((token) => token.value).join('');
    const protectedRanges = Array.from(
      text.matchAll(UNCONVERTED_TEXT_TOKENS),
      (match) => ({
        start: match.index,
        end: match.index + match[0].length,
      })
    );
    let textOffset = 0;

    for (const token of inlineRun) {
      const tokenStart = textOffset;
      const tokenEnd = tokenStart + token.value.length;
      const tokenRanges = protectedRanges.flatMap((range) => {
        const start = Math.max(range.start, tokenStart);
        const end = Math.min(range.end, tokenEnd);
        return start < end
          ? [{ start: start - tokenStart, end: end - tokenStart }]
          : [];
      });
      convertedTokens[token.index] = convertStyledText(
        token.value,
        token.styles,
        tokenRanges
      );
      textOffset = tokenEnd;
    }

    inlineRun = [];
  };

  parsedTokens.forEach((token, index) => {
    if (token.styles) {
      inlineRun.push({ index, value: token.value, styles: token.styles });
      return;
    }
    if (!token.inline) {
      flushInlineRun();
    }
  });
  flushInlineRun();

  return convertedTokens.join('');
};
