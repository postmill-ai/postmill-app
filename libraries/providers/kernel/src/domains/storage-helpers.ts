import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import net from 'node:net';
import type { Socket } from 'node:net';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { randomBytes } from 'crypto';
import { createReadStream, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { isAbsolute, relative, resolve } from 'path';
import type { Readable } from 'stream';
import * as fileType from 'file-type';
import { CredentialField } from '../manifest';
import { ProviderModule, ProviderRuntimeContext } from '../module';
import { LoggerPort, SafeFetchPort, SsrfSafeLookup } from '../ports';
import { StorageCapability, StorageFileEntry } from './storage';
import { UploadValidationError } from '../errors';
import {
  readCappedArrayBuffer,
  ResponseSizeLimitError,
} from './media-guards';

// ── file-type compat shim ──────────────────────────────────────────────────
// `file-type` renamed its named exports between v16 (`fromBuffer` / `fromFile`)
// and v21 (`fileTypeFromBuffer` / `fileTypeFromFile`). A transitive dependency
// can hoist v21 over our declared ^16.5.4, which made every upload throw
// `fromBuffer is not a function`. Resolve whichever pair the loaded version
// actually exposes so we work under either major.
export type DetectedFileType = { ext: string; mime: string } | undefined;

const ft = fileType as unknown as Record<string, unknown>;

const pick = (...names: string[]): ((...a: any[]) => any) | undefined => {
  for (const name of names) {
    try {
      const fn = ft[name];
      if (typeof fn === 'function') return fn as (...a: any[]) => any;
    } catch {
      // strict module mock with no such export — keep looking.
    }
  }
  return undefined;
};

export const fromBuffer = (
  input: Uint8Array | ArrayBuffer,
): Promise<DetectedFileType> => {
  const fn = pick('fromBuffer', 'fileTypeFromBuffer');
  return fn ? fn(input) : Promise.resolve(undefined);
};

export const fromFile = (path: string): Promise<DetectedFileType> => {
  const fn = pick('fromFile', 'fileTypeFromFile');
  return fn ? fn(path) : Promise.resolve(undefined);
};

const TEXT_DOCUMENT_TYPES = new Map<string, { ext: string; mime: string }>([
  ['txt', { ext: 'txt', mime: 'text/plain' }],
  ['md', { ext: 'md', mime: 'text/markdown' }],
  ['csv', { ext: 'csv', mime: 'text/csv' }],
  ['tsv', { ext: 'tsv', mime: 'text/tab-separated-values' }],
  ['json', { ext: 'json', mime: 'application/json' }],
]);

/**
 * Resolve the document MIME carried by a filename extension. Text documents
 * have no magic bytes, so this is the only way to keep `text/markdown`,
 * `text/csv`, etc. intact when the bytes alone cannot identify them.
 */
export function textDocumentForFileName(
  name: string | null | undefined,
): { ext: string; mime: string } | undefined {
  if (typeof name !== 'string') return undefined;
  const base = name.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return undefined;
  return TEXT_DOCUMENT_TYPES.get(base.slice(dot + 1).toLowerCase());
}

/** Identity categories used in `File.type`; never valid content types. */
const FILE_CATEGORY_VALUES = new Set([
  'image',
  'video',
  'audio',
  'document',
  'photo',
]);

/**
 * Normalise a declared content type, rejecting category values (`document`,
 * `image`, …) and anything that is not a concrete `type/subtype`. Callers pass
 * `File.type` in some legacy paths, and treating it as a MIME made every
 * document move fail at the storage layer.
 */
export function normalizeDeclaredMime(
  contentType: string | null | undefined,
): string | undefined {
  if (typeof contentType !== 'string') return undefined;
  const value = contentType.split(';')[0].trim().toLowerCase();
  if (!value || FILE_CATEGORY_VALUES.has(value)) return undefined;
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(value) ? value : undefined;
}

/**
 * Sniff a text payload that `file-type` cannot identify (TXT/MD/CSV/TSV).
 * Returns `application/json` for valid JSON and `text/plain` otherwise, so a
 * text document is never rejected just because its filename was unavailable.
 */
export async function detectTextMime(
  buffer: Buffer,
): Promise<string | undefined> {
  if (!buffer.length || buffer.includes(0)) return undefined;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return undefined;
  }
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      JSON.parse(text);
      return 'application/json';
    } catch {
      // Not JSON after all — fall through to plain text.
    }
  }
  return 'text/plain';
}

export const detectTextDocument = async (value: any): Promise<DetectedFileType> => {
  const detected = textDocumentForFileName(
    typeof value.originalname === 'string' ? value.originalname : undefined,
  );
  if (!detected) return undefined;

  let bytes: Buffer | undefined;
  if (value.buffer && Buffer.isBuffer(value.buffer)) {
    bytes = value.buffer;
  } else if (typeof value.path === 'string') {
    const resolved = resolve(value.path);
    const rel = relative(resolve(tmpdir()), resolved);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    bytes = await readFile(resolved);
  }
  if (!bytes || bytes.includes(0)) return undefined;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return detected;
  } catch {
    return undefined;
  }
};

// ── data: URL parsing ───────────────────────────────────────────────────────
/**
 * Parses a `data:` URL into a Buffer and its mime type. Returns null when the
 * value is not a valid data URL.
 */
export function parseDataUrl(
  value: string,
): { buffer: Buffer; mime: string } | null {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value);
  if (!match) {
    return null;
  }

  const mime = match[1] || 'application/octet-stream';
  const isBase64 = !!match[2];
  const data = match[3];

  const buffer = isBase64
    ? Buffer.from(data, 'base64')
    : Buffer.from(decodeURIComponent(data), 'utf-8');

  return { buffer, mime };
}

// Remote `uploadSimple` sources are channel avatars/page pictures or generated
// post images. Cap the download well above the 10 MB per-image upload limit but
// low enough that a compromised/broken picture host cannot exhaust the backend
// heap: the reader aborts as soon as the running total passes this.
export const DEFAULT_REMOTE_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Read a remote `uploadSimple` response into a Buffer with a hard byte cap.
 * Unlike `response.arrayBuffer()`, this stops reading the moment the cap is
 * exceeded, so a missing/false Content-Length cannot buffer the whole body.
 * An over-cap response throws `UploadValidationError`, the same error an
 * unsupported type raises.
 */
