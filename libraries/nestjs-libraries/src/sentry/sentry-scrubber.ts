// Header names are case-insensitive (Node lowercases incoming HTTP field names),
// and Sentry's request-data integration copies the normalized lowercase names into
// event.request.headers. Match on a lowercased copy so every casing is covered.
const SENSITIVE_FIELDS = new Set([
  'Authorization', 'auth', 'cookie', 'showorg', 'impersonate',
  'apiKey', 'api_key', 'pos_', 'pca_', 'pcs_', 'pm_', 'posf_',
  'password', 'secret', 'accessToken', 'access_token',
  'refreshToken', 'refresh_token', 'token', 'id_token', 'code_verifier',
].map((field) => field.toLowerCase()));

const REDACTED = '[REDACTED]';

const isSensitiveField = (field: string): boolean =>
  SENSITIVE_FIELDS.has(field.toLowerCase());

function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const normalized = value.toLowerCase();
    for (const prefix of SENSITIVE_FIELDS) {
      if (normalized.startsWith(prefix + ':') || normalized.startsWith(prefix + '=')) return REDACTED;
    }
  }
  return value;
}

function scrubHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return headers;
  const scrubbed: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (isSensitiveField(key)) {
      scrubbed[key] = REDACTED;
    } else {
      scrubbed[key] = val;
    }
  }
  return scrubbed;
}

function scrubRequestData(data: any): any {
  if (!data || typeof data !== 'object') return data;
  const scrubbed = { ...data };
  if (scrubbed.headers) scrubbed.headers = scrubHeaders(scrubbed.headers);
  if (scrubbed.cookies) scrubbed.cookies = REDACTED;
  if (scrubbed.data && typeof scrubbed.data === 'string') {
    try {
      const parsed = JSON.parse(scrubbed.data);
      scrubbed.data = JSON.stringify(scrubRequestBody(parsed));
    } catch {
      scrubbed.data = REDACTED;
    }
  }
  return scrubbed;
}

function scrubRequestBody(body: any): any {
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body)) return body.map(scrubRequestBody);
  const scrubbed: Record<string, any> = {};
  for (const [key, val] of Object.entries(body)) {
    if (isSensitiveField(key)) {
      scrubbed[key] = REDACTED;
    } else {
      scrubbed[key] = typeof val === 'object' && val !== null ? scrubRequestBody(val) : val;
    }
  }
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
    user.email = REDACTED;
    user.username = REDACTED;
    event.user = user;
  }
  if (event.extra) {
    const extra = { ...event.extra };
    for (const key of Object.keys(extra)) {
      extra[key] = scrubRequestBody(extra[key]);
    }
    event.extra = extra;
  }
  return event;
}

export { scrubRequestBody };
