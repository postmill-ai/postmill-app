import { createHash } from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Idempotency-Key replay middleware for the public API.
 *
 * This deliberately does not use `@reaatech/idempotency-middleware-express`.
 * That middleware releases its claim on the response's `close` event and caches
 * nothing, so a client that disconnects/times out before the response is sent
 * leaves the server still doing the work but lets the retry do it again.
 *
 * Here the claim is held until the route handler produces a response, and the
 * response is cached even when the connection has already gone away. A retry
 * while the first request is still running gets 409; a retry after it completes
 * replays the first response.
 */

export interface IdempotencyReplayRedis {
  set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export interface IdempotencyReplayOptions {
  /** How long a completed response lives in Redis. */
  ttlSeconds?: number;
  /**
   * How long an in-flight claim is held before a retry may run the work again.
   * Short so a process that dies mid-handler does not block the key for the
   * full completed-response TTL.
   */
  pendingTtlSeconds?: number;
  /** Redis key prefix; the rest of the key is a SHA-256 digest. */
  prefix?: string;
  /** Verb list the middleware applies to. */
  methods?: string[];
  /** Header carrying the client-supplied key. */
  headerName?: string;
}

export type IdempotencyReplayMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => void;

interface CompletedResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

interface ReplayRecord {
  status: 'pending' | 'completed';
  fingerprint: string;
  response?: CompletedResponse;
}

const DEFAULT_TTL_SECONDS = 86_400;
const DEFAULT_PENDING_TTL_SECONDS = 900;
const DEFAULT_PREFIX = 'idem:public';
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const DEFAULT_HEADER = 'idempotency-key';
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]);

function fingerprintBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body ?? null))
    .digest('hex');
}

function cacheKeyFor(
  prefix: string,
  method: string,
  path: string,
  key: string,
): string {
  // Hash the user-controlled key into the Redis key so its length is bounded
  // and separators in the key cannot collide with our own namespacing.
  return `${prefix}:${createHash('sha256')
    .update(`${method}\n${path}\n${key}`)
    .digest('hex')}`;
}

function captureHeaders(res: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    if (typeof value === 'string' || typeof value === 'number') {
      headers[name] = String(value);
    }
  }
  return headers;
}

function conflict(res: Response) {
  res.status(409).json({ error: 'Idempotency conflict' });
}

function replay(res: Response, response: CompletedResponse) {
  res.status(response.statusCode || 200);
  for (const [name, value] of Object.entries(response.headers || {})) {
    res.set(name, value);
  }
  res.send(response.body);
}

function parseRecord(raw: string | null): ReplayRecord | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReplayRecord;
  } catch {
    return null;
  }
}

export function createIdempotencyReplayMiddleware(
  redis: IdempotencyReplayRedis,
  options: IdempotencyReplayOptions = {},
): IdempotencyReplayMiddleware {
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const pendingTtlSeconds =
    options.pendingTtlSeconds ?? DEFAULT_PENDING_TTL_SECONDS;
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const methods = options.methods ?? DEFAULT_METHODS;
  const headerName = (options.headerName ?? DEFAULT_HEADER).toLowerCase();

  return (req, res, next) => {
    const rawKey = req.headers[headerName];
    if (!methods.includes(req.method)) return next();
    if (!rawKey || typeof rawKey !== 'string') return next();

    // Guard against calling `next` twice if a replay write throws after the
    // route has already been advanced.
    let settled = false;
    const forward = () => {
      if (settled) return;
      settled = true;
      next();
    };
    const stop = () => {
      settled = true;
    };

    void handle(req, res, forward, stop, rawKey).catch(forward);
  };

  async function handle(
    req: Request,
    res: Response,
    forward: () => void,
    stop: () => void,
    rawKey: string,
  ): Promise<void> {
    const recordKey = cacheKeyFor(prefix, req.method, req.path, rawKey);
    const fingerprint = fingerprintBody(req.body);

    let claimed = true;
    try {
      claimed =
        (await redis.set(
          recordKey,
          JSON.stringify({ status: 'pending', fingerprint }),
          'EX',
          pendingTtlSeconds,
          'NX',
        )) === 'OK';
    } catch {
      return forward(); // Redis down → fail open
    }

    if (!claimed) {
      let existing: ReplayRecord | null = null;
      try {
        existing = parseRecord(await redis.get(recordKey));
      } catch {
        stop();
        return conflict(res);
      }

      stop();
      if (!existing || existing.fingerprint !== fingerprint) {
        return conflict(res);
      }
      if (existing.status === 'completed' && existing.response) {
        return replay(res, existing.response);
      }
      // Still in flight (or its payload does not match): don't run it again.
      return conflict(res);
    }

    let finished = false;
    const finalize = (body: unknown) => {
      if (finished) return;
      finished = true;

      const statusCode = res.statusCode || 200;
      if (statusCode >= 200 && statusCode < 400) {
        const record: ReplayRecord = {
          status: 'completed',
          fingerprint,
          response: { statusCode, headers: captureHeaders(res), body },
        };
        void redis
          .set(recordKey, JSON.stringify(record), 'EX', ttlSeconds)
          .catch(() => {
            // best-effort: the mutation succeeded, only the replay is lost
          });
        return;
      }

      // A definite failure stays retryable instead of replaying the error for
      // the rest of the TTL.
      void redis.del(recordKey).catch(() => {
        // best-effort: a stale pending claim expires at the pending TTL
      });
    };

    // Capture the handler's result as it is written. Crucially we do NOT release
    // the claim on `close`: a client-side abort must not make a completed (or
    // still-running) mutation retryable.
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    res.json = ((body: unknown) => {
      finalize(body);
      return originalJson(body as any);
    }) as Response['json'];
    res.send = ((body?: unknown) => {
      finalize(body);
      return originalSend(body as any);
    }) as Response['send'];

    forward();
  }
}
