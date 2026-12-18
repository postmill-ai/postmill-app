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

/**
 * Strip actual HTML tags (complete or unterminated) in one linear scan,
 * leaving other text untouched. Used after entity decoding, where decoded
 * markup such as `<script>` or `<img>` must be neutralized while generic/code
 * notation such as `<T>` or `List<string>` is preserved.
 */
function stripDecodedHtmlTagsOnce(input: string): string {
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
      if (code === 60) break;
      end++;
    }
    if (closed) {
      const content = input.slice(pos + 1, end);
      const name = /^\/?\s*([A-Za-z0-9:-]+)/.exec(content)?.[1];
      if (name && isHtmlTagName(name)) {
        parts.push(input.slice(copyFrom, pos));
        pos = end + 1;
        copyFrom = pos;
        continue;
      }
      pos = end + 1;
      continue;
    }
    if (end === input.length) {
      const content = input.slice(pos + 1);
      const incompleteName = /^\/?\s*([A-Za-z0-9:-]+)/.exec(content)?.[1];
      if (incompleteName && isHtmlTagName(incompleteName)) {
        parts.push(input.slice(copyFrom, pos));
        pos++;
        copyFrom = pos;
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
  return out;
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
