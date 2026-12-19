import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { RequestMethod } from '@nestjs/common';
import { MemoryAdapter } from '@reaatech/idempotency-middleware';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';
import { createIdempotencyBodyGuard } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.body-guard';
import {
  IDEMPOTENCY_MAX_KEY_LENGTH,
  IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH,
} from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';
import { PublicApiModule } from './public.api.module';

/**
 * J4 — Idempotency-Key on public mutations. We drive requests through the
 * module's middleware backed by the real 2.0 `idempotentExpress` and
 * `MemoryAdapter` (key = method + path + key, replay-on-hit, capture-on-miss,
 * disconnect-safe claims), plus the payload guard that rejects reusing a key
 * for a different body. The "create post" is modelled by the downstream
 * `next()` handler; we assert two identical calls run it once.
 */
describe('PublicApiModule — idempotency middleware (J4)', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const waitUntil = async (condition: () => boolean, timeoutMs = 2_000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for condition');
  };

  const makeFakeRedis = () => {
    const store = new Map<string, string>();
    return {
      store,
      set: vi.fn(
        async (key: string, value: string, ...args: Array<string | number>) => {
          if (args[args.length - 1] === 'NX' && store.has(key)) return null;
          store.set(key, value);
          return 'OK';
        },
      ),
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      del: vi.fn(async (key: string) => {
        store.delete(key);
        return 1;
      }),
    };
  };

  const makeFakeFactory = () => {
    const adapter = new MemoryAdapter() as any;
    // MemoryAdapter starts disconnected; the factory would have called
    // connect() during onModuleInit.
    adapter.connected = true;
    const stock = idempotentExpress(adapter, {
      ttl: 86_400_000,
      methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
      includeBodyInKey: false,
      maxKeyLength: IDEMPOTENCY_MAX_NAMESPACED_KEY_LENGTH,
      lockTimeout: 1_000,
      lockTtl: 5_000,
      lockPollInterval: 10,
      shouldCache: (_body, context) => {
        const statusCode = context?.statusCode ?? 200;
        return statusCode >= 200 && statusCode < 400;
      },
      errorHandler: (err: any, _req, res) => {
        const statusCode = err?.getStatusCode?.() ?? 409;
        if (statusCode === 409) {
          res.status(409).json({ error: 'Idempotency conflict' });
          return;
        }
        res.status(statusCode).json({ error: err?.message, code: err?.code });
      },
    });
    const guard = createIdempotencyBodyGuard(makeFakeRedis(), {
      ttlSeconds: 86_400,
      pendingTtlSeconds: 900,
    });
    const middleware = (req: any, res: any, next: any) => {
      guard(req, res, () => stock(req, res, next));
    };
    return { getMiddleware: () => middleware } as any;
  };

  const makeReqRes = (key: string, orgId: string, method = 'POST') => {
    const req: any = {
      method,
      path: '/public/v1/posts',
      headers: { 'idempotency-key': key },
      body: { content: 'hello' },
      org: { id: orgId },
    };
    const res: any = new EventEmitter();
    res.statusCode = 201;
    res.status = vi.fn(function (this: any, status: number) {
      this.statusCode = status;
      return this;
    });
    res.set = vi.fn(function (this: any, name: string, value: string) {
      this.headers = { ...(this.headers || {}), [name.toLowerCase()]: value };
      return this;
    });
    res.getHeaders = vi.fn(function (this: any) {
      return { 'content-type': 'application/json', ...(this.headers || {}) };
    });
    res.json = vi.fn(function (this: any, body: any) {
      this.body = body;
      this.emit('finish');
      return this;
    });
    res.send = vi.fn(function (this: any, body: any) {
      this.body = body;
      this.emit('finish');
      return this;
    });
    res.end = vi.fn(function (this: any) {
      this.emit('finish');
      return this;
    });
    return { req, res };
  };

  it('runs the create handler once for two identical keyed requests', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();

    const a = makeReqRes('KEY-1', 'org-1');
    mw(a.req, a.res, () => {
      handler();
      a.res.json({ id: 'post-1' });
    });
    await flush();

    const b = makeReqRes('KEY-1', 'org-1');
    mw(b.req, b.res, () => {
      handler();
      b.res.json({ id: 'post-2' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    // the repeat replays the first response
    expect(b.res.body).toEqual({ id: 'post-1' });
  });

  it('makes a slow request + concurrent retry replay the first response', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const a = makeReqRes('SLOW-1', 'org-1');
    mw(a.req, a.res, () => {
      handler();
      markStarted();
      void firstGate.then(() => a.res.json({ id: 'post-first' }));
    });
    await started;

    const b = makeReqRes('SLOW-1', 'org-1');
    mw(b.req, b.res, () => {
      handler();
      b.res.json({ id: 'post-second' });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    releaseFirst();
    await waitUntil(() => b.res.body !== undefined);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.statusCode).toBe(201);
    expect(b.res.body).toEqual({ id: 'post-first' });
    expect(b.res.status).not.toHaveBeenCalledWith(409);
  });

  it('keeps the claim when the client disconnects before the response', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const a = makeReqRes('ABORT-1', 'org-1');
    mw(a.req, a.res, () => {
      handler();
      markStarted();
    });
    await started;

    // The client gives up (socket close) while the server is still working.
    a.res.emit('close');

    // The server finishes, and the response is written even though the client
    // is gone. It must be cached for the retry, not released with the socket.
    a.res.json({ id: 'post-first' });
    await flush();

    const b = makeReqRes('ABORT-1', 'org-1');
    mw(b.req, b.res, () => {
      handler();
      b.res.json({ id: 'post-second' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.body).toEqual({ id: 'post-first' });
  });

  it('isolates the same key across orgs (no cross-tenant replay)', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();

    const a = makeReqRes('SHARED', 'org-1');
    mw(a.req, a.res, () => {
      handler();
      a.res.json({ id: 'a' });
    });
    await flush();

    const b = makeReqRes('SHARED', 'org-2');
    mw(b.req, b.res, () => {
      handler();
      b.res.json({ id: 'b' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('rejects reuse of a key for a different payload', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();

    const a = makeReqRes('REUSE', 'org-1');
    mw(a.req, a.res, () => {
      handler();
      a.res.json({ id: 'first' });
    });
    await flush();

    const b = makeReqRes('REUSE', 'org-1');
    b.req.body = { content: 'different' };
    mw(b.req, b.res, () => handler());
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.status).toHaveBeenCalledWith(409);
    expect(b.res.body).toEqual({ error: 'Idempotency conflict' });
  });

  it('accepts a maximum-length client key after applying the org prefix', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();
    const key = 'k'.repeat(IDEMPOTENCY_MAX_KEY_LENGTH);

    const a = makeReqRes(key, '00000000-0000-0000-0000-000000000000');
    mw(a.req, a.res, () => {
      handler();
      a.res.status(201).json({ id: 'ok' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(a.res.statusCode).toBe(201);
    expect(a.res.body).toEqual({ id: 'ok' });
  });

  it('rejects an overlong client key with 400, not a 409 conflict', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();

    const a = makeReqRes(
      'k'.repeat(IDEMPOTENCY_MAX_KEY_LENGTH + 1),
      'org-1',
    );
    mw(a.req, a.res, () => handler());
    await flush();

    expect(handler).not.toHaveBeenCalled();
    expect(a.res.statusCode).toBe(400);
    expect(a.res.body).toEqual({
      error: `Idempotency key exceeds maximum length of ${IDEMPOTENCY_MAX_KEY_LENGTH} characters`,
      code: 'KEY_REQUIRED',
    });
  });

  it('passes through when no Idempotency-Key header is present', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const next = vi.fn();
    const req: any = {
      method: 'POST',
      path: '/public/v1/posts',
      headers: {},
      org: { id: 'o' },
    };
    const res: any = { status: vi.fn(), json: vi.fn() };
    mw(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('restores the real verb for DELETE on a cache miss and replays a repeat', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();
    let methodInHandler: string | undefined;
    const { req, res } = makeReqRes('DEL-1', 'org-1', 'DELETE');
    req.path = '/public/v1/posts/p1';
    mw(req, res, () => {
      methodInHandler = req.method;
      handler();
      res.json({ ok: true });
    });
    await flush();
    expect(methodInHandler).toBe('DELETE');

    const retired = makeReqRes('DEL-1', 'org-1', 'DELETE');
    retired.req.path = '/public/v1/posts/p1';
    mw(retired.req, retired.res, () => handler());
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(retired.res.body).toEqual({ ok: true });
  });

  it('leaves POST /public/v1/posts to the service guard', () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const forRoutesCalls: Array<{ middleware: unknown[]; routes: unknown[] }> =
      [];
    const consumer: any = {
      apply: vi.fn((...middleware: unknown[]) => ({
        forRoutes: vi.fn((...routes: unknown[]) => {
          forRoutesCalls.push({ middleware, routes });
        }),
      })),
    };

    testModule.configure(consumer);

    // Auth and CSRF come first; the third apply is the idempotency middleware.
    expect(forRoutesCalls).toHaveLength(3);
    expect(forRoutesCalls[2].routes).toEqual([
      { path: 'public/v1/upload', method: RequestMethod.POST },
      { path: 'public/v1/upload-from-url', method: RequestMethod.POST },
      { path: 'public/v1/posts/:id', method: RequestMethod.DELETE },
      { path: 'public/v1/posts/group/:group', method: RequestMethod.DELETE },
      { path: 'public/v1/integrations/:id', method: RequestMethod.DELETE },
    ]);
  });
});
