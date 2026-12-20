import { redactUrlsInText } from '../utils/url-redaction';

// Header names are case-insensitive (Node lowercases incoming HTTP field names),
// and Sentry's request-data integration copies the normalized lowercase names into
// event.request.headers. Match on a lowercased copy so every casing is covered.
const SENSITIVE_FIELDS = new Set([
  'Authorization', 'auth', 'cookie', 'showorg', 'impersonate',
  'apiKey', 'api_key', 'x-api-key', 'x-csrf-token',
  'proxy-authorization', 'set-cookie',
  'password', 'secret', 'client_secret', 'secretSettings', 'credentials',
  'accessToken', 'access_token',
  'refreshToken', 'refresh_token',
  'token', 'id_token', 'code_verifier',
].map((field) => field.toLowerCase()));

// Credential fields are often prefixed/suffixed (`repeatPassword`,
// `currentPassword`, `providerToken`, `clientSecret`). Match those variants by
// suffix so a new field name cannot bypass the exact-key set above; non-secret
// names such as `tokenUrl` and `publicKey` do not end in a credential suffix.
const SENSITIVE_FIELD_SUFFIXES = ['password', 'token', 'secret', 'apikey'];

// OAuth callback parameters are single-use secrets, but their names (`code`,
// `state`, `signature`) are too generic to redact in request bodies.
const SENSITIVE_QUERY_PARAMS = new Set([
  'code', 'state', 'signature',
  'api_key', 'apikey', 'x-api-key', 'x-csrf-token',
  'proxy-authorization', 'client_secret',
  'password', 'secret', 'auth', 'authorization', 'cookie', 'set-cookie',
  'access_token', 'refresh_token', 'id_token', 'token',
  // Signed-asset URL parameters (S3/GCS/Azure SAS/generic presigned URLs),
  // mirroring SIGNED_URL_PARAMS in the media provider guards.
  'sig', 'key', 'se', 'sp', 'sr', 'skoid',
]);

// `code` and `state` are single-use secrets in OAuth handshakes and account
// activation, but also ordinary names (error codes, state machines) in other
// request bodies. Scrub them in request bodies only when the event belongs to
// one of those handshakes.
const HANDSHAKE_BODY_FIELDS = new Set(['code', 'state']);

const HANDSHAKE_BODY_ROUTES = [
  /^\/integrations\/social(?:-connect)?\/[^/]+(?:\/connect)?\/?$/,
  /^\/integrations\/(?:public\/)?provider\/[^/]+\/connect\/?$/,
  /^\/auth\/oauth(?:-mobile-callback)?(?:\/[^/]+(?:\/exists)?)?\/?$/,
  /^\/auth\/native\/v1\/oauth\/[^/]+\/exists\/?$/,
  /^\/oauth\/[^/]+\/?$/,
  /^\/settings\/comms\/oauth\/[^/]+\/callback\/?$/,
  /^\/settings\/shortlinks\/config\/[^/]+\/oauth\/callback\/?$/,
  /^\/auth\/activate\/?$/,
  /^\/auth\/verify-email\/?$/,
];

