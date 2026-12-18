// Secret-redaction helpers shared by provider egress, notification delivery,
// webhook dispatch, and error persistence. Keep this dependency-free so every
// provider package can import it through the kernel.

const REDACTED = '[REDACTED]';

// Keys whose values must never appear in an error message, notification,
// webhook payload, log line, or persisted row. The list mirrors the secret
// names used across the provider/API surface (including signed URL params).
const SENSITIVE_KEY_SOURCE = [
  'access[_-]?token',
  'accessToken',
  'refresh[_-]?token',
  'refreshToken',
  'id[_-]?token',
  'idToken',
  'token',
  'client[_-]?secret',
  'clientSecret',
  'code[_-]?verifier',
  'codeVerifier',
  'authorization',
  'cookie',
  'set-cookie',
  'api[_-]?key',
  'apiKey',
  'apikey',
  'password',
  'passwd',
  'secret',
  'private[_-]?key',
  'privateKey',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'signature',
  'sig',
  'key',
  'code',
  'se',
  'sp',
  'sr',
  'skoid',
].join('|');

const QUOTED_SECRET_RE = new RegExp(
  `((?:["']?)(?:${SENSITIVE_KEY_SOURCE})(?:["']?)\\s*[:=]\\s*)(["'])(.*?)\\2`,
  'gi'
);
const UNQUOTED_SECRET_RE = new RegExp(
  `((?:[?&]|\\b)(?:${SENSITIVE_KEY_SOURCE})\\s*[:=]\\s*)[^\\s,&;"'<>}\\)\\]]+`,
  'gi'
);

/**
 * Remove credential values embedded in free-form text (URLs, JSON snippets,
 * `key=value` pairs, Authorization headers) without changing non-secret text.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  const out = input
    // Authorization / Proxy-Authorization style values.
    .replace(/\b((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
    // JSON / object literal string values, e.g. {"access_token":"secret"}.
    .replace(QUOTED_SECRET_RE, `$1$2${REDACTED}$2`)
    // Query-string and key/value forms, e.g. ?access_token=secret&...
    .replace(UNQUOTED_SECRET_RE, `$1${REDACTED}`);
  return out;
}

/**
 * Deep-redact every string in a plain payload (webhook bodies, notification
 * metadata, etc.) while preserving its shape and non-string values.
 */
export function redactSecretsDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item)) as T;
  }
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactSecretsDeep(nested);
    }
    return out as T;
  }
  return value;
}

/**
 * Redact credentials from a URL for safe inclusion in an error message.
 * Query-string secrets are replaced and URL userinfo is dropped/redacted.
 */
export function redactUrl(url: string): string {
  if (!url) return url;
  let safe = url;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      safe = parsed.toString();
    }
  } catch {
    // Not a parseable URL — fall through to text redaction.
  }
  return redactSecrets(safe);
}
