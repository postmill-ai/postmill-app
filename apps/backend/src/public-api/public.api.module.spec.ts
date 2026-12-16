import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { RequestMethod } from '@nestjs/common';
import { MemoryAdapter } from '@reaatech/idempotency-middleware';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';
import { createIdempotencyReplayMiddleware } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.replay';
import { PublicApiModule } from './public.api.module';

/**
 * J4 — Idempotency-Key on public mutations. We drive requests through the
 * module's middleware with a fake store that mirrors the real
 * @reaatech/idempotency-middleware-express contract (key = method+path+key,
 * replay-on-hit, capture-on-miss). The "create post" is modelled by the
 * downstream `next()` handler; we assert two identical calls run it once.
 */
describe('PublicApiModule — idempotency middleware (J4)', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const makeFakeRedis = () => {
    const store = new Map<string, string>();
    return {
      store,
      set: vi.fn(
        async (key: string, value: string, ...args: Array<string | number>) => {
          if (args[args.length - 1] === 'NX') {
            if (store.has(key)) return null;
            store.set(key, value);
            return 'OK';
          }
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
    // The stock library middleware is what shipped on release/v1.7.0 and is
    // still used by the MCP surface. Keep it available so this spec can prove
    // the module does not fall back to its close-releases-the-claim behavior.
    const adapter = new MemoryAdapter() as any;
    // MemoryAdapter starts disconnected; the factory would have called
    // connect() during onModuleInit.
    adapter.connected = true;
    const legacy = idempotentExpress(adapter, {
      ttl: 86_400,
      lockTimeout: 50,
      lockTtl: 1_000,
      lockPollInterval: 10,
      errorHandler: (_err, _req, res) => {
        res.status(409).json({ error: 'Idempotency conflict' });
      },
    });
    const replay = createIdempotencyReplayMiddleware(makeFakeRedis(), {
      ttlSeconds: 86_400,
    });
    return {
      getMiddleware: () => legacy,
      getReplayMiddleware: () => replay,
    } as any;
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
      return this;
    });
    res.send = vi.fn(function (this: any, body: any) {
      this.body = body;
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

  it('returns 409 while the first request is still running', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    const handler = vi.fn();

    const a = makeReqRes('IN-FLIGHT', 'org-1');
    mw(a.req, a.res, () => handler());
    await flush();

    const b = makeReqRes('IN-FLIGHT', 'org-1');
    mw(b.req, b.res, () => handler());
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.status).toHaveBeenCalledWith(409);
    expect(b.res.body).toEqual({ error: 'Idempotency conflict' });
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

  it('restores the real verb for DELETE on a cache miss', async () => {
    const testModule = new PublicApiModule(makeFakeFactory());
    const mw = (testModule as any)._idempotency;
    let methodInHandler: string | undefined;
    const { req, res } = makeReqRes('DEL-1', 'org-1', 'DELETE');
    req.path = '/public/v1/posts/p1';
    mw(req, res, () => {
      methodInHandler = req.method;
      res.json({ ok: true });
    });
    await flush();
    expect(methodInHandler).toBe('DELETE');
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