// Activation emails link to `/auth/activate/<jwt>`, reset emails to
// `/auth/forgot/<token>`, and email-verification emails to
// `/auth/verify-email/<jwt>`; the pages POST to the body routes above. A
// same-origin page sends its own URL as `Referer`, so the token can reach
// request URLs, referers and navigation breadcrumbs even when the body field is
// redacted.
const TOKEN_PATH = /(\/auth\/(?:activate|forgot|verify-email)\/)[^/?#]+/g;

const SENSITIVE_LOG_ATTRIBUTES = new Set([
  'user.email', 'user.name', 'user.username',
]);

const REDACTED = '[REDACTED]';

// Credential prefixes recognized at the start of a free-form value
// (`Authorization: …`, `token=…`) plus the Postmill-issued token prefixes.
// Kept separate from SENSITIVE_FIELDS so key matching stays independent.
const VALUE_PREFIXES = [
  ...SENSITIVE_FIELDS,
  'pos_', 'pca_', 'pcs_', 'pm_', 'posf_',
];

const isSensitiveField = (field: string): boolean => {
  const normalized = field.toLowerCase();
  return (
    SENSITIVE_FIELDS.has(normalized) ||
    SENSITIVE_FIELD_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
};

function scrubValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const normalized = value.toLowerCase();
  for (const prefix of VALUE_PREFIXES) {
    if (normalized.startsWith(prefix + ':') || normalized.startsWith(prefix + '=')) {
      return REDACTED;
    }
  }
  // Slash-leading values are paths, so scrub path/query credentials in place;
  // keep going through scrubText so embedded absolute URLs are still reduced.
  const scrubbed = normalized.startsWith('/') ? scrubUrl(value) : value;
  // Redact embedded URLs before the token-prefix scanner so an inline
  // `?token=…` inside a JSON-escaped URL cannot consume the closing quote.
  return scrubText(redactUrlsInText(scrubbed));
}

const isSensitiveQueryParam = (param: string): boolean => {
  const normalized = param.toLowerCase();
  return (
    SENSITIVE_QUERY_PARAMS.has(normalized) ||
    isSensitiveField(normalized) ||
    normalized.startsWith('x-amz-') ||
    normalized.startsWith('x-goog-')
  );
};

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
};

