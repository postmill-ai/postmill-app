import { decodeHTMLStrict } from 'entities';

/**
 * Decode every named HTML entity plus decimal and hex numeric references that
 * social platforms emit in comment bodies (Reddit returns markdown with
 * `&gt;`/`&amp;` encoded; WordPress/Mastodon emit entities inside their HTML).
 *
 * Strict mode only decodes semicolon-terminated references, matching the
 * previous regex. It is a single pass, so a typed `&amp;lt;script&amp;gt;`
 * becomes the literal text `&lt;script&gt;` and is never re-decoded into markup.
 */
export function decodeHtmlEntities(input: string | null | undefined): string {
  if (!input) return '';
  return decodeHTMLStrict(input);
}

const MAX_SANITIZE_PASSES = 20;

/**
 * Strip one layer of complete tags in a single linear scan. A tag is a `<`
 * followed by characters other than `<`/`>` and then a `>`. Malformed or
 * nested openers are copied through for the next pass instead of making the
 * scanner backtrack across the input.
 */
function stripTagsOnce(input: string): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let pos = 0;
  while (pos < input.length) {
    if (input.charCodeAt(pos) !== 60) {
      pos++;
      continue;
    }
    let end = pos + 1;
    let closed = false;
    while (end < input.length) {
      const code = input.charCodeAt(end);
      if (code === 62) {
        closed = true;
        break;
      }
      if (code === 60) {
        break;
      }
      end++;
    }
    if (closed) {
      parts.push(input.slice(copyFrom, pos));
      pos = end + 1;
      copyFrom = pos;
    } else {
      pos++;
    }
  }
  parts.push(input.slice(copyFrom));
  return parts.join('');
}

const DANGEROUS_OPEN = /<(script|style)\b[^<>]*>/iy;
const DANGEROUS_TOKEN: Record<'script' | 'style', RegExp> = {
  script: /<(?:script\b[^<>]*>|\/script\s*>)/gi,
  style: /<(?:style\b[^<>]*>|\/style\s*>)/gi,
};

/**
 * Remove `<script>` / `<style>` elements in a single linear scan. The old
 * single-pass regex could reassemble `<script` from split tags and rescanned
 * the remainder for every unclosed opener; scanning once and searching for the
 * matching closer from the current position avoids both.
 */
function removeDangerousBlocks(input: string): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let pos = 0;

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt === -1) break;

    DANGEROUS_OPEN.lastIndex = lt;
    const open = DANGEROUS_OPEN.exec(input);
    if (!open) {
      pos = lt + 1;
      continue;
    }

    const tag = open[1].toLowerCase() as 'script' | 'style';
    const openEnd = lt + open[0].length;
    const tokens = DANGEROUS_TOKEN[tag];
    tokens.lastIndex = openEnd;
    let depth = 1;
    let closeEnd = -1;
    for (;;) {
      const token = tokens.exec(input);
      if (!token) break;
      if (token[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          closeEnd = token.index + token[0].length;
          break;
        }
      } else {
        depth++;
      }
    }

    if (closeEnd === -1) {
      // Unterminated: keep the remainder for the tag stripper and final `<`
      // removal, which still guarantee no tag-like sequence survives.
      break;
    }

    parts.push(input.slice(copyFrom, lt));
    copyFrom = closeEnd;
    pos = closeEnd;
  }

  if (copyFrom < input.length) {
    parts.push(input.slice(copyFrom));
  }
  return parts.join('');
}

function stripDangerousBlocks(input: string): string {
  let out = input;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass++) {
    const next = removeDangerousBlocks(out);
    if (next === out) return out;
    out = next;
  }
  return out;
}

/**
 * Repeatedly drop dangerous blocks and the next layer of tags until the string
 * stops changing (bounded loop), so fragment reassembly such as `<scr<b>ipt>`
 * cannot leave a tag-like sequence or a script body behind.
 */
function stripDangerousAndTags(input: string): string {
  let out = input;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass++) {
    const next = stripTagsOnce(removeDangerousBlocks(out));
    if (next === out) return out;
    out = next;
  }
  return out;
}

/**
 * Drop `<` characters left behind by malformed raw markup that tag stripping
 * could not consume (e.g. `safe<script`, repeated `<`). This runs before entity
 * decoding, so plain-text less-than signs such as `&lt;3` or `<T>` are still
 * entities and are not affected. Raw `<3`, `a < b`, and similar text is kept.
 */
