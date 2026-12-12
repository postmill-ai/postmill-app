import { redactError } from '@postmill-ai/provider-kernel';

// Matches plain URLs and JSON-escaped URLs (`https:\/\/…`) embedded in provider
// error bodies. Query/fragment values are frequently credentials — password
// reset tokens, signed asset parameters, invitation secrets — so failure
// diagnostics must never retain the original destination URL (KAN-1187).
const URL_IN_TEXT = /https?:\\?\/\\?\/[^\s"'<>]+/gi;

const FALLBACK_URL = '[REDACTED_URL]';

/**
 * Reduce a URL to the non-sensitive parts that are safe to log.
 *
 * Only the scheme and host are retained. Userinfo, path, query and fragment can
 * all carry secrets (e.g. `/reset/<token>`, `?token=…`, `#access_token=…`), so
 * they are dropped rather than partially redacted.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.host || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return FALLBACK_URL;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return FALLBACK_URL;
  }
}

/**
 * Sanitize a provider/thrown error message before it reaches application logs
 * or Sentry console capture. URLs are reduced to scheme + host and the message
 * is bounded to the same 500-character cap used by provider error redaction.
 */
export function sanitizeFailureForLog(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return redactError(message, 500).replace(URL_IN_TEXT, (match) =>
    sanitizeUrlForLog(match.replace(/\\\//g, '/')),
  );
}
