import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';
import { RedisAdapter } from '@reaatech/idempotency-middleware-adapter-redis';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  createIdempotencyReplayMiddleware,
  type IdempotencyReplayMiddleware,
  type IdempotencyReplayRedis,
} from './idempotency.replay';
import type { Request, Response, NextFunction } from 'express';

// @reaatech/idempotency-middleware reads every duration (ttl, lockTtl,
// lockTimeout) in milliseconds. Keep this explicit so a bare `86_400` is never
// mistaken for 24 hours again — it expires replays after ~86 seconds.
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class IdempotencyFactory implements OnModuleInit {
  private _logger = new Logger(IdempotencyFactory.name);
  private _middleware:
    | ((req: Request, res: Response, next: NextFunction) => Promise<void>)
    | null = null;
  private _replayMiddleware: IdempotencyReplayMiddleware | null = null;

  async onModuleInit() {
    try {
      const adapter = new RedisAdapter(ioRedis);
      await adapter.connect();
      // Only successful responses are replayed. A throttled (429), refused or
      // failed response must not answer every retry with the same key for the
      // whole TTL. The library's shouldCache sees only the body, so the body of
      // each failed response is recorded when it is written.
      const failedBodies = new WeakSet<object>();
      const middleware = idempotentExpress(adapter, {
        ttl: IDEMPOTENCY_TTL_MS,
        shouldCache: (body) =>
          !(typeof body === 'object' && body !== null && failedBodies.has(body)),
        errorHandler: (_err, _req, res, _next) => {
          res.status(409).json({ error: 'Idempotency conflict' });
        },
      });
      this._middleware = (req, res, next) => {
        const json = res.json.bind(res);
        res.json = (body?: any) => {
          if (
            res.statusCode >= 400 &&
            typeof body === 'object' &&
            body !== null
          ) {
            failedBodies.add(body);
          }
          return json(body);
        };
        return middleware(req, res, next);
      };
      this._replayMiddleware = createIdempotencyReplayMiddleware(
        ioRedis as unknown as IdempotencyReplayRedis,
        { ttlSeconds: 86_400 },
      );
    } catch (err) {
      this._logger.error(
        `IDEMPOTENCY DISABLED — Redis unavailable (${(err as Error).message}). Idempotency middleware is null; duplicate requests will NOT be deduplicated. This is acceptable in dev but should be fixed in production.`,
      );
    }
  }

  getMiddleware() {
    return this._middleware;
  }

  /**
   * Replay middleware that keeps its claim across client disconnects (unlike
   * the stock `@reaatech/idempotency-middleware-express` middleware returned by
   * `getMiddleware()`). The public API uses this one.
   */
  getReplayMiddleware() {
    return this._replayMiddleware;
  }
}