export async function readRemoteUploadBody(
  response: Response,
  maxBytes = DEFAULT_REMOTE_UPLOAD_MAX_BYTES,
): Promise<Buffer> {
  try {
    return await readCappedArrayBuffer(response, maxBytes);
  } catch (err) {
    if (err instanceof ResponseSizeLimitError) {
      throw new UploadValidationError(
        `Remote file exceeds the maximum allowed size of ${maxBytes} bytes.`,
      );
    }
    throw err;
  }
}

function stripQueryStringAndExtractKey(filePath: string): string | undefined {
  let pathname: string;
  try {
    pathname = new URL(filePath).pathname;
  } catch {
    pathname = filePath.split('?')[0];
  }
  return pathname.includes('/') ? pathname.split('/').pop() : pathname;
}

const withoutTrailingSlash = (value: string) => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
};

/**
 * Public base URL for objects in an S3-family bucket. An explicit Public URL
 * (CDN or custom domain) wins; otherwise a custom endpoint uses the same
 * path-style addressing as the S3 client (`<endpoint>/<bucket>`), and only
 * native AWS S3 (no custom endpoint) gets the virtual-hosted amazonaws.com URL.
 *
 * Returning undefined means no reachable public reference can be derived; the
 * adapter rejects such a config before any upload can run.
 */
export const resolveS3PublicBaseUrl = ({
  type,
  region,
  bucket,
  endpoint,
  publicUrl,
}: {
  type: string;
  region: string;
  bucket: string;
  endpoint?: string;
  publicUrl?: string;
}): string | undefined => {
  if (publicUrl) {
    return withoutTrailingSlash(publicUrl);
  }
  if (endpoint) {
    return `${withoutTrailingSlash(endpoint)}/${encodeURIComponent(bucket)}`;
  }
  if (type === 'S3') {
    return `https://${bucket}.s3.${region}.amazonaws.com`;
  }
  return undefined;
};

const IDRIVE_E2_REGION_CODES = new Set([
  'us-west-1',
  'us-west-2',
  'us-west-3',
  'us-west-4',
  'us-southwest-1',
  'us-midwest-1',
  'us-central-1',
  'us-east-1',
  'us-southeast-1',
  'ca-east-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-west-4',
  'eu-central-1',
  'eu-central-2',
  'eu-south-1',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-northeast-1',
]);

/**
 * Resolve the region an S3-family adapter actually uses when the stored config
 * leaves it blank. Shared by the provider modules and the provenance backfill
 * so persisted URLs and their ownership prefixes cannot drift.
 */
export function resolveS3StorageRegion(
  type: string,
  region: string | undefined,
): string | undefined {
  const resolved = region || undefined;
  switch (type) {
    case 'DIGITALOCEAN_SPACES':
      return resolved || 'nyc3';
    case 'HETZNER':
      return resolved || 'fsn1';
    case 'SCALEWAY':
      return resolved || 'fr-par';
    case 'STORJ':
      return resolved || 'us-1';
    case 'VULTR':
      return resolved || 'ewr1';
    case 'S3_COMPATIBLE':
    case 'LINODE':
    case 'WASABI':
      return resolved || 'us-east-1';
    default:
      return resolved;
  }
}

// IDrive e2 publishes one S3 service endpoint per bucket region. When the
// operator leaves the optional custom endpoint blank we derive the documented
// hostname from the region code instead of guessing a vendor domain.
// https://www.idrive.com/s3-storage-e2/e2-endpoint-urls
export function resolveIdriveE2Endpoint(
  region: string | undefined,
  endpoint: string | undefined,
): string {
  const customEndpoint = endpoint?.trim();
  if (customEndpoint) return customEndpoint;

  const normalizedRegion = region?.trim().toLowerCase();
  if (normalizedRegion && IDRIVE_E2_REGION_CODES.has(normalizedRegion)) {
    return `https://s3.${normalizedRegion}.idrivee2.com`;
  }

  // Refuse before any outbound request: an unrecognised/blank region has no
  // safe endpoint to infer, and deriving a made-up host would silently send
  // credentials to a non-IDrive domain.
  throw new Error(
    'IDrive e2 requires a documented region code (for example us-east-1) ' +
      'or an explicit custom endpoint URL (for example ' +
      'https://s3.us-east-1.idrivee2.com).',
  );
}

/**
 * Resolve the effective endpoint an S3-family adapter uses. Explicit custom
 * endpoints win; each vendor otherwise derives its documented default from the
 * resolved region. Throws for configs the adapter itself rejects before any
 * upload can persist a URL.
 */
export function resolveS3StorageEndpoint(
  type: string,
  region: string | undefined,
  endpoint: string | undefined,
): string | undefined {
  switch (type) {
    case 'S3_COMPATIBLE':
      if (!endpoint) {
        throw new Error(
          'A generic S3-compatible provider requires a custom endpoint URL ' +
            '(e.g. https://s3.example.com).',
        );
      }
      return endpoint;
    case 'IDRIVE_E2':
      return resolveIdriveE2Endpoint(region, endpoint);
    case 'BACKBLAZE_B2':
      return endpoint || `https://s3.${region}.backblazeb2.com`;
    case 'DIGITALOCEAN_SPACES':
      return endpoint || `https://${region}.digitaloceanspaces.com`;
    case 'HETZNER':
      return endpoint || `https://${region}.your-objectstorage.com`;
    case 'LINODE':
      return endpoint || `https://${region}.linodeobjects.com`;
    case 'SCALEWAY':
      return endpoint || `https://s3.${region}.scw.cloud`;
    case 'STORJ':
      return endpoint || 'https://gateway.storjshare.io';
    case 'VULTR':
      return endpoint || `https://${region}.vultrobjects.com`;
    case 'WASABI':
      return endpoint || `https://s3.${region}.wasabisys.com`;
    case 'S3':
    default:
      return endpoint || undefined;
  }
}