// Values of known credential fields embedded in free-form text (log messages,
// breadcrumbs, request bodies): `token=…`, `Authorization: Bearer …`, etc.
const INLINE_SECRET =
  /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-csrf-token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier|token|password|secret)\s*[:=]\s*)(?:(?:bearer|basic)\s+)?("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;

// Postmill-issued token prefixes. API keys (`pm_`), OAuth tokens (`pos_`,
// `posf_`) and federation tokens (`pca_`, `pcs_`) can appear bare in a log line.
const SECRET_TOKEN = /\b(?:pm_|posf_|pos_|pca_|pcs_)[A-Za-z0-9._~+/=-]{8,}\b/g;

const ABSOLUTE_URL = /\bhttps?:\/\/[^\s"'<>]+/gi;

// Routes that accept a credential as a path segment. Sentry copies the raw
// request path into `request.url`, transaction names and breadcrumb URLs, so a
// query-only scrub leaves these bearer secrets in place.
const CREDENTIAL_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  // MCP API key in the path: /mcp/<key>, /sse/<key>, /message/<key>.
  /(\/(?:mcp|sse|message))\/[^/?#\s]+/gi,
  // Per-job webhook HMAC: /media-jobs/webhook/<jobId>/<token>.
  /(\/media-jobs\/webhook\/[^/?#\s]+)\/[^/?#\s]+/gi,
  // One-shot org export download: /org-portability/download/<token>.
  /(\/org-portability\/download)\/[^/?#\s]+/gi,
  // Per-config comms webhook: /webhooks/comms/<identifier>/<token>.
  /(\/webhooks\/comms\/[^/?#\s]+)\/[^/?#\s]+/gi,
  // Public share/report links: /public/<kind>/<token>[/…].
  /(\/public\/(?:campaign-report|analytics-report|calendar-share|design-share))\/[^/?#\s]+/gi,
  // Meta data-deletion status code: /integrations/meta/data-deletion/<code>.
  /(\/integrations\/meta\/data-deletion)\/[^/?#\s]+/gi,
];

// Postmill-issued credentials can also be the only thing identifying a
// credential segment (e.g. `/mcp/pm_live_…` on a route we did not enumerate).
const PATH_TOKEN = /\/(?:pm_|posf_|pos_|pca_|pcs_)[A-Za-z0-9._~+=-]+/g;

function scrubPath(path: string): string {
  if (typeof path !== 'string') return path;
  let scrubbed = path;
  for (const pattern of CREDENTIAL_PATH_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, `$1/${REDACTED}`);
  }
  return scrubbed.replace(PATH_TOKEN, `/${REDACTED}`);
}

function scrubQueryString(queryString: string): string {
  const prefix = queryString.startsWith('?') ? '?' : '';
  const query = prefix ? queryString.slice(1) : queryString;
  const scrubbed = query.replace(/(^|&)([^=&]+)=([^&]*)/g, (match, separator, rawKey) => {
    return isSensitiveQueryParam(safeDecode(rawKey))
      ? `${separator}${rawKey}=${REDACTED}`
      : match;
  });
  return prefix + scrubbed;
}

function scrubQueryParams(value: unknown): unknown {
  if (typeof value === 'string') return scrubQueryString(value);
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (!Array.isArray(entry) || entry.length < 2) return entry;
      const [key, val] = entry;
      return typeof key === 'string' && isSensitiveQueryParam(key)
        ? [key, REDACTED]
        : [key, val];
    });
  }
  if (value && typeof value === 'object') {
    const scrubbed: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      scrubbed[key] = isSensitiveQueryParam(key) ? REDACTED : val;
    }
    return scrubbed;
  }
  return value;
}

export function scrubUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return rawUrl;
  const url = rawUrl
    .replace(/^([a-z][a-z0-9+.-]*:\/\/|\/\/)[^/?#]*@/i, '$1')
    .replace(TOKEN_PATH, `$1${REDACTED}`);
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash =
    hashIndex === -1 ? '' : '#' + scrubQueryString(url.slice(hashIndex + 1));
  const queryIndex = beforeHash.indexOf('?');
  const path = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query =
    queryIndex === -1
      ? ''
      : '?' + scrubQueryString(beforeHash.slice(queryIndex + 1));

  return scrubPath(path) + query + hash;
}

// Structured URL fields (request.url, breadcrumb/span URLs, referer, log
// attributes) keep their path and safe parameters while credential query
// values, userinfo and credential path segments are redacted. Free-form text
// still uses the stricter origin-only reduction below (KAN-1200).
function scrubStructuredUrl(value: string): string {
  return scrubTextPreservingUrls(scrubUrl(value));
}

function scrubTextPreservingUrls(value: string): string {
  return value
    .replace(SECRET_TOKEN, REDACTED)
    .replace(INLINE_SECRET, `$1${REDACTED}`)
    .replace(ABSOLUTE_URL, (url) => scrubUrl(url));
}

function scrubText(value: string): string {
  const scrubbed = scrubTextPreservingUrls(value);
  // Reduce every embedded URL (including JSON-escaped ones) to scheme + host
  // so signed query credentials, userinfo, path and fragment tokens never reach
  // telemetry (KAN-1200).
  return redactUrlsInText(scrubbed);
}

// Sentry's server span copies the raw request into URL-shaped trace fields.
// `url.path` is the pathname-only variant and `http.route` starts as the raw
// path until a framework renames it, so both carry path credentials too.
const SPAN_URL_FIELDS = new Set([
  'url',
  'url.full',
  'url.path',
  'http.url',
  'http.target',
  'http.route',
]);

const URL_FIELD_KEYS = new Set([
  'url',
  'url.full',
  'url.path',
  'http.url',
  'http.target',
  'http.route',
  'from',
  'to',
  'previous',
  'route',
]);

// Replay custom frames are the only recording events `beforeAddRecordingEvent`
// can rewrite. Structured URL fields on navigation/resource spans (`description`,
// `name`, `data.previous`) and breadcrumbs (`data.url` / `from` / `to` /
// `previous` / `route`) keep their path and safe query parameters with
// credentials redacted. Free-form messages and console arguments are reduced to
// the URL origin, while relative paths still have query secrets redacted and
// inline `pm_live_`/`pos_` tokens and `token=…` pairs are masked.
type ReplayScrubMode = 'free' | 'span' | 'breadcrumb';

const REPLAY_SPAN_URL_FIELDS = new Set(['description', 'name']);

const isReplayNavigationOrResourceSpan = (record: Record<string, unknown>): boolean => {
  const payload = record.payload;
  if (!payload || typeof payload !== 'object') return false;
  const op = (payload as Record<string, unknown>).op;
  return typeof op === 'string' && /^(?:navigation|resource)(?:\.|$)/i.test(op);
};

function scrubReplayString(value: string, structuredUrl: boolean): string {
  if (structuredUrl) return scrubStructuredUrl(value);
  // Keep relative-path slow-click redaction and inline secret masking, then
  // reduce every embedded absolute URL to scheme + host.
  return scrubText(scrubUrl(value));
}

function scrubReplayValue(
  value: unknown,
  mode: ReplayScrubMode = 'free',
  key?: string,
): unknown {
  if (typeof value === 'string') {
    const normalizedKey = key?.toLowerCase();
    const structuredUrl =
      normalizedKey !== undefined &&
      ((mode === 'breadcrumb' && URL_FIELD_KEYS.has(normalizedKey)) ||
        (mode === 'span' &&
          (REPLAY_SPAN_URL_FIELDS.has(normalizedKey) ||
            URL_FIELD_KEYS.has(normalizedKey))));
    return scrubReplayString(value, structuredUrl);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => scrubReplayValue(entry, mode));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let childMode: ReplayScrubMode = mode;
    if (record.tag === 'performanceSpan') {
      childMode = isReplayNavigationOrResourceSpan(record) ? 'span' : 'free';
    } else if (record.tag === 'breadcrumb') {
      childMode = 'breadcrumb';
    }
    for (const [childKey, childValue] of Object.entries(record)) {
      record[childKey] = scrubReplayValue(childValue, childMode, childKey);
    }
  }
  return value;
}

/**
 * Redacts credential query values and other secrets from the custom frames
 * Sentry Replay emits (navigation/resource spans and breadcrumbs).
 */
export function scrubReplayEvent(event: any): any {
  if (!event || typeof event !== 'object') return event;
  return scrubReplayValue(event);
}

/**
 * Scrub a telemetry data bag that may hold Sentry's split URL fields. Sentry's
 * outgoing-fetch instrumentation keeps the raw query and fragment in
 * `http.query` / `http.fragment` (breadcrumbs) and `url.query` / `url.fragment`
 * (spans) as bare `?…` strings, so whole-URL redaction never sees them. Drop
 * those fields outright: the URL host and status codes are the useful context,
 * and a query string can only carry credentials. Structured URL fields keep
 * their path and safe query parameters with credential values redacted.
 */
function scrubUrlFields(data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return scrubRequestBody(data);
  }
  const scrubbed: Record<string, any> = {};
  for (const [key, val] of Object.entries(data)) {
    const normalized = key.toLowerCase();
    if (
      normalized === 'http.query' ||
      normalized === 'http.fragment' ||
      normalized === 'url.query' ||
      normalized === 'url.fragment'
    ) {
      continue;
    }
    if (URL_FIELD_KEYS.has(normalized) && typeof val === 'string') {
      scrubbed[key] = scrubStructuredUrl(val);
    } else {
      scrubbed[key] = scrubRequestBody(val);
    }
  }
  return scrubbed;
}

function scrubSpanData(data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const scrubbed = scrubUrlFields(data);
  if (!scrubbed || typeof scrubbed !== 'object' || Array.isArray(scrubbed)) {
    return scrubbed;
  }
  for (const [key, value] of Object.entries(scrubbed)) {
    if (typeof value === 'string' && SPAN_URL_FIELDS.has(key.toLowerCase())) {
      scrubbed[key] = scrubUrl(value);
    }
  }
  return scrubbed;
}

function scrubHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return headers;
  const scrubbed: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (isSensitiveField(key)) {
      scrubbed[key] = REDACTED;
    } else if (key.toLowerCase() === 'referer' && typeof val === 'string') {
      // A callback page sends its own `?code=…&state=…` URL as the Referer.
      scrubbed[key] = scrubStructuredUrl(val);
    } else if (typeof val === 'string') {
      scrubbed[key] = scrubValue(val) as string;
    } else {
      scrubbed[key] = val;
    }
  }
  return scrubbed;
}

function requestPathname(request: Record<string, any>): string | undefined {
  const raw =
    typeof request.url === 'string'
      ? request.url
      : typeof request.path === 'string'
        ? request.path
        : undefined;
  if (!raw) return undefined;

  let pathname: string;
  try {
    pathname = new URL(raw, 'http://localhost').pathname;
  } catch {
    pathname = raw.split(/[?#]/, 1)[0];
  }
  // Sentry may report the externally-prefixed URL; routes themselves have no
  // `/api` prefix.
  return pathname.replace(/^\/api(?=\/)/, '');
}

function isHandshakeBodyRequest(request: Record<string, any>): boolean {
  const pathname = requestPathname(request);
  return !!pathname && HANDSHAKE_BODY_ROUTES.some((route) => route.test(pathname));
}

function scrubRequestData(data: any): any {
  if (!data || typeof data !== 'object') return data;
  const scrubbed = { ...data };
  const scrubHandshakeBody = isHandshakeBodyRequest(scrubbed);
  if (typeof scrubbed.url === 'string') {
    scrubbed.url = scrubStructuredUrl(scrubbed.url);
  }
  if (typeof scrubbed.path === 'string') scrubbed.path = scrubPath(scrubbed.path);
  if (scrubbed.query_string !== undefined) {
    scrubbed.query_string = scrubQueryParams(scrubbed.query_string);
  }
  if (scrubbed.headers) scrubbed.headers = scrubHeaders(scrubbed.headers);
  if (scrubbed.cookies) scrubbed.cookies = REDACTED;
  if (scrubbed.data) {
    if (typeof scrubbed.data === 'string') {
      try {
        const parsed = JSON.parse(scrubbed.data);
        scrubbed.data = JSON.stringify(scrubRequestBody(parsed, scrubHandshakeBody));
      } catch {
        scrubbed.data = REDACTED;
      }
    } else {
      scrubbed.data = scrubRequestBody(scrubbed.data, scrubHandshakeBody);
    }
  }
  return scrubbed;
}

function scrubRequestBody(body: any, scrubHandshakeBody = false): any {
  if (typeof body === 'string') return scrubValue(body);
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body)) {
    return body.map((entry) => scrubRequestBody(entry, scrubHandshakeBody));
  }
  const scrubbed: Record<string, any> = {};
  for (const [key, val] of Object.entries(body)) {
    if (
      isSensitiveField(key) ||
      (scrubHandshakeBody && HANDSHAKE_BODY_FIELDS.has(key.toLowerCase()))
    ) {
      scrubbed[key] = REDACTED;
    } else {
      scrubbed[key] = scrubRequestBody(val, scrubHandshakeBody);
    }
  }
  return scrubbed;
}

function scrubUrlAttributeValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubStructuredUrl(value);
  if (Array.isArray(value)) return value.map(scrubUrlAttributeValue);
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if ('value' in object && ('type' in object || 'unit' in object)) {
      return { ...object, value: scrubUrlAttributeValue(object.value) };
    }
  }
  return scrubAttributeValue(value);
}

function scrubLogAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(attributes)) {
    if (isSensitiveField(key) || SENSITIVE_LOG_ATTRIBUTES.has(key.toLowerCase())) {
      scrubbed[key] = redactAttribute(val);
    } else if (URL_FIELD_KEYS.has(key.toLowerCase())) {
      scrubbed[key] = scrubUrlAttributeValue(val);
    } else {
      scrubbed[key] = scrubAttributeValue(val);
    }
  }
  return scrubbed;
}

function redactAttribute(value: unknown): unknown {
  if (value && typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
    return { ...(value as Record<string, unknown>), value: REDACTED };
  }
  return REDACTED;
}

function scrubAttributeValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubAttributeValue);
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if ('value' in object && ('type' in object || 'unit' in object)) {
      return { ...object, value: scrubAttributeValue(object.value) };
    }
    return scrubRequestBody(object);
  }
  return value;
}

function scrubLogMessage(message: any): any {
  if (typeof message !== 'string' && (message === null || typeof message !== 'object')) {
    return message;
  }

  const isParameterized = typeof message === 'object';
  const scrubbedText = scrubText(String(message));
  if (!isParameterized) return scrubbedText;

  const scrubbed = Object(scrubbedText) as any;
  for (const key of Object.keys(message)) {
    if (/^\d+$/.test(key)) continue;
    if (key === '__sentry_template_string__' && typeof message[key] === 'string') {
      scrubbed[key] = scrubText(message[key]);
    } else if (key === '__sentry_template_values__' && Array.isArray(message[key])) {
      scrubbed[key] = message[key].map((value: unknown) =>
        typeof value === 'string' ? scrubText(value) : value
      );
    } else {
      scrubbed[key] = message[key];
    }
  }
  return scrubbed;
}

