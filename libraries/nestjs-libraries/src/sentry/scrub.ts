import { redactUrlsInText } from '@postmill-ai/nestjs-libraries/utils/url-redaction';

const SENSITIVE_FIELDS = new Set([
  'Authorization', 'auth', 'cookie', 'showorg', 'impersonate',
  'apiKey', 'api_key', 'pos_', 'pca_', 'pcs_', 'pm_', 'posf_',
  'password', 'secret', 'accessToken', 'access_token',
  'refreshToken', 'refresh_token', 'token', 'id_token', 'code_verifier',
]);

/**
 * Scrub a single string value: credential-prefixed values are dropped, and
 * embedded URLs are reduced to their origin so signed query credentials,
 * userinfo, and path/fragment tokens never reach Sentry (KAN-1200).
 */
function scrubValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  for (const prefix of SENSITIVE_FIELDS) {
    if (value.startsWith(prefix + ':') || value.startsWith(prefix + '=')) {
      return '[REDACTED]';
    }
  }
  return redactUrlsInText(value);
}

function scrubHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return headers;
  const scrubbed: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    scrubbed[key] = SENSITIVE_FIELDS.has(key)
      ? '[REDACTED]'
      : (scrubValue(val) as string);
  }
  return scrubbed;
}

function scrubRequestData(data: any): any {
  if (!data || typeof data !== 'object') return data;
  const scrubbed = { ...data };
  if (scrubbed.headers) scrubbed.headers = scrubHeaders(scrubbed.headers);
  if (scrubbed.cookies) scrubbed.cookies = '[REDACTED]';
  if (typeof scrubbed.url === 'string') scrubbed.url = scrubValue(scrubbed.url);
  if (scrubbed.data && typeof scrubbed.data === 'string') {
    try {
      const parsed = JSON.parse(scrubbed.data);
      scrubbed.data = JSON.stringify(scrubRequestBody(parsed));
    } catch {
      scrubbed.data = '[REDACTED]';
    }
  }
  return scrubbed;
}

export function scrubRequestBody(body: any): any {
  if (body == null) return body;
  if (typeof body !== 'object') return scrubValue(body);
  if (Array.isArray(body)) return body.map(scrubRequestBody);
  const scrubbed: Record<string, any> = {};
  for (const [key, val] of Object.entries(body)) {
    if (SENSITIVE_FIELDS.has(key)) {
      scrubbed[key] = '[REDACTED]';
    } else if (typeof val === 'object' && val !== null) {
      scrubbed[key] = scrubRequestBody(val);
    } else {
      scrubbed[key] = scrubValue(val);
    }
  }
  return scrubbed;
}

/**
 * Scrub a telemetry data bag that may hold Sentry's split URL fields. Sentry's
 * outgoing-fetch instrumentation keeps the raw query and fragment in
 * `http.query` / `http.fragment` (breadcrumbs) and `url.query` / `url.fragment`
 * (spans) as bare `?…` strings, so the whole-URL redaction in
 * `scrubRequestBody` never sees them. Drop those fields outright: the URL host
 * and status codes are the useful context, and a query string can only carry
 * credentials.
 */
function scrubUrlFields(data: any): any {
  const scrubbed = scrubRequestBody(data);
  if (!scrubbed || typeof scrubbed !== 'object' || Array.isArray(scrubbed)) {
    return scrubbed;
  }
  delete scrubbed['http.query'];
  delete scrubbed['http.fragment'];
  delete scrubbed['url.query'];
  delete scrubbed['url.fragment'];
  return scrubbed;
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
        value.value = scrubValue(value.value);
      }
    }
  }
  if (typeof event?.message === 'string') {
    event.message = scrubValue(event.message);
  }
  if (typeof event?.logentry?.message === 'string') {
    event.logentry.message = scrubValue(event.logentry.message);
  }
}

export function scrubEvent(event: any): any {
  if (event.request) {
    // Inngest payloads are large (but not PII) — drop the body entirely.
    if (isInngestRequest(event.request)) {
      delete event.request.data;
    }
    event.request = scrubRequestData(event.request);
  }
  if (event.user) {
    const user = { ...event.user };
    user.email = '[REDACTED]';
    user.username = '[REDACTED]';
    event.user = user;
  }
  if (event.extra) {
    const extra = { ...event.extra };
    for (const key of Object.keys(extra)) {
      extra[key] = scrubRequestBody(extra[key]);
    }
    event.extra = extra;
  }
  scrubExceptionValues(event);
  if (Array.isArray(event.spans)) {
    for (const span of event.spans) {
      if (span && typeof span.data === 'object' && span.data !== null) {
        span.data = scrubUrlFields(span.data);
      }
    }
  }
  const traceData = event.contexts?.trace?.data;
  if (traceData && typeof traceData === 'object') {
    event.contexts.trace.data = scrubUrlFields(traceData);
  }
  return event;
}

export function scrubBreadcrumb(breadcrumb: any): any {
  if (breadcrumb.data) {
    breadcrumb.data = scrubUrlFields(breadcrumb.data);
  }
  if (typeof breadcrumb.message === 'string') {
    const scrubbed = scrubValue(breadcrumb.message) as string;
    breadcrumb.message =
      scrubbed.length > 500 ? scrubbed.slice(0, 500) : scrubbed;
  }
  return breadcrumb;
}
