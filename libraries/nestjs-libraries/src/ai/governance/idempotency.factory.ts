import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';
import { RedisAdapter } from '@reaatech/idempotency-middleware-adapter-redis';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  createIdempotencyBodyGuard,
  type IdempotencyBodyGuardRedis,
} from './idempotency.body-guard';
import type { Request, Response, NextFunction } from 'express';

// @reaatech/idempotency-middleware reads every duration (ttl, lockTtl,
// lockTimeout) in milliseconds. Keep this explicit so a bare `86_400` is never
// mistaken for 24 hours again — it expires replays after ~86 seconds.
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
// How long a crashed process can hold a claim before a retry may run the work
// again, and how long a concurrent retry waits for the original request.
const IDEMPOTENCY_LOCK_TTL_MS = 15 * 60 * 1000;
const IDEMPOTENCY_LOCK_TIMEOUT_MS = 30 * 1000;
const IDEMPOTENCY_LOCK_POLL_INTERVAL_MS = 100;
const IDEMPOTENCY_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
// Matches the upstream default limit for the client-supplied key. The public
// API namespaces keys with `<orgId>:` before they reach the middleware, so the
// middleware limit must leave room for that prefix while PublicApiModule
// enforces this raw-key limit before prefixing.
export const IDEMPOTENCY_MAX_KEY_LENGTH = 256;
export const IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH =
  IDEMPOTENCY_MAX_KEY_LENGTH + 64;

// The 2.0 Redis adapter's types target ioredis 6, but its runtime only uses
// these common commands and never imports ioredis at runtime. Keep our shared
// ioredis 5 client instead of adding a second client dependency.
interface IdempotencyRedisClient {
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    ...args: Array<string | number>
  ): Promise<unknown>;
  del(key: string): Promise<unknown>;
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
  exists(key: string): Promise<number>;
  quit(): Promise<unknown>;
}

@Injectable()
export class IdempotencyFactory implements OnModuleInit {
  private _logger = new Logger(IdempotencyFactory.name);
  private _middleware:
    | ((req: Request, res: Response, next: NextFunction) => void)
    | null = null;

  async onModuleInit() {
    try {
      const redisClient = ioRedis as unknown as IdempotencyRedisClient;
      const adapter = new RedisAdapter(
        redisClient as unknown as ConstructorParameters<
          typeof RedisAdapter
        >[0],
      );
      await adapter.connect();

      // Only successful responses are replayed. A throttled (429), refused or
      // failed response must not answer every retry with the same key for the
      // whole TTL. The Express adapter passes the response metadata alongside
      // the body so we can filter on the HTTP status directly.
      const middleware = idempotentExpress(adapter, {
        ttl: IDEMPOTENCY_TTL_MS,
        methods: IDEMPOTENCY_METHODS,
        // The body guard below owns payload-mismatch conflicts; the upstream
        // cache key stays method + path + idempotency key.
        includeBodyInKey: false,
        maxKeyLength: IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH,
        lockTimeout: IDEMPOTENCY_LOCK_TIMEOUT_MS,
        lockTtl: IDEMPOTENCY_LOCK_TTL_MS,
        lockPollInterval: IDEMPOTENCY_LOCK_POLL_INTERVAL_MS,
        shouldCache: (_body, context) => {
          const statusCode = context?.statusCode ?? 200;
          return statusCode >= 200 && statusCode < 400;
        },
        errorHandler: (err, _req, res, _next) => {
          const code = (err as { code?: string })?.code;
          const statusCode =
            typeof (err as { getStatusCode?: () => number })?.getStatusCode ===
            'function'
              ? (err as { getStatusCode: () => number }).getStatusCode()
              : code === 'KEY_REQUIRED'
                ? 400
                : 409;
          if (statusCode === 409) {
            res.status(409).json({ error: 'Idempotency conflict' });
            return;
          }
          res.status(statusCode).json({
            error: (err as Error)?.message || 'Idempotency error',
            ...(code ? { code } : {}),
          });
        },
      });

      // The guard keeps 2.0's disconnect-safe claim/cache/replay behaviour and
      // preserves the public API's payload-bound 409 contract.
      const guard = createIdempotencyBodyGuard(
        redisClient as unknown as IdempotencyBodyGuardRedis,
        {
          ttlSeconds: IDEMPOTENCY_TTL_MS / 1000,
          pendingTtlSeconds: IDEMPOTENCY_LOCK_TTL_MS / 1000,
          methods: IDEMPOTENCY_METHODS,
        },
      );

      this._middleware = (req, res, next) => {
        let continued = false;
        const proceed = (err?: unknown) => {
          if (continued) return;
          continued = true;
          if (err) {
            this._logger.warn(
              `Idempotency middleware unavailable (${(err as Error)?.message ?? err}); continuing without deduplication.`,
            );
            return next();
          }
          return next();
        };

        const runMiddleware = () => {
          try {
            const result = middleware(req, res, (err?: unknown) =>
              proceed(err),
            );
            if (result && typeof result.catch === 'function') {
              result.catch((err: unknown) => proceed(err));
            }
          } catch (err) {
            proceed(err);
          }
        };

        guard(req, res, runMiddleware);
      };
    } catch (err) {
      this._logger.error(
        `IDEMPOTENCY DISABLED — Redis unavailable (${(err as Error).message}). Idempotency middleware is null; duplicate requests will NOT be deduplicated. This is acceptable in dev but should be fixed in production.`,
      );
    }
  }

  getMiddleware() {
    return this._middleware;
  }
}