const encodeStorageKey = (key: string) =>
  key.split('/').map((segment) => encodeURIComponent(segment)).join('/');

const ALLOWED_MIME_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  // Keep in lockstep with UPLOAD_ALLOWED_MIME_TYPES (helpers/upload-limits.client):
  // the upload pipe accepts these, and this adapter re-sniffs — a mismatch
  // rejects the file at the storage layer after the pipe let it through.
  'video/webm',
  'audio/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
  'audio/x-m4a',
  'audio/aac',
  'audio/x-wav',
  'video/quicktime',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'font/ttf',
  'font/otf',
  'font/woff2',
]);

// §6.2: allowlist for `writeBuffer`, which lands provider/AI-generated artifacts
// and cross-provider save copies. It is a superset of the upload allowlist above:
// it adds video/x-m4v, audio/mp3 and application/zip, and includes PDFs and the
// upload text types so a library file can be moved between storage providers
// without losing its MIME. This blocks a provider from landing `text/html` (or
// any other active type) in the org bucket, where it could be served and
// executed. Types without dependable magic bytes use the caller's declared
// content-type only after passing this allowlist.
export const STORED_ARTIFACT_ALLOWED_MIME = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  'video/webm',
  // file-type sniffs .mov/.m4v provider artifacts as these; rejecting them here
  // would fail the whole media job after the (paid) render succeeded.
  'video/quicktime',
  'video/x-m4v',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/webm',
  // Safari/MediaRecorder uploads sniff to these; the upload pipe admits them, so
  // the artifact allowlist must too or a completed audio file cannot be moved.
  'audio/x-m4a',
  'audio/aac',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'font/ttf',
  'font/otf',
  'font/woff2',
  // Inert archive type (never rendered/executed in place) — the Designer
  // `.pdesign` export artifact is a zip and lands through writeBuffer.
  'application/zip',
]);

const STORED_ARTIFACT_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/json': 'json',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/x-wav': 'wav',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'font/woff2': 'woff2',
};

/**
 * Resolve the MIME type and extension for a stored artifact from the sniffed
 * magic bytes or the caller's declared content type. Categories such as
 * `document` are ignored. Text-only payloads that cannot be sniffed fall back
 * to a text MIME instead of `application/octet-stream`, which is not on the
 * stored-artifact allowlist.
 */
export async function resolveStoredArtifactType(
  buffer: Buffer,
  contentType?: string,
): Promise<{ mime: string; ext: string }> {
  const detected = await fromBuffer(buffer);
  const mime =
    detected?.mime ||
    normalizeDeclaredMime(contentType) ||
    (await detectTextMime(buffer)) ||
    'application/octet-stream';
  const ext = detected?.ext || STORED_ARTIFACT_EXTENSIONS[mime] || 'bin';
  return { mime, ext };
}

export async function storedArtifactFile(filePath: string, contentType?: string) {
  const detected = await fromFile(filePath);
  const mime =
    detected?.mime ||
    normalizeDeclaredMime(contentType) ||
    textDocumentForFileName(filePath)?.mime ||
    'application/octet-stream';
  if (!STORED_ARTIFACT_ALLOWED_MIME.has(mime)) {
    throw new UploadValidationError(`Unsupported stored artifact type: ${mime}`);
  }
  return {
    mime,
    ext: detected?.ext || STORED_ARTIFACT_EXTENSIONS[mime] || 'bin',
    size: statSync(filePath).size,
  };
}

/**
 * The S3 SDK bypasses `safeFetch`, so a tenant-supplied endpoint could make the
 * backend connect to loopback/private services. Hand the SDK a Node agent whose
 * `lookup` is the host's DNS-pinned SSRF check (`ssrfSafeDispatcher`'s lookup),
 * closing the DNS-rebinding window the save-time URL validation leaves open.
 */
const S3_CONNECTION_TIMEOUT_MS = 10_000;
// NodeHttpHandler leaves requestTimeout and socketTimeout disabled (0) by
// default, so an accepted-but-stalled object-store request could hang forever.
// Bound both the overall request and socket inactivity while leaving room for
// large streamed uploads/downloads that keep making progress.
const S3_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const S3_SOCKET_TIMEOUT_MS = 60 * 1000;

export interface SsrfSafeS3TimeoutOptions {
  connectionTimeout?: number;
  requestTimeout?: number;
  socketTimeout?: number;
}

type S3HandlerRequest = Parameters<NodeHttpHandler['handle']>[0];
type S3HandlerOptions = NonNullable<Parameters<NodeHttpHandler['handle']>[1]>;
type S3HandlerResult = Awaited<ReturnType<NodeHttpHandler['handle']>>;
type S3AbortSignal = {
  aborted?: boolean;
  reason?: unknown;
  addEventListener?: (
    type: 'abort',
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
  removeEventListener?: (type: 'abort', listener: () => void) => void;
};
type S3ResponseBody = Readable & {
  socket?: Socket;
  readableEnded?: boolean;
  destroyed?: boolean;
};

function createS3TimeoutError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'TimeoutError',
    code: 'ETIMEDOUT',
  });
}

function createS3AbortError(reason: unknown): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  if (reason !== undefined) (error as Error & { cause?: unknown }).cause = reason;
  return error;
}

/**
 * `NodeHttpHandler` only warns on `requestTimeout` unless
 * `throwOnRequestTimeout` is set, and it clears every timeout timer as soon as
 * response headers arrive. That leaves two hang windows for an S3/R2 request:
 * a server that trickles forever bypasses the overall request cap, and a
 * response body that stalls after fast headers is never bounded by
 * `socketTimeout`. This handler keeps the DNS-pinned agents and connection
 * timeout, makes `requestTimeout` abort, and adds guards that stay active for
 * the full request/response-body lifetime.
 */
export class SsrfSafeS3HttpHandler extends NodeHttpHandler {
  private readonly requestTimeoutMs: number;
  private readonly socketTimeoutMs: number;

