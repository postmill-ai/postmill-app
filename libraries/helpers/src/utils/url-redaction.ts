// Redaction helpers for failure diagnostics. URLs in render/provider errors can
// carry presigned-query credentials (X-Amz-*, X-Goog-*, tokens), userinfo, or
// tokens embedded in the path/fragment. Logs, Sentry events, and persisted job
// errors must never retain those values verbatim (KAN-1200).
//
// Only the URL origin (scheme + host + port) is kept: it is the useful "which
// host failed" context and cannot carry a credential.

const URL_IN_TEXT = /https?:\\?\/\\?\/[^\s"'<>]+/gi;
const REDACTED_URL = '[REDACTED_URL]';

/**
 * Reduce a URL to its origin so it is safe to log or send to telemetry.
 * Userinfo, path, query, and fragment are dropped entirely. Non-HTTP(S) or
 * malformed values collapse to a placeholder.
 */
export function redactUrlForTelemetry(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (
      !parsed.host ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    ) {
      return REDACTED_URL;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return REDACTED_URL;
  }
}

/**
 * Redact every plain or JSON-escaped (`https:\/\/…`) URL embedded in free text.
 * Non-URL context (status codes, asset names, hosts) is preserved.
 */
export function redactUrlsInText(text: string): string {
  if (!text) return text;
  return text.replace(URL_IN_TEXT, (match) =>
    redactUrlForTelemetry(match.replace(/\\\//g, '/')),
  );
}

/**
 * Build a bounded, URL-safe failure message for logs, Sentry, and stored job
 * errors. Accepts Error objects and arbitrary thrown values.
 */
export function redactErrorForTelemetry(
  error: unknown,
  maxLength = 1000,
): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return redactUrlsInText(message).slice(0, maxLength);
}
