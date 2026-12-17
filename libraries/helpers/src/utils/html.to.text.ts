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

/**
 * Strip tags repeatedly until the string stops changing, so tag fragments that a
 * single pass would reassemble (e.g. `<scr<b>ipt>`) cannot survive sanitization.
 */
function stripTags(input: string): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^>]*>/g, '');
  } while (out !== prev);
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

/**
 * Convert platform comment HTML (e.g. Mastodon `status.content`) into readable
 * plain text for storage/display:
 *  - `<script>` / `<style>` bodies (and their tags) are dropped entirely,
 *  - emoji/smiley images keep their `alt` text; other images are dropped,
 *  - `<br>` / closing block tags become newlines so paragraphs survive,
 *  - anchors keep their real target URL (so links aren't lost to truncated
 *    display text), except mention/hashtag anchors which keep their label,
 *  - remaining tags are stripped and entities decoded.
 */
export function htmlToText(
  html: string | null | undefined,
  options: HtmlToTextOptions = {}
): string {
  if (!html) return '';

  let text = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<img\b([^>]*)>/gi, (_match, attrs: string) => {
      if (!hasClassToken(attrs, EMOJI_CLASS)) return '';
      return getQuotedAttribute(attrs, ALT_OPEN) ?? '';
    })
    .replace(/<br\s*\/?>\r?\n?/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n');

  text = text.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (_match, attrs: string, inner: string) => {
      const innerText = stripTags(inner).trim();
      const isMentionOrTag = hasClassToken(attrs, MENTION_OR_TAG_CLASS);
      const href = getQuotedAttribute(attrs, HREF_OPEN) ?? '';

      if (options.preserveAnchorText) {
        return innerText || href;
      }

      if (isMentionOrTag || !href) {
        return innerText;
      }

      // Mastodon truncates the visible URL ("example.com/very/lo…"); prefer the
      // real href so the link is preserved and clickable.
      const normalizedInner = innerText.replace(/^https?:\/\//, '').replace(/\/$/, '');
      const looksTruncated =
        innerText.endsWith('…') ||
        innerText.endsWith('...') ||
        !href.includes(normalizedInner);

      return looksTruncated ? href : innerText;
    }
  );

  text = stripTags(text);
  text = decodeHtmlEntities(text);

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