  constructor(lookup: SsrfSafeLookup, overrides: SsrfSafeS3TimeoutOptions = {}) {
    const connectionTimeout =
      overrides.connectionTimeout ?? S3_CONNECTION_TIMEOUT_MS;
    const requestTimeout = overrides.requestTimeout ?? S3_REQUEST_TIMEOUT_MS;
    const socketTimeout = overrides.socketTimeout ?? S3_SOCKET_TIMEOUT_MS;
    const agentOptions = {
      keepAlive: true,
      maxSockets: 50,
      lookup,
    };
    super({
      httpAgent: new HttpAgent(agentOptions),
      httpsAgent: new HttpsAgent(agentOptions),
      connectionTimeout,
      requestTimeout,
      socketTimeout,
      throwOnRequestTimeout: true,
    });
    this.requestTimeoutMs = requestTimeout;
    this.socketTimeoutMs = socketTimeout;
  }

  override async handle(
    request: S3HandlerRequest,
    options: S3HandlerOptions = {},
  ): Promise<S3HandlerResult> {
    const requestTimeoutMs = options.requestTimeout ?? this.requestTimeoutMs;
    const socketTimeoutMs = this.socketTimeoutMs;
    const externalAbort = options.abortSignal as S3AbortSignal | undefined;
    const controller = new AbortController();
    let timedOut = false;
    let timeoutError: Error | undefined;
    let responseBody: S3ResponseBody | undefined;
    let stopBodyGuard: (() => void) | undefined;
    let overallTimer: ReturnType<typeof setTimeout> | undefined;

    const onExternalAbort = () => {
      const error = createS3AbortError(externalAbort?.reason);
      if (responseBody && !responseBody.destroyed) responseBody.destroy(error);
      controller.abort(externalAbort?.reason);
    };

    const clearRequestTimers = () => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = undefined;
      }
      externalAbort?.removeEventListener?.('abort', onExternalAbort);
    };

    const stopGuards = () => {
      const stop = stopBodyGuard;
      stopBodyGuard = undefined;
      stop?.();
      clearRequestTimers();
    };

    if (externalAbort) {
      if (externalAbort.aborted) controller.abort(externalAbort.reason);
      else externalAbort.addEventListener?.('abort', onExternalAbort, { once: true });
    }

    if (requestTimeoutMs > 0) {
      overallTimer = setTimeout(() => {
        timedOut = true;
        timeoutError = createS3TimeoutError(
          `SSRF-safe S3 request exceeded the configured ${requestTimeoutMs} ms requestTimeout.`,
        );
        if (responseBody && !responseBody.destroyed) {
          responseBody.destroy(timeoutError);
        }
        // Pre-response, this aborts the request through the abortSignal that
        // `super.handle` observes; post-response the body guard owns the error.
        controller.abort(timeoutError);
      }, requestTimeoutMs);
      overallTimer.unref?.();
    }

    try {
      const result = await super.handle(request, {
        ...options,
        abortSignal: controller.signal,
      });
      if (timedOut && timeoutError) {
        const body = result.response.body as unknown as S3ResponseBody | undefined;
        if (body && !body.destroyed) body.destroy(timeoutError);
        throw timeoutError;
      }
      const body = result.response.body as unknown as S3ResponseBody | undefined;
      if (body && typeof body.on === 'function') {
        responseBody = body;
        stopBodyGuard = this.guardResponseBody(body, socketTimeoutMs, () => {
          stopBodyGuard = undefined;
          clearRequestTimers();
        });
      } else {
        clearRequestTimers();
      }
      return result;
    } catch (err) {
      stopGuards();
      if (timedOut && timeoutError) throw timeoutError;
      throw err;
    }
  }

  private guardResponseBody(
    body: S3ResponseBody,
    socketTimeoutMs: number,
    onDone: () => void,
  ): () => void {
    const socket = body.socket;
    // Cancel any NodeHttpHandler socket timeout (or its deferred registration)
    // so this guard is the single inactivity timer for the response body.
    if (socket && !socket.destroyed) socket.setTimeout(0);

    let finished = false;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleInactivity = () => {
      if (finished || !(socketTimeoutMs > 0)) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        inactivityTimer = undefined;
        const error = createS3TimeoutError(
          `SSRF-safe S3 response socket timed out after ${socketTimeoutMs} ms of inactivity.`,
        );
        if (!body.destroyed) body.destroy(error);
        else finish();
      }, socketTimeoutMs);
      inactivityTimer.unref?.();
    };

    function onActivity() {
      scheduleInactivity();
    }

    function finish() {
      if (finished) return;
      finished = true;
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = undefined;
      }
      body.removeListener('end', finish);
      body.removeListener('close', finish);
      body.removeListener('error', finish);
      socket?.removeListener('data', onActivity);
      socket?.removeListener('drain', onActivity);
      socket?.removeListener('close', finish);
      if (socket && !socket.destroyed) socket.setTimeout(0);
      onDone();
    }

    body.on('end', finish);
    body.on('close', finish);
    body.on('error', finish);
    socket?.on('data', onActivity);
    socket?.on('drain', onActivity);
    socket?.on('close', finish);
    if (body.readableEnded || body.destroyed) finish();
    else scheduleInactivity();

    return finish;
  }
}

function ssrfSafeRequestHandler(lookup: SsrfSafeLookup) {
  return new SsrfSafeS3HttpHandler(lookup);
}

/**
 * S3Client options that route every request through the host's DNS-pinned SSRF
 * lookup. Also rejects a blocked literal-IP endpoint up front (agents skip the
 * custom lookup for literal hosts). Shared by the S3-family base and R2.
 */
export function ssrfSafeS3RequestOptions(
  endpoint: string | undefined,
  lookup: SsrfSafeLookup,
): { requestHandler: NodeHttpHandler } {
  if (endpoint) assertEndpointLiteralAllowed(endpoint, lookup);
  return { requestHandler: ssrfSafeRequestHandler(lookup) };
}

const S3_HTTP_CONNECTION_TIMEOUT_MS = 10_000;
const S3_HTTP_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const S3_HTTP_SOCKET_TIMEOUT_MS = 60 * 1000;

