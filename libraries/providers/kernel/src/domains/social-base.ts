import { Integration } from '@prisma/client';
import { ChannelSetupDescriptor } from './social-provider';
import { redactUrl } from '../redact';
import type { PostResponse } from './social-provider';
import type { SocialCommentDTO } from './social';
import { randomBytes } from 'node:crypto';

/**
 * SocialAbstract — the base class every social provider extends. Relocated into
 * the kernel (v4.0.0 provider-framework, step 7.5.2) so provider packages no
 * longer depend on `@postmill-ai/nestjs-libraries`.
 *
 * SECURITY-CRITICAL: `fetch()` carries the SSRF + per-channel VPN-egress posture.
 * The behaviour is BYTE-IDENTICAL to the pre-relocation implementation. The only
 * change is that the security primitives are dereferenced from an injected ports
 * object instead of imported directly — this keeps the single-instance symbols
 * (the VPN AsyncLocalStorage in `vpn.context.ts` and the inngest error classes)
 * living in `@postmill-ai/nestjs-libraries` so there is exactly ONE als and the
 * `instanceof` checks in the inngest pipeline stay correct. The ports are wired
 * once at bootstrap via `setSocialFetchPorts` (see DatabaseModule.onModuleInit).
 */
export type ValidityMedia = {
  path: string;
  thumbnail?: string;
};

export type SocialFetchPorts = {
  getVpnDispatcher: () => any | undefined;
  ssrfSafeDispatcher: any;
  isSafePublicHttpsUrl: (url: string) => Promise<boolean>;
  undiciFetch: typeof fetch;
  RefreshTokenError: new (...a: any[]) => Error;
  BadBodyError: new (...a: any[]) => Error;
  timer: (ms: number) => Promise<any>;
  sharp: any;
  readOrFetch: (u: string) => Promise<Buffer>;
  safeFetch: (url: string, init?: any) => Promise<Response>;
};

let _ports: SocialFetchPorts | null = null;

type ImageDimensions = { width: number; height: number };

const IMAGE_DIMENSIONS_TTL_MS = 5 * 60 * 1000;
const IMAGE_DIMENSIONS_CACHE_SIZE = 100;
const imageDimensionsCache = new Map<
  string,
  { value: ImageDimensions; expiresAt: number }
>();
const imageDimensionsPending = new Map<string, Promise<ImageDimensions>>();

function clearImageDimensionsCache(): void {
  imageDimensionsCache.clear();
  imageDimensionsPending.clear();
}

/**
 * Inject the security/runtime primitives used by SocialAbstract.fetch. Called
 * once at bootstrap from a `@postmill-ai/nestjs-libraries` module so the VPN als and
 * inngest error classes remain single-instance. Idempotent.
 */
export function setSocialFetchPorts(p: SocialFetchPorts): void {
  clearImageDimensionsCache();
  _ports = p;
}

/**
 * True for the port-injected RefreshTokenError (dead/revoked credentials).
 * Providers use this to keep auth failures fatal while treating other
 * provider-side failures (throttling, transient errors) as partial-data cases.
 */
export function isRefreshTokenError(err: unknown): boolean {
  return !!_ports?.RefreshTokenError && err instanceof _ports.RefreshTokenError;
}

/**
 * Port-bound `safeFetch`. Provider packages import this from the kernel instead
 * of `@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch`, so the heavy SSRF
 * primitives (`webhook.url.validator` with its class-validator deps and the
 * shared `ssrfSafeDispatcher` Agent) stay in nestjs-libraries as a single
 * instance. Behaviour is identical — the real implementation is injected.
 */
export function safeFetch(url: string, init?: any): Promise<Response> {
  return _ports!.safeFetch(url, init);
}

/**
 * Port-bound `isSafePublicHttpsUrl`. Providers use it to pre-validate
 * user-influenced destination URLs (post media, connect flows) before routing
 * them through `SocialAbstract.fetch`. That transport applies connect-time SSRF
 * protection and per-channel VPN egress. Its `validateRedirects` option adds
 * public-HTTPS validation at the initial URL and every redirect hop.
 */
