import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  IdempotencyError,
  IdempotencyErrorCode,
} from '@reaatech/idempotency-middleware';

const {
  mockConnect,
  mockIdempotentMiddlewareFn,
  mockRedisAdapterConstructor,
  mockIdempotentExpress,
} = vi.hoisted(() => ({
  mockConnect: vi.fn().mockResolvedValue(undefined),
  mockIdempotentMiddlewareFn: vi.fn(),
  mockRedisAdapterConstructor: vi.fn(),
  mockIdempotentExpress: vi.fn(),
}));

vi.mock('@reaatech/idempotency-middleware-adapter-redis', () => ({
  RedisAdapter: class {
    constructor(redis: any) {
      mockRedisAdapterConstructor(redis);
    }
    connect = mockConnect;
  },
}));

vi.mock('@reaatech/idempotency-middleware-express', () => ({
  idempotentExpress: mockIdempotentExpress,
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

import {
  IDEMPOTENCY_MAX_KEY_LENGTH,
  IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH,
  IdempotencyFactory,
} from './idempotency.factory';

function freshFactory() {
  return new IdempotencyFactory();
}

describe('IdempotencyFactory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockIdempotentMiddlewareFn.mockResolvedValue(undefined);
    mockIdempotentExpress.mockReturnValue(mockIdempotentMiddlewareFn);
    // reset any persisted mock implementations from previous tests
    mockRedisAdapterConstructor.mockReset();
    mockConnect.mockReset();
  });

  afterEach(() => {
    // restore defaults for the next test
    mockConnect.mockResolvedValue(undefined);
    mockIdempotentMiddlewareFn.mockResolvedValue(undefined);
    mockIdempotentExpress.mockReturnValue(mockIdempotentMiddlewareFn);
    mockRedisAdapterConstructor.mockImplementation((_redis: any) => {
      /* no-op */
    });
  });

  describe('onModuleInit()', () => {
    it('creates a RedisAdapter with the ioRedis instance', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      expect(mockRedisAdapterConstructor).toHaveBeenCalledWith(
        expect.any(Object),
      );
    });

    it('calls adapter.connect()', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it('creates idempotent middleware with 2.0 options', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      expect(mockIdempotentExpress).toHaveBeenCalledTimes(1);
      const [adapterArg, optionsArg] = mockIdempotentExpress.mock.calls[0];
      expect(adapterArg).toBeDefined();
      expect(optionsArg).toEqual({
        ttl: 86_400_000,
        methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
        includeBodyInKey: false,
        maxKeyLength: IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH,
        lockTimeout: 30_000,
        lockTtl: 900_000,
        lockPollInterval: 100,
        shouldCache: expect.any(Function),
        errorHandler: expect.any(Function),
      });
    });

    it('sets a key limit with room for the per-org prefix on top of the client limit', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const [, optionsArg] = mockIdempotentExpress.mock.calls[0];
      expect(optionsArg.maxKeyLength).toBeGreaterThanOrEqual(
        IDEMPOTENCY_MAX_KEY_LENGTH + '00000000-0000-0000-0000-000000000000:'.length,
      );
    });

    it('uses a 24-hour TTL in milliseconds, not seconds', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const [, optionsArg] = mockIdempotentExpress.mock.calls[0];
      // @reaatech/idempotency-middleware reads ttl in milliseconds; 86_400
      // would expire replays after ~86 seconds instead of 24 hours.
      expect(optionsArg.ttl).toBe(86_400_000);
      expect(optionsArg.ttl).not.toBe(86_400);
      expect(optionsArg.lockTtl).toBe(900_000);
    });

    it('caches only successful responses using the 2.0 status context', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const [, optionsArg] = mockIdempotentExpress.mock.calls[0];
      const body = { id: 'post_1' };
      expect(optionsArg.shouldCache(body, { statusCode: 200 })).toBe(true);
      expect(optionsArg.shouldCache(body, { statusCode: 201 })).toBe(true);
      expect(optionsArg.shouldCache(body, { statusCode: 302 })).toBe(true);
      expect(optionsArg.shouldCache(body, { statusCode: 400 })).toBe(false);
      expect(optionsArg.shouldCache(body, { statusCode: 429 })).toBe(false);
      expect(optionsArg.shouldCache(body, { statusCode: 500 })).toBe(false);
      // No context falls back to 200 (success).
      expect(optionsArg.shouldCache(body)).toBe(true);
    });

    it('answers lock timeouts with a 409 through errorHandler', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const [, optionsArg] = mockIdempotentExpress.mock.calls[0];
      const res = {
        status: vi.fn(function (this: any) {
          return this;
        }),
        json: vi.fn(),
      };
      optionsArg.errorHandler(
        new IdempotencyError(
          IdempotencyErrorCode.LOCK_TIMEOUT,
          'Lock wait timeout exceeded',
        ),
        {},
        res,
        vi.fn(),
      );
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Idempotency conflict',
      });
    });

    it('maps an upstream KEY_REQUIRED error to 400, not 409', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const [, optionsArg] = mockIdempotentExpress.mock.calls[0];
      const res = {
        status: vi.fn(function (this: any) {
          return this;
        }),
        json: vi.fn(),
      };
      optionsArg.errorHandler(
        new IdempotencyError(
          IdempotencyErrorCode.KEY_REQUIRED,
          'Idempotency key exceeds maximum length',
        ),
        {},
        res,
        vi.fn(),
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Idempotency key exceeds maximum length',
        code: 'KEY_REQUIRED',
      });
    });

    it('sets the middleware on the instance after init', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const req = { method: 'POST', headers: {}, body: {} } as any;
      const res = { json: vi.fn() } as any;
      const next = vi.fn();
      await factory.getMiddleware()!(req, res, next);

      expect(mockIdempotentMiddlewareFn).toHaveBeenCalledWith(
        req,
        res,
        expect.any(Function),
      );
    });

    it('fails open when the upstream middleware rejects', async () => {
      mockIdempotentMiddlewareFn.mockRejectedValueOnce(
        new Error('storage down'),
      );
      const factory = freshFactory();
      await factory.onModuleInit();

      const req = { method: 'POST', headers: {}, body: {} } as any;
      const res = {} as any;
      const next = vi.fn();
      factory.getMiddleware()!(req, res, next);
      await new Promise((resolve) => setImmediate(resolve));

      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
    });

    it('returns null from getMiddleware() before initialization', () => {
      const factory = freshFactory();
      expect(factory.getMiddleware()).toBeNull();
    });

    describe('when Redis is unavailable', () => {
      it('gracefully degrades when connect throws', async () => {
        mockConnect.mockRejectedValueOnce(new Error('ECONNREFUSED'));

        const factory = freshFactory();
        await factory.onModuleInit();

        expect(factory.getMiddleware()).toBeNull();
      });

      it('gracefully degrades when adapter construction throws', async () => {
        mockRedisAdapterConstructor.mockImplementationOnce(() => {
          throw new Error('Invalid Redis config');
        });

        const factory = freshFactory();
        await factory.onModuleInit();

        expect(factory.getMiddleware()).toBeNull();
      });

      it('returns null from getMiddleware when Redis is down', async () => {
        mockConnect.mockRejectedValueOnce(new Error('Connection timeout'));

        const factory = freshFactory();
        await factory.onModuleInit();

        expect(factory.getMiddleware()).toBeNull();
      });

      it('does not call idempotentExpress when adapter fails', async () => {
        mockConnect.mockRejectedValueOnce(new Error('Redis down'));

        const factory = freshFactory();
        await factory.onModuleInit();

        expect(mockIdempotentExpress).not.toHaveBeenCalled();
      });
    });
  });

  describe('getMiddleware()', () => {
    it('returns null when not initialized', () => {
      const factory = freshFactory();
      expect(factory.getMiddleware()).toBeNull();
    });

    it('returns a function after successful init', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const mw = factory.getMiddleware();
      expect(mw).not.toBeNull();
      expect(typeof mw).toBe('function');
    });

    it('returns the same reference across calls', async () => {
      const factory = freshFactory();
      await factory.onModuleInit();

      const mw1 = factory.getMiddleware();
      const mw2 = factory.getMiddleware();
      expect(mw1).toBe(mw2);
    });
  });
});