export interface BoundedS3RequestHandlerTimeouts {
  connectionTimeout?: number;
  requestTimeout?: number;
  socketTimeout?: number;
}

function s3TimeoutError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'TimeoutError',
    code: 'ETIMEDOUT',
  });
}

type S3HttpHandlerRequest = Parameters<NodeHttpHandler['handle']>[0];
type S3HttpHandlerOptions = Parameters<NodeHttpHandler['handle']>[1];
type S3HttpHandlerResult = Awaited<ReturnType<NodeHttpHandler['handle']>>;

/**
 * NodeHttpHandler's built-in requestTimeout only logs unless
 * `throwOnRequestTimeout` is enabled, and it clears both the request and
 * deferred socket timers as soon as response headers arrive. Keep enforcing
 * the overall request deadline and socket inactivity cap after headers so a
 * stalled upload or response body cannot hang indefinitely.
 */
class BoundedS3NodeHttpHandler extends NodeHttpHandler {
  constructor(
    options: ConstructorParameters<typeof NodeHttpHandler>[0],
    private readonly timeouts: Required<BoundedS3RequestHandlerTimeouts>,
  ) {
    super(options);
  }

  override handle(
    request: S3HttpHandlerRequest,
    options?: S3HttpHandlerOptions,
  ): ReturnType<NodeHttpHandler['handle']> {
    const { requestTimeout, socketTimeout } = this.timeouts;
    return new Promise<S3HttpHandlerResult>((resolve, reject) => {
      let settled = false;
      let body: any;
      let socket: any;
      let requestTimer: ReturnType<typeof setTimeout> | undefined;
      let idleListener: (() => void) | undefined;

      const controller = new AbortController();
      const callerSignal = options?.abortSignal as S3AbortSignal | undefined;
      const onCallerAbort = () => controller.abort();
      if (callerSignal) {
        if (callerSignal.aborted) controller.abort();
        else callerSignal.addEventListener?.('abort', onCallerAbort, { once: true });
      }

      const detachCallerSignal = () => {
        callerSignal?.removeEventListener?.('abort', onCallerAbort);
      };

      const clearTimers = () => {
        if (requestTimer) {
          clearTimeout(requestTimer);
          requestTimer = undefined;
        }
        if (socket && idleListener) {
          socket.removeListener('timeout', idleListener);
          try {
            socket.setTimeout(0);
          } catch {
            // socket already closed
          }
          idleListener = undefined;
          socket = undefined;
        }
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimers();
        detachCallerSignal();
        reject(err);
      };

      const abortBody = (err: Error) => {
        try {
          body?.destroy?.(err);
        } finally {
          controller.abort();
        }
      };

      requestTimer = setTimeout(() => {
        const err = s3TimeoutError(
          `S3 request timed out after ${requestTimeout} ms`,
        );
        if (!settled) {
          controller.abort();
          finishReject(err);
        } else {
          abortBody(err);
          clearTimers();
          detachCallerSignal();
        }
      }, requestTimeout);
      requestTimer.unref?.();

      super.handle(request, { ...options, abortSignal: controller.signal }).then(
        (result) => {
          if (settled) {
            (result.response as any)?.body?.destroy?.();
            return;
          }
          body = (result.response as any).body;
          const done = () => {
            clearTimers();
            detachCallerSignal();
          };
          // An empty (204/HEAD) response can already be complete on arrival;
          // nothing more will emit end/close if the SDK does not read it.
          if (body?.complete && !body.readableLength) {
            done();
            settled = true;
            resolve(result);
            return;
          }
          socket = body?.socket;
          if (socket && typeof socket.setTimeout === 'function') {
            idleListener = () => {
              const err = s3TimeoutError(
                `S3 request socket timed out after ${socketTimeout} ms of inactivity`,
              );
              abortBody(err);
              done();
            };
            socket.setTimeout(socketTimeout);
            socket.on('timeout', idleListener);
          }
          body?.once?.('end', done);
          body?.once?.('close', done);
          body?.once?.('error', done);
          settled = true;
          resolve(result);
        },
        (err) => finishReject(err),
      );
    });
  }
}

/**
 * Bounded Node HTTP transport for S3 clients that do not use the DNS-pinned
 * SSRF lookup (operator-configured platform S3 and standalone adapters).
 */
export function createBoundedS3RequestHandler(
  timeouts: BoundedS3RequestHandlerTimeouts = {},
): NodeHttpHandler {
  const resolved = {
    connectionTimeout:
      timeouts.connectionTimeout ?? S3_HTTP_CONNECTION_TIMEOUT_MS,
    requestTimeout: timeouts.requestTimeout ?? S3_HTTP_REQUEST_TIMEOUT_MS,
    socketTimeout: timeouts.socketTimeout ?? S3_HTTP_SOCKET_TIMEOUT_MS,
  };
  const agentOptions = {
    keepAlive: true,
    maxSockets: 50,
  };
  return new BoundedS3NodeHttpHandler(
    {
      httpAgent: new HttpAgent(agentOptions),
      httpsAgent: new HttpsAgent(agentOptions),
      connectionTimeout: resolved.connectionTimeout,
      requestTimeout: resolved.requestTimeout,
      socketTimeout: resolved.socketTimeout,
      throwOnRequestTimeout: true,
    },
    resolved,
  );
}

/**
 * Node's HTTP agents skip the custom `lookup` for a literal-IP host, so reject
 * a blocked literal endpoint before the first SDK request. Hostnames are left
 * to the connect-time lookup (which resolves and pins the address).
 */
function assertEndpointLiteralAllowed(
  endpoint: string,
  lookup: SsrfSafeLookup,
) {
  let hostname: string;
  try {
    hostname = new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return;
  }
  if (!net.isIP(hostname)) return;

  let blocked = false;
  lookup(hostname, {}, (err) => {
    blocked = !!err;
  });
  if (blocked) {
    throw new Error('Storage endpoint resolves to a blocked address');
  }
}