export function isSafePublicHttpsUrl(url: string): Promise<boolean> {
  return _ports!.isSafePublicHttpsUrl(url);
}

/**
 * True for any spec-compliant FormData (the web-global class, an undici copy,
 * a test double) without depending on a specific implementation's identity.
 */
function isFormDataLike(body: unknown): body is FormData {
  return (
    !!body &&
    typeof (body as any).entries === 'function' &&
    ((body as any)[Symbol.toStringTag] === 'FormData' || body instanceof FormData)
  );
}

const escapeMultipartName = (name: string) =>
  name.replace(/["\r\n]/g, (c) => (c === '"' ? '%22' : ''));

/**
 * Serialize any FormData implementation to a multipart body manually.
 *
 * The injected `undiciFetch` port (node_modules undici) only serializes ITS
 * OWN FormData class — a web-global FormData instance goes out as the literal
 * string "[object FormData]" with content-type text/plain, and strict servers
 * (GoToSocial et al.) reject the request as unparseable. Normalizing here, at
 * the single egress point, fixes every provider's multipart POSTs regardless
 * of which FormData class constructed them.
 */
async function formDataToMultipart(
  form: FormData
): Promise<{ body: Buffer; contentType: string }> {
  const boundary = `----postmillform${randomBytes(12).toString('hex')}`;
  const CRLF = '\r\n';
  const chunks: Buffer[] = [];

  for (const [name, value] of (form as any).entries()) {
    chunks.push(Buffer.from(`--${boundary}${CRLF}`));
    if (typeof value === 'string') {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${escapeMultipartName(name)}"${CRLF}${CRLF}${value}${CRLF}`
        )
      );
    } else {
      const blob = value as Blob;
      const fileName = (value as any).name
        ? `; filename="${escapeMultipartName(String((value as any).name))}"`
        : '';
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${escapeMultipartName(name)}"${fileName}${CRLF}Content-Type: ${blob.type || 'application/octet-stream'}${CRLF}${CRLF}`
        )
      );
      chunks.push(Buffer.from(await blob.arrayBuffer()));
      chunks.push(Buffer.from(CRLF));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--${CRLF}`));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Deprecated aliases for the inngest error classes, kept so relocated providers
 * that do `throw new BadBody(...)` / `new RefreshToken(...)` compile against the
 * kernel. They are Proxy constructors that delegate to the port-injected real
 * classes, so the thrown instance IS a real `BadBodyError`/`RefreshTokenError`
 * (instanceof-correct for the inngest pipeline — the classes never leave
 * nestjs-libraries, preserving the single-instance design).
 * @deprecated import `RefreshTokenError`/`BadBodyError` from inngest/errors.
 */
export const RefreshToken: new (...a: any[]) => Error = new Proxy(
  function () {} as any,
  { construct: (_t, args) => new _ports!.RefreshTokenError(...args) }
) as any;

export const BadBody: new (...a: any[]) => Error = new Proxy(
  function () {} as any,
  { construct: (_t, args) => new _ports!.BadBodyError(...args) }
) as any;

export class NotEnoughScopes {
  constructor(
    public message = 'Not enough scopes, when choosing a provider, please add all the scopes',
    public expected = true
  ) {}
}

// Credential-class headers that must NOT survive a cross-origin redirect. Manual
// redirect following bypasses undici's own stripping, so `validateRedirects`
// replicates it here. Mirrors safeFetch's list (`safe.fetch.ts`).
const CREDENTIAL_HEADER_NAMES = [
  'authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-goog-api-key',
  'x-amz-security-token',
];

// Request-body header names fetch drops when a redirect turns the request into
// a body-less GET.
const REQUEST_BODY_HEADER_NAMES = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
];

// Return the caller's headers without the named entries. Accepts the same
// shapes as fetch: a `Headers` instance, an array of pairs, or a plain object
// (case-insensitive match on the header name).
function stripCredentialHeaders(
  headers: HeadersInit | undefined | null,
  names: string[] = CREDENTIAL_HEADER_NAMES
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const out: Record<string, string> = {};
  const entries: Iterable<[string, string]> =
    headers instanceof Headers
      ? (headers as any).entries()
      : Array.isArray(headers)
        ? (headers as [string, string][])
        : Object.entries(headers as Record<string, string>);
  for (const [key, value] of entries) {
    if (!names.includes(key.toLowerCase())) {
      out[key] = value as string;
    }
  }
  return out;
}

function safeStringify(obj: any) {
  const seen = new WeakSet();

  return JSON.stringify(obj, (key, value) => {
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) {
        return '[Circular]';
      }
      seen.add(value);
    }
    return value;
  });
}

// Meta Graph reports throttling as an HTTP 400 with a numeric error code, not a
// 429, so the generic status check misses it. Confirmed against Meta's current
// rate-limit reference (https://developers.facebook.com/docs/graph-api/overview/rate-limiting):
//   4     - Application request limit reached
//   17    - User request limit reached (older Ads API uses subcode 2446079)
//   32    - Page request limit reached
//   613   - Custom rate limit reached (subcode 1996 means inconsistent volume)
//   80001 - Business Use Case (Pages API) limit: too many calls to this Page
//   80002 - Business Use Case (Instagram) limit: too many calls to this account
// Threads, Instagram and Facebook all extend this class, so the detection lives
// here rather than in each provider's handleErrors.
const GRAPH_THROTTLE_ERROR_CODES = new Set([4, 17, 32, 613, 80001, 80002]);
const GRAPH_THROTTLE_ERROR_SUBCODES = new Set([1996, 2446079]);

function numericCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isGraphThrottle(body: string): boolean {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const error = parsed?.error;
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = numericCode(error.code);
  if (code !== undefined && GRAPH_THROTTLE_ERROR_CODES.has(code)) {
    return true;
  }
  const subcode = numericCode(error.error_subcode);
  return subcode !== undefined && GRAPH_THROTTLE_ERROR_SUBCODES.has(subcode);
}

// 429, the Graph throttle codes/subcodes above, or any response whose body
// mentions a rate limit regardless of casing ("rate_limit", "Rate Limit", …).
function isRateLimited(status: number, body: string): boolean {
  return (
    status === 429 ||
    /rate[_ -]?limit/i.test(body) ||
    isGraphThrottle(body)
  );
}

const IDEMPOTENT_METHODS = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'PUT',
  'DELETE',
]);

// HTTP 500 is ambiguous: the platform may have already performed the write
// before failing to send its response. Retrying a non-idempotent mutation
// (POST/PATCH) can therefore duplicate a post or comment that was in fact
// created, so surface the failure once and let the caller check before retrying.
// Methods not on the idempotent list are treated as unsafe.
function isIdempotentMethod(method: string | undefined): boolean {
  return IDEMPOTENT_METHODS.has((method || 'GET').toUpperCase());
}

/**
 * Thrown when a provider keeps throttling after the in-transport retries are
 * exhausted. Unlike `BadBodyError` this is retriable, so Inngest backs off and
 * runs the step again. `status` keeps the HTTP classification available to
 * callers such as remote deletion, which maps it to its `rate_limited` code.
 */
export class SocialRateLimitError extends Error {
  readonly retryable = true;

  constructor(
    public readonly identifier: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SocialRateLimitError';
  }
}

/**
 * Thrown when a comment write may have reached the provider but the outcome
 * could not be confirmed (timeout/connection loss, 5xx after the request was
 * sent, or a malformed/missing-id success response). The comment may already
 * be public, so callers must check with the provider before retrying instead
 * of issuing a second write. The comment-reply idempotency layer retains its
 * claim for this error and replays the same guidance on a same-key retry.
 */
export class SocialCommentAmbiguousError extends Error {
  readonly retryable = false;

  constructor(
    public readonly identifier: string,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'SocialCommentAmbiguousError';
  }
}

/**
 * Thrown when a fan-out provider write (for example a Reddit root comment on
 * multiple subreddits) has already created one or more platform-side results
 * and a later target failed. The already-created DTOs must be carried on the
 * error so the caller can persist, dispatch, and record them before surfacing
 * the partial failure — retrying the whole fan-out would duplicate the writes
 * that already succeeded.
 */
export class SocialCommentPartialError extends Error {
  readonly retryable = false;

  constructor(
    public readonly identifier: string,
    public readonly comments: SocialCommentDTO[],
    public readonly totalTargets: number,
    public readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'SocialCommentPartialError';
  }
}

/**
 * Thrown when a scheduled comment fan-out (for example a Reddit multi-subreddit
 * thread comment) has already created one or more platform-side results and a
 * later target failed. The successful per-target DTOs travel on the error so the
 * publish pipeline can persist their ids/links and retry only the unfinished
 * targets instead of starting the fan-out again from target zero.
 */
export class SocialPostPartialError extends Error {
  readonly retryable = false;
  readonly results: PostResponse[];
  readonly partialResults: PostResponse[];

  constructor(
    public readonly identifier: string,
    public readonly responses: PostResponse[],
    public readonly totalTargets: number,
    public readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'SocialPostPartialError';
    this.results = responses;
    this.partialResults = responses;
  }

  get completedTargets(): number {
    return this.responses.length;
  }

  get completed(): PostResponse[] {
    return this.responses;
  }

  get completedResponses(): PostResponse[] {
    return this.responses;
  }
}

// Descriptive aliases for callers that name the partial result by the domain
// object it carries (a PostResponse fan-out).
export {
  SocialPostPartialError as SocialPostResponsePartialError,
  SocialPostPartialError as SocialPostFanoutPartialError,
  SocialPostPartialError as SocialCommentFanoutPartialError,
};

export abstract class SocialAbstract {
  abstract identifier: string;
  maxConcurrentJob = 1;

  /**
   * Optional beginner-friendly setup metadata for the per-tenant channel
   * config form (credential labels, portal link, callback instructions).
   * Metadata only — the saved-data contract is unchanged. Surfaced through
   * `IntegrationManager.getSocialProviderCatalog()` as `setup`.
   */
  setupDescriptor?: ChannelSetupDescriptor;

  get commentsCapabilities() {
    return { read: false, reply: false, like: false };
  }

  public handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    return undefined;
  }

  /**
   * Server-side replacement for the old client-side `checkValidity`.
   * Validates the media attached to a post (and its comments) against the
   * provider rules. Returns `true` when valid, or an error message string.
   *
   * `posts` mirrors the client shape: the outer array is the main post followed
   * by each comment, the inner array is the media items for that entry.
   *
   * Note: video-duration validations that used to run in the browser are not
   * re-implemented here (no ffmpeg dependency). Image-dimension checks use sharp.
   */
  async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[]
  ): Promise<string | true> {
    return true;
  }

  /** Reads pixel dimensions, with bounded caching and in-flight deduplication by resolved path. */
  protected async getImageDimensions(
    path: string
  ): Promise<ImageDimensions> {
    // Stored media paths are relative (e.g. "uploads/x.png"); resolve them to a
    // fetchable URL the same way posts.service.updateMedia does.
    const url =
      path?.indexOf('http') === -1
        ? `${process.env.FRONTEND_URL}/${path}`
        : path;
    const cached = imageDimensionsCache.get(url);
    if (cached && cached.expiresAt > Date.now()) {
      imageDimensionsCache.delete(url);
      imageDimensionsCache.set(url, cached);
      return cached.value;
    }
    if (cached) {
      imageDimensionsCache.delete(url);
    }
    const pending = imageDimensionsPending.get(url);
    if (pending) {
      return pending;
    }

    const request = (async () => {
      const { width = 0, height = 0 } = await _ports!.sharp(
        await _ports!.readOrFetch(url)
      ).metadata();
      const value = { width, height };
      imageDimensionsCache.set(url, {
        value,
        expiresAt: Date.now() + IMAGE_DIMENSIONS_TTL_MS,
      });
      if (imageDimensionsCache.size > IMAGE_DIMENSIONS_CACHE_SIZE) {
        const oldest = imageDimensionsCache.keys().next().value;
        if (oldest) {
          imageDimensionsCache.delete(oldest);
        }
      }
      return value;
    })().finally(() => {
      imageDimensionsPending.delete(url);
    });
    imageDimensionsPending.set(url, request);
    return request;
  }

  public async mention(
    token: string,
    d: { query: string },
    id: string,
    integration: Integration
  ): Promise<
    | { id: string; label: string; image: string; doNotCache?: boolean }[]
    | { none: true }
  > {
    return { none: true };
  }

  async runInConcurrent<T>(
    func: (...args: any[]) => Promise<T>,
    ignoreConcurrency?: boolean
  ) {
    let globalErr = {};
    let value: any;
    try {
      value = await func();
    } catch (err) {
      const handle = this.handleErrors(safeStringify(err), 200);
      value = { err: true, value: 'Unknown Error', ...(handle || {}) };
      globalErr = err;
    }

    if (value && value?.err && value?.value) {
      if (value.type === 'refresh-token') {
        throw new _ports!.RefreshTokenError(
          '',
          safeStringify({}),
          {} as any,
          value.value || ''
        );
      }
      throw new _ports!.BadBodyError('', safeStringify(globalErr), {} as any, value.value || '');
    }

    return value;
  }

  /**
   * The per-channel VPN dispatcher for the current async call tree, when one is
   * active. Adapters that wrap an SDK which cannot accept an undici Dispatcher
   * (e.g. the X adapter's `twitter-api-v2` clients) use this to decide whether
   * to install a transport shim that routes through `fetch()`.
   */
  protected getVpnDispatcher(): any | undefined {
    return _ports?.getVpnDispatcher();
  }

  protected async fetchRaw(
    url: string,
    options: RequestInit = {},
    identifier = ''
  ): Promise<Response> {
    // 1H defense-in-depth: every integration call gets connect-time SSRF
    // protection (private-IP blocking, incl. redirect hops) via the undici
    // dispatcher. Callers may override `dispatcher` for trusted first-party
    // hosts. User-influenced media can additionally set `validateRedirects` to
    // require public HTTPS at the initial URL and every manually followed hop.
    //
    // When a per-channel VPN dispatcher is active (set by PostActivity for a
    // VPN-enabled channel), it replaces the SSRF Agent for this leg. Proxying
    // bypasses the connect-time DNS pin, so restore the guarantee the proxy
    // stripped by pre-validating the destination AND every redirect hop as
    // public HTTPS before dispatch.
    const vpnDispatcher = (options as any).dispatcher ? undefined : _ports!.getVpnDispatcher();
    // A VPN dispatcher skips the connect-time DNS pin (the proxy resolves the
    // destination), so redirects MUST be followed manually and every hop
    // re-validated even when the caller did not ask for `validateRedirects`.
    // Otherwise undici auto-follows a 30x and the proxy connects to the new
    // (possibly private) destination unchecked.
    const validateRedirects =
      (options as any).validateRedirects === true || !!vpnDispatcher;
    // D1: bound every outbound provider call by a timeout so one slow platform
    // can't hang the publish concurrency pool. Default OUTBOUND_HTTP_TIMEOUT_MS
    // (30s), merged with any caller-supplied signal. A per-call `timeoutMs`
    // (capped at 5 min, matching safeFetch) extends the budget for known-slow
    // requests such as a video upload.
    const requestedTimeoutMs = Number((options as any).timeoutMs);
    const timeoutMs =
      Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
        ? Math.min(requestedTimeoutMs, 300_000)
        : Number(process.env.OUTBOUND_HTTP_TIMEOUT_MS) > 0
          ? Number(process.env.OUTBOUND_HTTP_TIMEOUT_MS)
          : 30_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const callerSignal = (options as any).signal as AbortSignal | undefined;
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;
    let request: Response;
    try {
      // Transport-level options are not fetch/undici options — strip them
      // before dispatch so they never reach the HTTP client.
      const {
        timeoutMs: _timeoutMs,
        validateRedirects: _validateRedirects,
        ...requestOptions
      } = options as RequestInit & {
        timeoutMs?: number;
        validateRedirects?: boolean;
      };
      // Multipart normalization — see formDataToMultipart. Converted BEFORE
      // the port call so any FormData implementation reaches the wire as a
      // real multipart body.
      let body = requestOptions.body;
      let headers = requestOptions.headers;
      if (isFormDataLike(body)) {
        const multipart = await formDataToMultipart(body);
        body = multipart.body as any;
        headers = {
          ...((headers as Record<string, string>) || {}),
          'content-type': multipart.contentType,
        } as any;
      }
      let method = requestOptions.method;
      let currentUrl = url;
      for (let redirectCount = 0; ; redirectCount++) {
        if (
          validateRedirects &&
          !(await _ports!.isSafePublicHttpsUrl(currentUrl))
        ) {
          // Preserve the established initial-URL error for VPN egress; a
          // blocked redirect hop keeps the generic manual-redirect error.
          if (vpnDispatcher && redirectCount === 0) {
            throw new _ports!.BadBodyError(
              identifier,
              '{}',
              options.body || '{}',
              'Blocked non-public destination over VPN'
            );
          }
          throw new Error('Blocked URL');
        }
        request = (await _ports!.undiciFetch(currentUrl, {
          ...(requestOptions as any),
          ...(validateRedirects ? { redirect: 'manual' } : {}),
          ...(method ? { method } : {}),
          body,
          headers,
          signal,
          // dispatcher is an undici-only RequestInit option, absorbed by the cast below
          dispatcher: (options as any).dispatcher ?? vpnDispatcher ?? _ports!.ssrfSafeDispatcher,
        } as any)) as unknown as Response;
        if (
          !validateRedirects ||
          request.status < 300 ||
          request.status >= 400
        ) {
          break;
        }
        const location = request.headers.get('location');
        if (!location) {
          throw new Error('Redirect without Location');
        }
        if (redirectCount >= 5) {
          throw new Error('Too many redirects');
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error('Invalid redirect target');
        }
        // Manual redirect following skips undici's credential handling: drop
        // credential-class headers as soon as a hop leaves the original origin.
        if (new URL(currentUrl).origin !== new URL(url).origin) {
          headers = stripCredentialHeaders(headers);
        }
        // Keep fetch's method rules for a followed redirect (undici applies
        // them when it follows redirects itself): a 303, or a 301/302 after a
        // POST, continues as a GET without the request body.
        const verb = (method ?? 'GET').toUpperCase();
        if (
          (request.status === 303 && verb !== 'GET' && verb !== 'HEAD') ||
          ((request.status === 301 || request.status === 302) && verb === 'POST')
        ) {
          method = 'GET';
          body = undefined;
          headers = stripCredentialHeaders(headers, REQUEST_BODY_HEADER_NAMES);
        }
      }
    } catch (err: any) {
      if (timeoutSignal.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        const timeoutError = new Error(
          `Outbound request to ${identifier || redactUrl(url)} timed out after ${timeoutMs}ms`
        );
        timeoutError.name = 'TimeoutError';
        throw timeoutError;
      }
      throw err;
    }

    return request;
  }

  /**
   * Run work that follows a successful platform write: a permalink/metadata
   * lookup, a media upload for an already-created post, or a publish-status
   * poll.
   *
   * The write has already happened, so a failure here must NEVER escape as a
   * retriable error — Inngest would re-run the whole step and the post/comment
   * would be duplicated. Convert every failure to the non-retriable
   * `BadBodyError` that release already raised for these lookups. Callers that
   * can publish without the result should catch it and fall back to the id they
   * already have.
   */
  protected async fetchAfterWrite<T>(
    lookup: () => Promise<T>,
    message?: string
  ): Promise<T> {
    try {
      return await lookup();
    } catch (err) {
      if (err instanceof _ports!.BadBodyError) {
        throw err;
      }
      const status =
        err instanceof SocialRateLimitError ? err.status : undefined;
      const failureMessage =
        message ??
        (err instanceof SocialRateLimitError
          ? err.message
          : 'The content was published, but the follow-up lookup failed');
      throw new _ports!.BadBodyError('', '{}', '{}', failureMessage, status);
    }
  }

  async fetch(
    url: string,
    options: RequestInit = {},
    identifier = '',
    totalRetries = 0,
    ignoreConcurrency = false,
    message = '',
  ): Promise<Response> {
    const request = await this.fetchRaw(url, options, identifier);

    // Any 2xx is success — e.g. Dribbble's shot creation returns 202 Accepted
    // with a Location header; Discord's message delete returns 204 No Content.
    if (request.status >= 200 && request.status < 300) {
      return request;
    }

    let json = '{}';
    try {
      json = await request.text();
    } catch (err) {
      json = '{}';
    }

    const handleError = this.handleErrors(json || '{}', request.status);
    // HTTP 500 is ambiguous even when the body looks rate-limited or a provider
    // maps it to a retryable error: the write may already have landed. Only
    // idempotent methods may retry a 500, whether mapped, rate-limited, or
    // unmapped. Non-500 provider retries keep their existing behaviour.
    const rateLimited =
      isRateLimited(request.status, json) &&
      (request.status !== 500 || isIdempotentMethod(options.method));
    const retryableServerError =
      request.status === 500 &&
      isIdempotentMethod(options.method) &&
      (!handleError || handleError.type === 'retry');

    if (
      rateLimited ||
      retryableServerError ||
      (request.status !== 500 && handleError?.type === 'retry')
    ) {
      if (totalRetries > 2) {
        // Throttling is transient. A BadBodyError is a NonRetriableError, which
        // makes Inngest drop the post permanently; surface a retriable error
        // instead so Inngest's own backoff can publish it later.
        if (rateLimited) {
          const detail = handleError?.value || message;
          throw new SocialRateLimitError(
            identifier,
            request.status,
            `${identifier || 'Provider'} is rate-limiting requests after ${totalRetries} retries (HTTP ${request.status}): ${
              detail && detail !== 'Unknown Error'
                ? detail
                : 'rate limit exceeded'
            }`
          );
        }
        throw new _ports!.BadBodyError(
          identifier,
          '{}',
          options.body || '{}',
          message,
          request.status
        );
      }
      await _ports!.timer(5000);
      return this.fetch(
        url,
        options,
        identifier,
        totalRetries + 1,
        ignoreConcurrency,
        handleError?.value || 'Unknown Error'
      );
    }

    if (
      (request.status === 401 &&
        (handleError?.type === 'refresh-token' || !handleError)) ||
      handleError?.type === 'refresh-token'
    ) {
      throw new _ports!.RefreshTokenError(
        identifier,
        json,
        options.body!,
        handleError?.value
      );
    }

    throw new _ports!.BadBodyError(
      identifier,
      json,
      options.body!,
      handleError?.value || 'Unknown Error',
      request.status
    );
  }

  checkScopes(required: string[], got: string | string[]) {
    if (Array.isArray(got)) {
      if (!required.every((scope) => got.includes(scope))) {
        throw new NotEnoughScopes();
      }

      return true;
    }

    const newGot = decodeURIComponent(got);

    const splitType = newGot.indexOf(',') > -1 ? ',' : ' ';
    const gotArray = newGot.split(splitType);
    if (!required.every((scope) => gotArray.includes(scope))) {
      throw new NotEnoughScopes();
    }

    return true;
  }
}
