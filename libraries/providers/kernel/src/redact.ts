// Secret-redaction helpers shared by provider egress, notification delivery,
// webhook dispatch, and error persistence. Keep this dependency-free so every
// provider package can import it through the kernel.

const REDACTED = '[REDACTED]';
const REDACTED_VALUE_SOURCE = `(?:\\[REDACTED\\]|[^\\s,&;"'<>}\\)\\]]+)`;

// Credential-specific names that are unambiguous in free-form text. These can
// be redacted wherever a key/value pair appears.
const STRONG_KEY_SOURCE = [
  'access[_-]?token',
  'refresh[_-]?token',
  'fb[_-]?exchange[_-]?token',
  'id[_-]?token',
  'client[_-]?secret',
  'code[_-]?verifier',
  'api[_-]?key',
  'apikey',
  'password',
  'passwd',
  'private[_-]?key',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'secret',
  'signature',
  'cookie',
  'set-cookie',
].join('|');

// Short/ambiguous names are only redacted in structured contexts: quoted JSON
// keys (`"token": "..."`) and query parameters (`?token=...`, `&key=...`).
// Matching them in prose would corrupt ordinary user/post/comment content.
const AMBIGUOUS_KEY_SOURCE = [
  'token',
  'key',
  'code',
  'state',
  'sig',
  'se',
  'sp',
  'sr',
  'skoid',
].join('|');

const ALL_KEY_SOURCE = `${STRONG_KEY_SOURCE}|${AMBIGUOUS_KEY_SOURCE}`;

// Explicit Authorization-header values (Bearer/Basic or a bare credential).
// Matching only after an authorization header avoids redacting ordinary prose
// such as "This is basic information...".
const AUTH_HEADER_RE = new RegExp(
  `(\\b(?:proxy-)?authorization["']?\\s*[:=]\\s*["']?(?:(?:bearer|basic)\\s+)?)${REDACTED_VALUE_SOURCE}`,
  'gi'
);
// Quoted JSON/object values: {"access_token":"SECRET"} or {"token":"SECRET"}.
const JSON_QUOTED_SECRET_RE = new RegExp(
  `((["'])(?:${ALL_KEY_SOURCE})\\2\\s*:\\s*)(["'])(.*?)\\3`,
  'gi'
);
// Quoted values for unambiguous keys in looser text, e.g. access_token="SECRET".
const QUOTED_SECRET_RE = new RegExp(
  `((?:["']?)(?:${STRONG_KEY_SOURCE})(?:["']?)\\s*[:=]\\s*)(["'])(.*?)\\2`,
  'gi'
);
// Query-string / key=value / key: value forms for unambiguous keys.
const UNQUOTED_SECRET_RE = new RegExp(
  `((?:[?&]|\\b)(?:["']?(?:${STRONG_KEY_SOURCE})["']?)\\s*[:=]\\s*)${REDACTED_VALUE_SOURCE}`,
  'gi'
);
// Ambiguous short keys are limited to query-string assignments.
const QUERY_AMBIGUOUS_SECRET_RE = new RegExp(
  `([?&](?:${AMBIGUOUS_KEY_SOURCE})\\s*=\\s*)${REDACTED_VALUE_SOURCE}`,
  'gi'
);

// Structured property names whose values must be replaced wholesale by deep
// redaction. Deliberately excludes ambiguous names such as `key`, `code`, and
// `sig` so ordinary payload fields keep their values and shape.
const SENSITIVE_PROPERTY_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'fbexchangetoken',
  'idtoken',
  'token',
  'clientsecret',
  'codeverifier',
  'apikey',
  'password',
  'passwd',
  'secret',
  'privatekey',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'xamzsignature',
  'xamzcredential',
  'xamzsecuritytoken',
  'xgoogsignature',
  'signature',
]);

function isSensitivePropertyKey(key: string): boolean {
  return SENSITIVE_PROPERTY_KEYS.has(
    key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
  );
}

/**
 * Remove credential values embedded in free-form text (URLs, JSON snippets,
 * `key=value` pairs, Authorization headers) without changing non-secret text.
 * Idempotent: existing `[REDACTED]` markers are preserved unchanged, including
 * when adjacent credentials still need redaction.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    // Authorization / Proxy-Authorization style values.
    .replace(AUTH_HEADER_RE, `$1${REDACTED}`)
    // JSON / object literal string values, e.g. {"access_token":"secret"}.
    .replace(JSON_QUOTED_SECRET_RE, `$1$3${REDACTED}$3`)
    // Other quoted values for unambiguous keys.
    .replace(QUOTED_SECRET_RE, `$1$2${REDACTED}$2`)
    // Query-string and key/value forms, e.g. ?access_token=secret&...
    .replace(UNQUOTED_SECRET_RE, `$1${REDACTED}`)
    // Ambiguous short keys only when they are actual query parameters.
    .replace(QUERY_AMBIGUOUS_SECRET_RE, `$1${REDACTED}`);
}

/**
 * Deep-redact every string in a plain payload (webhook bodies, notification
 * metadata, etc.) while preserving its shape and non-string values. Values
 * under credential-named properties are replaced with the redaction marker.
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
      if (
        isSensitivePropertyKey(key) &&
        nested !== null &&
        nested !== undefined &&
        nested !== ''
      ) {
        out[key] = REDACTED;
      } else {
        out[key] = redactSecretsDeep(nested);
      }
    }
    return out as T;
  }
  return value;
}

// Property names that can carry provider error text. Only these fields are
// redacted by `redactErrorFields`; user-authored fields (comment content,
// replies, author names, post titles) must pass through verbatim.
const ERROR_FIELD_KEYS = new Set([
  'error',
  'errmessage',
  'errormessage',
  'errmsg',
  'failuremessage',
  'failureerror',
]);

function isErrorFieldKey(key: string): boolean {
  return ERROR_FIELD_KEYS.has(key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase());
}

/**
 * Apply secret redaction only to provider-error fields (`error`, `errMessage`,
 * `errorMessage`, `failureMessage`, `failureError`) in a structured payload.
 * Non-error strings are returned unchanged so user-authored content is never
 * rewritten by the credential redactor. Values under an error field are still
 * deep-redacted with `redactSecretsDeep`.
 */
export function redactErrorFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactErrorFields(item)) as T;
  }
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isErrorFieldKey(key)
        ? redactSecretsDeep(nested)
        : redactErrorFields(nested);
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