/**
 * Shared S3-protocol storage adapter. Used by every S3-compatible storage
 * provider (AWS S3, Backblaze B2, Wasabi, DigitalOcean Spaces, Hetzner, Storj,
 * Scaleway, Vultr, Linode, iDrive e2, generic S3-compatible). Outbound HTTP for
 * `uploadSimple` is threaded in as a `SafeFetchPort` so the package never has to
 * import the host's `safeFetch`.
 */
export class S3StorageBase implements StorageCapability {
  readonly type: string;
  protected client: S3Client;

  constructor(
    private readonly _logger: LoggerPort,
    protected _fetch: SafeFetchPort,
    type: string,
    protected region: string,
    protected credentials: { accessKeyId: string; secretAccessKey: string },
    protected bucket: string,
    protected endpoint?: string,
    protected publicUrl?: string,
    ssrfSafeLookup?: SsrfSafeLookup,
  ) {
    this.type = type;
    if (
      !resolveS3PublicBaseUrl({ type, region, bucket, endpoint, publicUrl })
    ) {
      throw new Error(
        `${type} storage requires a Public URL or a custom Endpoint so stored files get a reachable URL.`,
      );
    }
    this.client = new S3Client({
      region,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
      },
      endpoint,
      // A custom endpoint means a self-hosted/S3-compatible service (MinIO,
      // Ceph, B2, R2, …) — the SDK's virtual-hosted default would resolve
      // `<bucket>.<endpoint-host>`, which does not exist there. Path-style is
      // universally supported by those services. Native AWS S3 (no custom
      // endpoint) keeps the virtual-hosted default.
      forcePathStyle: !!endpoint,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      ...(ssrfSafeLookup
        ? ssrfSafeS3RequestOptions(endpoint, ssrfSafeLookup)
        : { requestHandler: createBoundedS3RequestHandler() }),
    });
  }

  protected newKey(
    extension: string,
    id = randomBytes(8).toString('hex'),
  ): string {
    return `${id}.${extension}`;
  }

  protected objectKey(pathOrKey: string): string | undefined {
    return stripQueryStringAndExtractKey(pathOrKey);
  }

  resolveStorageObjectKey(pathOrKey: string): string | undefined {
    return this.objectKey(pathOrKey);
  }

  protected listPrefix(prefix?: string): string | undefined {
    return prefix;
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    // Storj's S3 gateway only serves signed requests; public reads go through
    // Linksharing or a custom domain. The endpoint-derived URL is therefore not
    // publicly readable, so reject new configs without a Public URL. Existing
    // rows keep reading/deleting (do not throw from the constructor).
    if (this.type === 'STORJ' && !this.publicUrl) {
      return {
        ok: false,
        error:
          'Storj requires a Public URL (Linksharing or custom domain) so stored files get downloadable URLs.',
      };
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Connection failed' };
    }
  }

  async listFiles(prefix?: string): Promise<StorageFileEntry[]> {
    const entries: StorageFileEntry[] = [];
    let continuationToken: string | undefined;

    do {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: this.listPrefix(prefix),
          ContinuationToken: continuationToken,
        }),
      );

      if (response.Contents) {
        for (const obj of response.Contents) {
          if (obj.Key && !obj.Key.endsWith('/')) {
            entries.push({
              key: obj.Key,
              name: obj.Key.split('/').pop() || obj.Key,
              size: obj.Size || 0,
              mimeType: '',
              lastModified: obj.LastModified || new Date(),
            });
          }
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return entries;
  }

  getFileUrl(key: string): string {
    const base = resolveS3PublicBaseUrl({
      type: this.type,
      region: this.region,
      bucket: this.bucket,
      endpoint: this.endpoint,
      publicUrl: this.publicUrl,
    });
    if (!base) {
      throw new Error(
        `${this.type} storage requires a Public URL or a custom Endpoint so stored files get a reachable URL.`,
      );
    }
    return `${base}/${encodeStorageKey(key)}`;
  }

  async deleteFile(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async getUsageBytes(): Promise<bigint | null> {
    try {
      let total = BigInt(0);
      let continuationToken: string | undefined;

      do {
        const response = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: this.listPrefix(),
            ContinuationToken: continuationToken,
          }),
        );

        if (response.Contents) {
          for (const obj of response.Contents) {
            if (obj.Size) {
              total += BigInt(obj.Size);
            }
          }
        }

        continuationToken = response.NextContinuationToken;
      } while (continuationToken);

      return total;
    } catch {
      return null;
    }
  }

  async uploadSimple(path: string): Promise<string> {
    const dataUrl = path.startsWith('data:') ? parseDataUrl(path) : null;

    let body: Buffer;
    if (dataUrl) {
      body = dataUrl.buffer;
    } else {
      const loadImage = await this._fetch(path);
      body = await readRemoteUploadBody(loadImage);
    }

    const detected = await fromBuffer(body);
    if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
      throw new UploadValidationError('Unsupported file type.');
    }
    const extension = detected.ext;
    const safeContentType = detected.mime;
    const key = this.newKey(extension);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: safeContentType,
      }),
    );

    return this.getFileUrl(key);
  }

  async uploadFile(file: any): Promise<any> {
    try {
      // `/files/upload-simple` uses multer's memoryStorage (file.buffer), while
      // `/files/upload-server` uses diskStorage (file.path, no buffer). Sniff from
      // whichever the caller supplied — reading only file.buffer made every
      // upload-server request fail with "Unsupported file type." on S3-backed orgs.
      const hasBuffer = !!file.buffer && Buffer.isBuffer(file.buffer);
      let detected: DetectedFileType;
      if (hasBuffer) {
        detected = await fromBuffer(file.buffer);
      } else if (file.path) {
        detected = await fromFile(file.path);
      } else {
        throw new UploadValidationError('Invalid file upload.');
      }
      detected ??= await detectTextDocument(file);

      if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
        throw new UploadValidationError('Unsupported file type.');
      }
      const id = randomBytes(8).toString('hex');
      const extension = detected.ext;
      const safeContentType = detected.mime;
      const key = this.newKey(extension, id);

      // PutObjectCommand cannot compute the length of a stream, so pass it
      // explicitly when streaming from disk.
      const contentLength = hasBuffer
        ? undefined
        : file.size || statSync(file.path).size;

      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: hasBuffer ? file.buffer : createReadStream(file.path),
          ContentType: safeContentType,
          ...(contentLength ? { ContentLength: contentLength } : {}),
        }),
      );

      return {
        filename: `${id}.${extension}`,
        mimetype: safeContentType,
        size: file.size,
        buffer: file.buffer,
        originalname: `${id}.${extension}`,
        fieldname: 'file',
        path: this.getFileUrl(key),
        destination: this.getFileUrl(key),
        encoding: '7bit',
        stream: file.buffer as any,
      };
    } catch (err) {
      this._logger.warn(`S3 upload failed: ${(err as Error).message}`);
      throw err;
    }
  }

  async removeFile(filePath: string): Promise<void> {
    const key = this.objectKey(filePath);
    if (!key) return;
    await this.deleteFile(key);
  }

  async readFile(pathOrKey: string): Promise<Buffer> {
    const key = this.objectKey(pathOrKey);
    if (!key) throw new Error('Invalid object key');
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const byteArray = await response.Body!.transformToByteArray();
    return Buffer.from(byteArray);
  }

  async readFileStream(pathOrKey: string): Promise<Readable> {
    const key = this.objectKey(pathOrKey);
    if (!key) throw new Error('Invalid object key');
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) throw new Error('Storage object has no response body');
    return response.Body as unknown as Readable;
  }

  async writeBuffer(buffer: Buffer, contentType?: string): Promise<string> {
    // §6.2: prefer the sniffed type (magic bytes are trustworthy); text/JSON have no
    // magic and use the caller's declared content-type (or a text fallback). Reject
    // anything not on the allowlist so a provider can't land text/html in the org bucket.
    const { mime, ext } = await resolveStoredArtifactType(buffer, contentType);
    if (!STORED_ARTIFACT_ALLOWED_MIME.has(mime)) {
      throw new Error(`Unsupported stored artifact type: ${mime}`);
    }
    const key = this.newKey(ext);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: buffer,
        ContentType: mime,
      }),
    );

    return this.getFileUrl(key);
  }

  async writeFileStream(filePath: string, contentType?: string): Promise<string> {
    const { mime, ext, size } = await storedArtifactFile(filePath, contentType);
    const key = this.newKey(ext);
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: createReadStream(filePath),
      ContentType: mime,
      ContentLength: size,
    }));
    return this.getFileUrl(key);
  }
}

