// Shared by the composer's link detection and the short-linking service so both
// recognize the same destinations. The final label accepts up to the DNS
// maximum (63 characters) so valid long TLDs such as `.technology` are matched
// rather than silently dropped.
export const linkRegex = () =>
  /(https?:\/\/(?:www\.)?[-a-zA-Z0-9@:%._\+~#=]{1,256}\.[a-zA-Z0-9()]{1,63}\b(?:[-a-zA-Z0-9()@:%_\+.~#?&//=]*))/gm;

export function hasLinks(text?: string | null): boolean {
  return !!(text || '').match(linkRegex());
}

export function stripLinks(text?: string | null): string {
  return (text || '')
    .replace(linkRegex(), '')
    // collapse the whitespace / empty anchor leftovers the removed link left behind
    .replace(/<a\b[^>]*>\s*<\/a>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .trim();
}
