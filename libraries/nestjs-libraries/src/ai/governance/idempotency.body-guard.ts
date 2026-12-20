import { createHash } from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Payload guard for idempotency keys.
 *
 * `@reaatech/idempotency-middleware-express` 2.0 handles the claim, response
 * cache and replay, but its cache key includes the request body hash by default
 * (or ignores the body entirely when `includeBodyInKey` is false). Neither
 * option rejects reusing one key for a different payload: it either runs the
 * mutation a second time or replays the first response.
 *
 * This thin guard keeps the documented contract — reusing a key with a
 * different body returns `409` — while leaving the actual claim, caching and
 * replay to the upstream middleware. It also fails open when Redis errors.
 */

export interface IdempotencyBodyGuardRedis {
  set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export interface IdempotencyBodyGuardOptions {
  /** How long a completed request's payload fingerprint lives. */
  ttlSeconds?: number;
  /**
   * How long an in-flight request's payload fingerprint lives before a crashed
   * process's claim expires.
   */
  pendingTtlSeconds?: number;
  /** Redis key prefix; the rest of the key is a SHA-256 digest. */
  prefix?: string;
  /** Verb list the guard applies to. */
  methods?: string[];
  /** Header carrying the client-supplied key. */
  headerName?: string;
}

const DEFAULT_TTL_SECONDS = 86_400;
const DEFAULT_PENDING_TTL_SECONDS = 900;
const DEFAULT_PREFIX = 'idem:body';
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const DEFAULT_HEADER = 'idempotency-key';

function fingerprintBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body ?? null))
    .digest('hex');
}

function guardKeyFor(
  prefix: string,
  method: string,
  path: string,
  key: string,
): string {
  return `${prefix}:${createHash('sha256')
    .update(`${method}\n${path}\n${key}`)
    .digest('hex')}`;
}

function conflict(res: Response) {
  res.status(409).json({ error: 'Idempotency conflict' });
}

export function createIdempotencyBodyGuard(
  redis: IdempotencyBodyGuardRedis,
  options: IdempotencyBodyGuardOptions = {},
): (req: Request, res: Response, next: NextFunction) => void {
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const pendingTtlSeconds =
    options.pendingTtlSeconds ?? DEFAULT_PENDING_TTL_SECONDS;
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const methods = options.methods ?? DEFAULT_METHODS;
  const headerName = (options.headerName ?? DEFAULT_HEADER).toLowerCase();

  async function handle(
    req: Request,
    res: Response,
    next: NextFunction,
    rawKey: string,
  ): Promise<void> {
    const recordKey = guardKeyFor(prefix, req.method, req.path, rawKey);
    const fingerprint = fingerprintBody(req.body);

    let claimed = true;
    try {
      claimed =
        (await redis.set(
          recordKey,
          fingerprint,
          'EX',
          pendingTtlSeconds,
          'NX',
        )) === 'OK';
    } catch {
      next(); // Redis down → fail open
      return;
    }

    if (!claimed) {
      let existing: string | null = null;
      try {
        existing = await redis.get(recordKey);
      } catch {
        next(); // Redis down → fail open
        return;
      }

      if (existing === null) {
        // The key expired between SET and GET; let the upstream middleware
        // arbitrate the request rather than turning a benign race into a 409.
        next();
        return;
      }
      if (existing !== fingerprint) {
        conflict(res);
        return;
      }
      next();
      return;
    }

    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      const statusCode = res.statusCode || 200;
      if (statusCode >= 200 && statusCode < 400) {
        void redis
          .set(recordKey, fingerprint, 'EX', ttlSeconds)
          .catch(() => {
            // best-effort: a missing refresh only shortens how long a
            // mismatched payload is rejected
          });
      } else {
        void redis.del(recordKey).catch(() => {
          // best-effort: a failed request's fingerprint expires at the
          // pending TTL
        });
      }
    };

    // Capture the status at the moment the handler writes its response, not
    // when the socket emits `finish`: a client can disconnect before the
    // handler responds, so `finish` may never fire even though the mutation
    // completed (and its response was cached upstream for retries).
    const originalJson = res.json.bind(res);
    res.json = ((body?: unknown) => {
      finalize();
      return originalJson(body as any);
    }) as Response['json'];
    const originalSend = res.send.bind(res);
    res.send = ((body?: unknown) => {
      finalize();
      return originalSend(body as any);
    }) as Response['send'];
    const originalEnd = res.end.bind(res);
    res.end = ((...args: any[]) => {
      finalize();
      return (originalEnd as (...inner: any[]) => Response)(...args);
    }) as Response['end'];

    // Fallback for responses completed without one of the wrapped writers.
    res.once('finish', finalize);
    next();
  }

  return (req, res, next) => {
    const rawKey = req.headers?.[headerName];
    if (!methods.includes(req.method)) return next();
    if (!rawKey || typeof rawKey !== 'string') return next();

    void handle(req, res, next, rawKey).catch(() => next());
  };
}