function stripRawTagRemnants(input: string): string {
  const parts: string[] = [];
  let copyFrom = 0;
  for (let pos = 0; pos < input.length; pos++) {
    if (input.charCodeAt(pos) !== 60) continue;
    const next = input[pos + 1];
    const startsMarkup =
      next === undefined ||
      next === '<' ||
      /[a-z/!?]/.test(next) ||
      (/[A-Z]/.test(next) && input[pos + 2] !== '>');
    if (!startsMarkup) continue;
    parts.push(input.slice(copyFrom, pos));
    copyFrom = pos + 1;
  }
  if (copyFrom === 0) return input;
  parts.push(input.slice(copyFrom));
  return parts.join('');
}

const HTML_TAG_NAMES = new Set([
  'a', 'abbr', 'address', 'applet', 'area', 'article', 'aside', 'audio',
  'b', 'base', 'basefont', 'bdi', 'bdo', 'big', 'blink', 'blockquote', 'body',
  'br', 'button', 'canvas', 'caption', 'center', 'cite', 'code', 'col',
  'colgroup', 'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog',
  'dir', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption', 'figure',
  'font', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img',
  'input', 'ins', 'isindex', 'kbd', 'label', 'legend', 'li', 'link',
  'listing', 'main', 'map', 'mark', 'marquee', 'menu', 'meta', 'meter', 'nav',
  'noscript', 'object', 'ol', 'optgroup', 'option', 'output', 'p', 'param',
  'picture', 'plaintext', 'portal', 'pre', 'progress', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot',
  'small', 'source', 'spacer', 'span', 'strike', 'strong', 'style', 'sub',
  'summary', 'sup', 'svg', 'math', 'table', 'tbody', 'td', 'template',
  'textarea', 'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'tt',
  'u', 'ul', 'var', 'video', 'wbr', 'xmp',
]);

function isHtmlTagName(name: string): boolean {
  const lower = name.toLowerCase();
  if (HTML_TAG_NAMES.has(lower)) return true;
  // Custom elements require a hyphen and are lowercase by convention; generic
  // type notation such as `T-U` stays untouched.
  return name.includes('-') && name === lower;
}

const DANGEROUS_TAG_NAMES = new Set(['script', 'style']);

// Tags that are commonly used without a valued attribute but are not plausible
// generic type identifiers. Other tag names with only valueless attributes are
// preserved unless a matching closing tag follows.
const ACTIVE_OR_VOID_TAG_NAMES = new Set([
  'applet',
  'area',
  'audio',
  'base',
  'br',
  'button',
  'canvas',
  'col',
  'embed',
  'form',
  'frame',
  'frameset',
  'hr',
  'iframe',
  'img',
  'input',
  'link',
  'marquee',
  'math',
  'meta',
  'noscript',
  'optgroup',
  'option',
  'param',
  'plaintext',
  'portal',
  'select',
  'source',
  'svg',
  'template',
  'textarea',
  'title',
  'track',
  'video',
  'wbr',
  'xmp',
]);

function isIdentifierChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 ||
    code === 95
  );
}

function isHtmlSpace(char: string): boolean {
  return (
    char === ' ' ||
    char === '\t' ||
    char === '\n' ||
    char === '\r' ||
    char === '\f'
  );
}

interface ParsedTagTail {
  valid: boolean;
  selfClosing: boolean;
  hasAttribute: boolean;
  hasValuedAttribute: boolean;
}

const INVALID_TAG_TAIL: ParsedTagTail = {
  valid: false,
  selfClosing: false,
  hasAttribute: false,
  hasValuedAttribute: false,
};

/**
 * Parse the part of an opening tag after its name. Generic/code text such as
 * `Map<K, V>` or comparisons such as `a <b && c> d` fail this check, while
 * `<img src=x onerror=...>` and `<b class="x">` pass it.
 */