export class PlatformS3StorageBase extends S3StorageBase {
  private readonly tenantId: string;
  private readonly legacyPublicUrl?: string;

  constructor(
    logger: LoggerPort,
    fetch: SafeFetchPort,
    type: string,
    region: string,
    credentials: { accessKeyId: string; secretAccessKey: string },
    bucket: string,
    endpoint: string | undefined,
    publicUrl: string | undefined,
    tenantId: string,
    legacyPublicUrl?: string,
  ) {
    if (!/^[a-zA-Z0-9_-]+$/.test(tenantId)) {
      throw new Error('Invalid tenant storage prefix');
    }
    super(
      logger,
      fetch,
      type,
      region,
      credentials,
      bucket,
      endpoint,
      publicUrl ? withoutTrailingSlash(publicUrl) : undefined,
    );
    this.tenantId = tenantId;
    this.legacyPublicUrl = legacyPublicUrl
      ? withoutTrailingSlash(legacyPublicUrl)
      : undefined;
  }

  protected newKey(
    extension: string,
    id = randomBytes(8).toString('hex'),
  ): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${this.tenantId}/${year}/${month}/${day}/${id}.${extension}`;
  }

  protected objectKey(pathOrKey: string): string {
    const value = pathOrKey.trim();
    if (!value) throw new Error('Invalid object key');

    let raw = value.split('?')[0].split('#')[0];
    if (/^https?:\/\//i.test(value)) {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new Error('Invalid storage URL');
      }
      const candidates = [
        this.publicUrl,
        this.legacyPublicUrl,
        this.publicUrl
          ? undefined
          : resolveS3PublicBaseUrl({
              type: this.type,
              region: this.region,
              bucket: this.bucket,
              endpoint: this.endpoint,
            }),
        // Rows persisted before this change may still carry the virtual-hosted
        // amazonaws.com reference even when a custom endpoint is configured.
        this.publicUrl
          ? undefined
          : `https://${this.bucket}.s3.${this.region}.amazonaws.com`,
      ].filter((base): base is string => !!base);
      const base = candidates.find((candidate) => {
        const baseUrl = new URL(candidate);
        const basePath = withoutTrailingSlash(baseUrl.pathname);
        return (
          url.origin === baseUrl.origin &&
          (url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))
        );
      });
      if (!base) throw new Error('Storage URL does not belong to this provider');
      const basePath = withoutTrailingSlash(new URL(base).pathname);
      raw = url.pathname.slice(basePath.length);
    } else if (this.legacyPublicUrl) {
      const legacyPath = withoutTrailingSlash(new URL(this.legacyPublicUrl).pathname);
      const pathValue = raw.startsWith('/') ? raw : `/${raw}`;
      if (pathValue.startsWith(`${legacyPath}/`)) {
        raw = pathValue.slice(legacyPath.length);
      }
    }

    let segments: string[];
    try {
      segments = raw
        .replace(/^\/+/, '')
        .split('/')
        .map((segment) => decodeURIComponent(segment));
    } catch {
      throw new Error('Invalid object key');
    }
    if (
      segments.some(
        (segment) =>
          !segment ||
          segment === '.' ||
          segment === '..' ||
          segment.includes('/') ||
          segment.includes('\\') ||
          segment.includes('\0'),
      )
    ) {
      throw new Error('Invalid object key');
    }

    const key = segments.join('/');
    if (!key.startsWith(`${this.tenantId}/`)) {
      throw new Error('Storage object does not belong to this organization');
    }
    return key;
  }

  protected listPrefix(prefix?: string): string | undefined {
    const tenantPrefix = `${this.tenantId}/`;
    if (!prefix) return tenantPrefix;
    const clean = prefix.replace(/^\/+/, '');
    if (clean.split('/').some((segment) => segment === '..')) {
      throw new Error('Invalid object prefix');
    }
    return clean.startsWith(tenantPrefix) ? clean : `${tenantPrefix}${clean}`;
  }

  getFileUrl(key: string): string {
    const encoded = encodeStorageKey(this.objectKey(key));
    const base = resolveS3PublicBaseUrl({
      type: this.type,
      region: this.region,
      bucket: this.bucket,
      endpoint: this.endpoint,
      publicUrl: this.publicUrl,
    });
    if (!base) {
      throw new Error(
        `${this.type} storage requires a Public URL or a custom Endpoint so stored files get a reachable URL.`,
      );
    }
    return `${base}/${encoded}`;
  }

  async deleteFile(key: string): Promise<void> {
    await super.deleteFile(this.objectKey(key));
  }
}

