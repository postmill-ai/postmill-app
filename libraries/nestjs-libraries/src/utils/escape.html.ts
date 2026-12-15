const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escape untrusted text before interpolating it into an HTML text node or a
 * quoted attribute value. This neutralises markup so a user-controlled string
 * such as a company name renders literally instead of becoming active HTML.
 *
 * This is escaping, not sanitization: never use it for content that is meant
 * to contain markup, and never interpolate into a script/style context.
 */
export function escapeHtml(text: string | null | undefined): string {
  return String(text ?? '').replace(
    /[&<>"']/g,
    (character) => HTML_ENTITIES[character]
  );
}