function parseTagTail(rest: string): ParsedTagTail {
  if (rest === '') {
    return {
      valid: true,
      selfClosing: false,
      hasAttribute: false,
      hasValuedAttribute: false,
    };
  }
  if (rest === '/') {
    return {
      valid: true,
      selfClosing: true,
      hasAttribute: false,
      hasValuedAttribute: false,
    };
  }
  if (!/\s/.test(rest[0])) return INVALID_TAG_TAIL;

  let pos = 0;
  let selfClosing = false;
  let hasAttribute = false;
  let hasValuedAttribute = false;
  while (pos < rest.length) {
    while (pos < rest.length && isHtmlSpace(rest[pos])) pos++;
    if (pos >= rest.length) break;
    if (rest[pos] === '/') {
      if (rest.slice(pos + 1).trim() !== '') return INVALID_TAG_TAIL;
      selfClosing = true;
      pos = rest.length;
      break;
    }
    const attrName = /^[A-Za-z_:][-A-Za-z0-9_:.]*/.exec(rest.slice(pos));
    if (!attrName) return INVALID_TAG_TAIL;
    hasAttribute = true;
    pos += attrName[0].length;
    while (pos < rest.length && isHtmlSpace(rest[pos])) pos++;
    if (pos < rest.length && rest[pos] === '=') {
      hasValuedAttribute = true;
      pos++;
      while (pos < rest.length && isHtmlSpace(rest[pos])) pos++;
      if (pos >= rest.length) return INVALID_TAG_TAIL;
      const quote = rest[pos];
      if (quote === '"' || quote === "'") {
        const end = rest.indexOf(quote, pos + 1);
        if (end === -1) return INVALID_TAG_TAIL;
        pos = end + 1;
        if (
          pos < rest.length &&
          !isHtmlSpace(rest[pos]) &&
          rest[pos] !== '/'
        ) {
          return INVALID_TAG_TAIL;
        }
      } else {
        const valueStart = pos;
        while (
          pos < rest.length &&
          !isHtmlSpace(rest[pos]) &&
          rest[pos] !== '"' &&
          rest[pos] !== "'" &&
          rest[pos] !== '=' &&
          rest[pos] !== '<' &&
          rest[pos] !== '>'
        ) {
          pos++;
        }
        if (pos === valueStart) return INVALID_TAG_TAIL;
      }
    }
  }
  return { valid: true, selfClosing, hasAttribute, hasValuedAttribute };
}

function collectLastClosingTagEnds(input: string): Map<string, number> {
  const ends = new Map<string, number>();
  const closing = /<\/\s*([A-Za-z][A-Za-z0-9:-]*)\s*>/g;
  let match: RegExpExecArray | null;
  while ((match = closing.exec(input)) !== null) {
    ends.set(match[1].toLowerCase(), match.index + match[0].length);
  }
  return ends;
}

function shouldStripDecodedTag(
  content: string,
  name: string,
  nameLower: string,
  tagEnd: number,
  genericContext: boolean,
  lastClosingTagEnds: Map<string, number>
): boolean {
  if (DANGEROUS_TAG_NAMES.has(nameLower)) return true;

  const tail = parseTagTail(content.slice(name.length));
  if (!tail.valid) return false;
  if (tail.selfClosing || tail.hasValuedAttribute) return true;
  if (tail.hasAttribute && ACTIVE_OR_VOID_TAG_NAMES.has(nameLower)) return true;

  const hasFollowingClose = (lastClosingTagEnds.get(nameLower) ?? -1) > tagEnd;
  if (hasFollowingClose) return true;
  if (tail.hasAttribute) return false;

  // A plain `<name>` (no attributes) in generic/code position such as
  // `Array<object>` or `Map<data>` is not markup unless it has a closing tag.
  return !genericContext;
}

function isTagFragment(fragment: string): boolean {
  // A malformed split tag's first fragment is the tag-name prefix (or an
  // incomplete closing/declaration marker) before the next `<`. Plain-text
  // comparisons such as `<b and c <d` contain other characters and are not
  // tag fragments.
  return (
    /^\/?[A-Za-z][A-Za-z0-9:-]*$/.test(fragment) || /^[!?/]$/.test(fragment)
  );
}

function isDangerousTagFragment(fragment: string): boolean {
  const match = /^\/?([A-Za-z][A-Za-z0-9:-]*)$/.exec(fragment);
  if (!match) return false;
  const lower = match[1].toLowerCase();
  return 'script'.startsWith(lower) || 'style'.startsWith(lower);
}

/**
 * Precompute, for every `<`, the end of its balanced angle-bracket run such as
 * `<scr<b...>>>>ipt>`, or `-1` when the angle brackets never balance. A single
 * stack pass keeps nested-run detection linear even when the input repeats
 * thousands of unbalanced fragments (`<!<!<!...`), which would otherwise rescan
 * to the end of the input on every candidate fragment.
 */
function collectAngleRunEnds(input: string): Int32Array {
  const ends = new Int32Array(input.length);
  ends.fill(-1);
  const opens: number[] = [];
  for (let pos = 0; pos < input.length; pos++) {
    const code = input.charCodeAt(pos);
    if (code === 60) {
      opens.push(pos);
    } else if (code === 62 && opens.length > 0) {
      const open = opens.pop()!;
      ends[open] = pos + 1;
    }
  }
  return ends;
}