// ── S3-family module factory ────────────────────────────────────────────────
export interface S3StorageModuleConfig {
  /** StorageProviderType enum value, e.g. 'BACKBLAZE_B2'. Also the `.type`. */
  type: string;
  displayName: string;
  credentialFields: CredentialField[];
  /** Provider-specific region defaulting (matches the legacy adapter ctor). */
  resolveRegion?: (region: string | undefined) => string;
  /** Provider-specific endpoint defaulting, given the resolved region. */
  resolveEndpoint?: (
    region: string,
    endpoint: string | undefined,
  ) => string | undefined;
  /**
   * Maps the provider's declared credential keys onto the keys the S3 client
   * authenticates with. Defaults to the standard `accessKeyId`/`secretAccessKey`
   * pair; providers whose vendor terminology differs (Backblaze B2's
   * `keyId`/`applicationKey`) declare the mapping here so the form, validation,
   * persistence and S3 client all share one credential contract.
   */
  credentialMap?: {
    accessKeyId: string;
    secretAccessKey: string;
  };
}

/**
 * Builds a storage `ProviderModule` for an S3-compatible provider. The returned
 * capability lazily constructs the underlying `S3StorageBase` on first use
 * (so `create()` is cheap and never throws — required for conformance) and
 * validates required credentials before constructing (preserving the legacy
 * `StorageAdapterFactory.validateCredentials` behaviour).
 */
export function makeS3StorageModule(
  cfg: S3StorageModuleConfig,
): ProviderModule<Record<string, never>, StorageCapability> {
  class S3FamilyStorageCapability implements StorageCapability {
    readonly type = cfg.type;
    private adapter?: S3StorageBase;

    constructor(private ctx: ProviderRuntimeContext) {}

    private get a(): S3StorageBase {
      if (!this.adapter) {
        for (const field of cfg.credentialFields) {
          if (!field.required) continue;
          const value = this.ctx.credentials?.[field.key];
          if (!value || typeof value !== 'string' || value.trim().length === 0) {
            throw new Error(
              `Missing or invalid credential "${field.label}" (${field.key}) for ${cfg.type}`,
            );
          }
        }
        const extras = (this.ctx.extras || {}) as Record<string, any>;
        const region = cfg.resolveRegion
          ? cfg.resolveRegion(extras.region)
          : resolveS3StorageRegion(cfg.type, extras.region);
        const endpoint = cfg.resolveEndpoint
          ? cfg.resolveEndpoint(region, extras.endpoint)
          : resolveS3StorageEndpoint(cfg.type, region, extras.endpoint);
        const credentialMap = cfg.credentialMap || {
          accessKeyId: 'accessKeyId',
          secretAccessKey: 'secretAccessKey',
        };
        const credentials = {
          accessKeyId: this.ctx.credentials?.[credentialMap.accessKeyId],
          secretAccessKey:
            this.ctx.credentials?.[credentialMap.secretAccessKey],
        } as { accessKeyId: string; secretAccessKey: string };
        if (extras.tenantId) {
          this.adapter = new PlatformS3StorageBase(
            this.ctx.logger,
            this.ctx.fetch,
            cfg.type,
            region,
            credentials,
            extras.bucket,
            endpoint,
            extras.publicUrl,
            extras.tenantId,
            extras.legacyPublicUrl,
          );
        } else {
          this.adapter = new S3StorageBase(
            this.ctx.logger,
            this.ctx.fetch,
            cfg.type,
            region,
            credentials,
            extras.bucket,
            endpoint,
            extras.publicUrl,
            this.ctx.ssrfSafeLookup,
          );
        }
      }
      return this.adapter;
    }

    uploadSimple(path: string) {
      return this.a.uploadSimple(path);
    }
    uploadFile(file: unknown) {
      return this.a.uploadFile(file);
    }
    removeFile(filePath: string) {
      return this.a.removeFile(filePath);
    }
    testConnection() {
      return this.a.testConnection();
    }
    listFiles(prefix?: string) {
      return this.a.listFiles(prefix);
    }
    getFileUrl(key: string) {
      return this.a.getFileUrl(key);
    }
    deleteFile(key: string) {
      return this.a.deleteFile(key);
    }
    getUsageBytes() {
      return this.a.getUsageBytes();
    }
    writeBuffer(buffer: Buffer, contentType?: string) {
      return this.a.writeBuffer(buffer, contentType);
    }
    writeFileStream(path: string, contentType?: string) {
      return this.a.writeFileStream(path, contentType);
    }
    resolveStorageObjectKey(pathOrKey: string) {
      return this.a.resolveStorageObjectKey(pathOrKey);
    }
    readFile(pathOrKey: string) {
      return this.a.readFile(pathOrKey);
    }
    readFileStream(pathOrKey: string) {
      return this.a.readFileStream(pathOrKey);
    }
  }

  return {
    manifest: {
      domain: 'storage',
      providerId: cfg.type.toLowerCase(),
      version: 'v1',
      displayName: cfg.displayName,
      status: 'active',
      credentialFields: cfg.credentialFields,
      capabilities: {},
    },
    create: (ctx) => new S3FamilyStorageCapability(ctx),
  };
}
