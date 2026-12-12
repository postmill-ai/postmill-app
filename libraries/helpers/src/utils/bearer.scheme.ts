// RFC 7235 §2.1: auth-schemes are case-insensitive. Every surface that accepts
// `Authorization: Bearer <credential>` must strip the scheme the same way, so
// the parsing lives here instead of in per-route `.replace('Bearer ', '')`
// calls, which only match the exact, capitalised form and leave `bearer …` /
// `BEARER …` credentials unstripped.
const BEARER_SCHEME = /^Bearer(?:[ \t]+|$)/i;

/**
 * Remove a leading HTTP Bearer scheme from an Authorization header value.
 *
 * The raw header form (no scheme) is returned unchanged: the MCP entrypoints
 * historically accepted raw API keys and OAuth tokens, so callers keep working
 * with both presentations. Surrounding whitespace is trimmed.
 */
export const stripBearerScheme = (header: string | null | undefined): string =>
  (header ?? '').trim().replace(BEARER_SCHEME, '').trim();