/**
 * Strip actual HTML tags (complete or unterminated) in one linear scan,
 * leaving plain-text comparisons, emoticons, and generic/code notation intact.
 * A post-decode tag needs valid tag syntax and either markup context, a valued
 * attribute, self-closing syntax, or a matching closing tag.
 */
function stripDecodedHtmlTagsOnce(input: string): string {
  const parts: string[] = [];
  const lastClosingTagEnds = collectLastClosingTagEnds(input);
  const angleRunEnds = collectAngleRunEnds(input);
  let copyFrom = 0;
  let pos = 0;
  let lastFlushedCode = -1;

  const stripRange = (start: number, endExclusive: number) => {
    const kept = input.slice(copyFrom, start);
    if (kept) {
      parts.push(kept);
      lastFlushedCode = kept.charCodeAt(kept.length - 1);
    }
    copyFrom = endExclusive;
    pos = endExclusive;
  };

  while (pos < input.length) {
    if (input.charCodeAt(pos) !== 60) {
      pos++;
      continue;
    }
    const previousCode =
      pos > copyFrom ? input.charCodeAt(pos - 1) : lastFlushedCode;
    const genericContext = previousCode >= 0 && isIdentifierChar(previousCode);
    let end = pos + 1;
    let closed = false;
    let nested = false;
    while (end < input.length) {
      const code = input.charCodeAt(end);
      if (code === 62) {
        closed = true;
        break;
      }
      if (code === 60) {
        nested = true;
        break;
      }
      if (code === 34 || code === 39) {
        const closingQuote = input.indexOf(input[end], end + 1);
        if (closingQuote === -1) {
          end = input.length;
          break;
        }
        end = closingQuote + 1;
        continue;
      }
      end++;
    }
    if (nested) {
      const fragment = input.slice(pos + 1, end);
      const dangerous = isDangerousTagFragment(fragment);
      if (isTagFragment(fragment) && (!genericContext || dangerous)) {
        const runEnd = angleRunEnds[pos];
        if (runEnd !== -1) {
          stripRange(pos, runEnd);
          continue;
        }
        if (dangerous) {
          // Unbalanced dangerous split opener: drop only this opener fragment
          // and keep scanning the remainder instead of truncating the input.
          stripRange(pos, end);
          continue;
        }
      }
      pos++;
      continue;
    }
    if (closed) {
      const content = input.slice(pos + 1, end);
      if (content.startsWith('/')) {
        const closingName = /^\/\s*([A-Za-z][A-Za-z0-9:-]*)\s*$/.exec(
          content
        )?.[1];
        if (closingName && isHtmlTagName(closingName)) {
          stripRange(pos, end + 1);
          continue;
        }
        pos = end + 1;
        continue;
      }
      if (content.startsWith('!') || content.startsWith('?')) {
        stripRange(pos, end + 1);
        continue;
      }
      const name = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(content)?.[1];
      if (
        name &&
        isHtmlTagName(name) &&
        shouldStripDecodedTag(
          content,
          name,
          name.toLowerCase(),
          end,
          genericContext,
          lastClosingTagEnds
        )
      ) {
        stripRange(pos, end + 1);
        continue;
      }
      pos = end + 1;
      continue;
    }
    if (end === input.length) {
      const content = input.slice(pos + 1);
      const incompleteName = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(content)?.[1];
      if (
        incompleteName &&
        isHtmlTagName(incompleteName) &&
        (!genericContext ||
          DANGEROUS_TAG_NAMES.has(incompleteName.toLowerCase()))
      ) {
        stripRange(pos, pos + 1);
        continue;
      }
    }
    pos++;
  }
  parts.push(input.slice(copyFrom));
  return parts.join('');
}

/**
 * Remove script/style blocks and any remaining HTML tag fragments after entity
 * decoding. Non-markup decoded text such as `<3`, `a < b`, `<T>`, and
 * `List<string>` is preserved instead of deleting every `<`.
 */
function neutralizeDecodedHtmlMarkup(input: string): string {
  let out = input;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass++) {
    const next = stripDecodedHtmlTagsOnce(stripDangerousBlocks(out));
    if (next === out) return out;
    out = next;
  }
  // Adversarial nested/fragment markup that still changes after the pass
  // budget must not return a tag opener: fall back to the previous invariant.
  return out.replace(/</g, '');
}

const MENTION_OR_TAG_CLASS = /mention|hashtag|u-url/i;
const EMOJI_CLASS = /wp-smiley|emoji/i;
const HREF_OPEN = /href="/i;
const ALT_OPEN = /alt="/i;

/**
 * Check whether any complete `class="..."` attribute value contains one of the
 * tokens, scanning linearly so an unterminated quote cannot trigger quadratic
 * regex backtracking.
 */