/**
 * Scrub Sentry exception values. beforeSend must not rely on request/user/extra
 * scrubbing alone: an Error's message is what lands in
 * `event.exception.values[].value`, and that is where render download errors put
 * their source URL.
 */
function scrubExceptionValues(event: any): void {
  const values = event?.exception?.values;
  if (Array.isArray(values)) {
    for (const value of values) {
      if (value && typeof value.value === 'string') {
        value.value = scrubValue(value.value) as string;
      }
    }
  }
  if (typeof event?.message === 'string') {
    event.message = scrubValue(event.message) as string;
  }
  if (typeof event?.logentry?.message === 'string') {
    event.logentry.message = scrubValue(event.logentry.message) as string;
  }
}

function isInngestRequest(request?: Record<string, any>): boolean {
  if (!request) return false;

  const url = request.url || request.path || '';
  if (typeof url === 'string' && url.indexOf('/api/inngest') > -1) {
    return true;
  }

  const headers = request.headers || {};
  if (headers && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase().startsWith('x-inngest-')) {
        return true;
      }
    }
  }

  return false;
}

export function scrubEvent(event: any): any {
  // Sentry derives transaction names from the raw request path, so an event
  // from `/mcp/<key>` carries the API key in `event.transaction` too.
  if (typeof event.transaction === 'string') {
    event.transaction = scrubUrl(scrubValue(event.transaction) as string);
  }
  // Sampled transactions also carry the raw path outside `request`: on the
  // root trace context, in each span's URL data, and in the span description.
  if (event.contexts?.trace?.data) {
    event.contexts = {
      ...event.contexts,
      trace: {
        ...event.contexts.trace,
        data: scrubSpanData(event.contexts.trace.data),
      },
    };
  }
  if (Array.isArray(event.spans)) {
    event.spans = event.spans.map((span: any) => {
      if (!span || typeof span !== 'object') return span;
      return {
        ...span,
        ...(typeof span.description === 'string'
          ? { description: scrubUrl(scrubValue(span.description) as string) }
          : {}),
        ...(span.data ? { data: scrubSpanData(span.data) } : {}),
      };
    });
  }
  if (event.request) {
    // Inngest payloads are large (but not PII) — drop the body entirely.
    if (isInngestRequest(event.request)) {
      delete event.request.data;
    }
    event.request = scrubRequestData(event.request);
  }
  if (event.user) {
    const user = { ...event.user };
    user.email = REDACTED;
    user.username = REDACTED;
    event.user = user;
  }
  if (event.extra) {
    event.extra = scrubRequestBody(event.extra);
  }
  scrubExceptionValues(event);
  return event;
}

export function scrubLog(log: any): any {
  if (!log || typeof log !== 'object') return log;
  const scrubbed = { ...log };
  scrubbed.message = scrubLogMessage(log.message);
  if (log.attributes && typeof log.attributes === 'object') {
    scrubbed.attributes = scrubLogAttributes(log.attributes);
  }
  return scrubbed;
}

export function scrubBreadcrumb(breadcrumb: any): any {
  if (!breadcrumb || typeof breadcrumb !== 'object') return breadcrumb;
  const scrubbed = { ...breadcrumb };
  if (scrubbed.data && typeof scrubbed.data === 'object') {
    scrubbed.data = scrubUrlFields(scrubbed.data);
    if (scrubbed.data && typeof scrubbed.data === 'object') {
      for (const key of ['url', 'from', 'to']) {
        if (typeof scrubbed.data[key] === 'string') {
          scrubbed.data[key] = scrubUrl(scrubbed.data[key]);
        }
      }
    }
  }
  if (typeof scrubbed.message === 'string') {
    const message = scrubPath(scrubValue(scrubbed.message) as string);
    scrubbed.message = message.length > 500 ? message.slice(0, 500) : message;
  }
  return scrubbed;
}

export { scrubRequestBody };