function hasClassToken(attrs: string, token: RegExp): boolean {
  const opener = /class="/gi;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(attrs)) !== null) {
    const valueStart = match.index + match[0].length;
    const valueEnd = attrs.indexOf('"', valueStart);
    if (valueEnd === -1) return false;
    if (token.test(attrs.slice(valueStart, valueEnd))) return true;
  }
  return false;
}

/**
 * Extract the first `name="value"` attribute without a backtracking regex. If
 * the opening quote is never closed there is no value (and no later occurrence
 * can close either).
 */
function getQuotedAttribute(attrs: string, opener: RegExp): string | undefined {
  const match = opener.exec(attrs);
  if (!match) return undefined;
  const valueStart = match.index + match[0].length;
  const end = attrs.indexOf('"', valueStart);
  return end === -1 ? undefined : attrs.slice(valueStart, end);
}

export interface HtmlToTextOptions {
  /**
   * Keep an anchor's visible text instead of preferring its `href`. The default
   * preserves Mastodon's truncated-link behaviour (visible text is cut with an
   * ellipsis); HTML comment providers with meaningful link labels set this so
   * "read the post" isn't replaced by a bare URL.
   */
  preserveAnchorText?: boolean;
}

const ANCHOR_OPEN = /<a\b([^<>]*)>/iy;
const ANCHOR_CLOSE = /<\/a\s*>/gi;

function replaceAnchors(input: string, options: HtmlToTextOptions): string {
  const parts: string[] = [];
  let copyFrom = 0;
  let pos = 0;

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt === -1) break;

    ANCHOR_OPEN.lastIndex = lt;
    const open = ANCHOR_OPEN.exec(input);
    if (!open) {
      pos = lt + 1;
      continue;
    }

    const openEnd = lt + open[0].length;
    ANCHOR_CLOSE.lastIndex = openEnd;
    const close = ANCHOR_CLOSE.exec(input);
    if (!close) {
      // No closing tag anywhere after this opener: leave the rest to the tag
      // stripper instead of rescanning it for every subsequent `<a`.
      break;
    }

    const attrs = open[1];
    const inner = input.slice(openEnd, close.index);
    const innerText = stripTagsOnce(inner).trim();
    const isMentionOrTag = hasClassToken(attrs, MENTION_OR_TAG_CLASS);
    const href = getQuotedAttribute(attrs, HREF_OPEN) ?? '';

    let replacement: string;
    if (options.preserveAnchorText) {
      replacement = innerText || href;
    } else if (isMentionOrTag || !href) {
      replacement = innerText;
    } else {
      // Mastodon truncates the visible URL ("example.com/very/lo…"); prefer the
      // real href so the link is preserved and clickable.
      const normalizedInner = innerText.replace(/^https?:\/\//, '').replace(/\/$/, '');
      const looksTruncated =
        innerText.endsWith('…') ||
        innerText.endsWith('...') ||
        !href.includes(normalizedInner);

      replacement = looksTruncated ? href : innerText;
    }

    parts.push(input.slice(copyFrom, lt));
    parts.push(replacement);
    copyFrom = close.index + close[0].length;
    pos = copyFrom;
  }

  if (copyFrom < input.length) {
    parts.push(input.slice(copyFrom));
  }
  return parts.join('');
}

/**
 * Convert platform comment HTML (e.g. Mastodon `status.content`) into readable
 * plain text for storage/display:
 *  - `<script>` / `<style>` bodies (and their tags) are dropped entirely,
 *  - emoji/smiley images keep their `alt` text; other images are dropped,
 *  - `<br>` / closing block tags become newlines so paragraphs survive,
 *  - anchors keep their real target URL (so links aren't lost to truncated
 *    display text), except mention/hashtag anchors which keep their label,
 *  - remaining tags are stripped, entities decoded, and decoded HTML markup
 *    neutralized while plain-text less-than content is preserved.
 */
export function htmlToText(
  html: string | null | undefined,
  options: HtmlToTextOptions = {}
): string {
  if (!html) return '';

  let text = stripDangerousBlocks(html)
    .replace(/<img\b([^<>]*)>/gi, (_match, attrs: string) => {
      if (!hasClassToken(attrs, EMOJI_CLASS)) return '';
      return getQuotedAttribute(attrs, ALT_OPEN) ?? '';
    })
    .replace(/<br\s*\/?>\r?\n?/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n');

  text = replaceAnchors(text, options);

  text = stripRawTagRemnants(stripDangerousAndTags(text));
  text = neutralizeDecodedHtmlMarkup(decodeHtmlEntities(text));

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
