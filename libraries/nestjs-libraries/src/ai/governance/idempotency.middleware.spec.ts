import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { MemoryAdapter } from '@reaatech/idempotency-middleware';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeReqRes(
  key: string | undefined,
  body: unknown = { content: 'hello' },
  method = 'POST',
  path = '/public/v1/upload-from-url',
) {
  const req: any = {
    method,
    path,
    headers: key ? { 'idempotency-key': key } : {},
    body,
  };
  const res: any = new EventEmitter();
  res.statusCode = 200;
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
  res.end = vi.fn(function (this: any) {
    return this;
  });
  return { req, res };
}

async function makeMiddleware(
  overrides: Record<string, unknown> = {},
) {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  return idempotentExpress(adapter, {
    ttl: 60_000,
    methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    includeBodyInKey: false,
    lockTimeout: 1_000,
    lockTtl: 5_000,
    lockPollInterval: 10,
    shouldCache: (_body, context) => {
      const statusCode = context?.statusCode ?? 200;
      return statusCode >= 200 && statusCode < 400;
    },
    errorHandler: (_err, _req, res) => {
      res.status(409).json({ error: 'Idempotency conflict' });
    },
    ...overrides,
  });
}

describe('idempotency middleware 2.0 (real MemoryAdapter)', () => {
  it('replays the first response for a repeated key', async () => {
    const mw = await makeMiddleware();
    const handler = vi.fn();

    const a = makeReqRes('KEY-1');
    await mw(a.req, a.res, () => {
      handler();
      a.res.status(201).json({ id: 'post-1' });
    });
    await flush();

    const b = makeReqRes('KEY-1');
    await mw(b.req, b.res, () => {
      handler();
      b.res.status(201).json({ id: 'post-2' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.statusCode).toBe(201);
    expect(b.res.body).toEqual({ id: 'post-1' });
  });

  it('makes a slow request + concurrent retry wait and replay, not execute twice or 409', async () => {
    const mw = await makeMiddleware({
      lockTimeout: 2_000,
      lockTtl: 5_000,
    });
    const handler = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const a = makeReqRes('SLOW-1');
    await mw(a.req, a.res, () => {
      handler();
      markStarted();
      void firstGate.then(() => {
        a.res.status(201).json({ id: 'first' });
      });
    });
    await started;

    const b = makeReqRes('SLOW-1');
    const retry = mw(b.req, b.res, () => {
      handler();
      b.res.status(201).json({ id: 'second' });
    });

    // Give the retry time to hit the held lock and start waiting.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(handler).toHaveBeenCalledTimes(1);

    releaseFirst();
    await retry;
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.statusCode).toBe(201);
    expect(b.res.body).toEqual({ id: 'first' });
    expect(b.res.status).not.toHaveBeenCalledWith(409);
  });

  it('keeps the claim and caches the response after a client disconnect', async () => {
    const mw = await makeMiddleware();
    const handler = vi.fn();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const a = makeReqRes('ABORT-1');
    await mw(a.req, a.res, () => {
      handler();
      markStarted();
    });
    await started;
    a.res.emit('close');
    a.res.status(201).json({ id: 'first' });
    await flush();

    const b = makeReqRes('ABORT-1');
    await mw(b.req, b.res, () => {
      handler();
      b.res.status(201).json({ id: 'second' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.body).toEqual({ id: 'first' });
  });

  it('does not leave a retry stuck on 409 past lockTtl after an abandoned claim', async () => {
    const mw = await makeMiddleware({
      lockTimeout: 300,
      lockTtl: 60,
      lockPollInterval: 10,
    });
    const firstHandler = vi.fn();
    const a = makeReqRes('ABANDONED');
    await mw(a.req, a.res, () => firstHandler());
    expect(firstHandler).toHaveBeenCalledTimes(1);

    // The waiting retry fails once the lock expires without a cached response.
    const b = makeReqRes('ABANDONED');
    const retryHandler = vi.fn();
    const startedAt = Date.now();
    await mw(b.req, b.res, () => retryHandler());
    expect(b.res.statusCode).toBe(409);
    expect(retryHandler).not.toHaveBeenCalled();
    // It waited for the lock to expire, not the full lockTimeout.
    expect(Date.now() - startedAt).toBeLessThan(250);

    // Once the abandoned lock is gone a later retry runs the work again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const c = makeReqRes('ABANDONED');
    const laterHandler = vi.fn();
    await mw(c.req, c.res, () => {
      laterHandler();
      c.res.status(201).json({ id: 'recovered' });
    });
    await flush();

    expect(laterHandler).toHaveBeenCalledTimes(1);
    expect(c.res.statusCode).toBe(201);
    expect(c.res.body).toEqual({ id: 'recovered' });
  });

  it('does not replay failed responses', async () => {
    const mw = await makeMiddleware();
    const handler = vi.fn();

    const a = makeReqRes('FAIL-1');
    await mw(a.req, a.res, () => {
      handler();
      a.res.status(400).json({ error: 'bad request' });
    });
    await flush();

    const b = makeReqRes('FAIL-1');
    await mw(b.req, b.res, () => {
      handler();
      b.res.status(201).json({ id: 'ok' });
    });
    await flush();

    const c = makeReqRes('FAIL-1');
    await mw(c.req, c.res, () => {
      handler();
      c.res.status(201).json({ id: 'again' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(b.res.statusCode).toBe(201);
    expect(b.res.body).toEqual({ id: 'ok' });
    expect(c.res.body).toEqual({ id: 'ok' });
  });

  it('keeps method + path + key in the cache key contract', async () => {
    const mw = await makeMiddleware();
    const handler = vi.fn();

    const a = makeReqRes('CONTRACT', { a: 1 }, 'POST', '/public/v1/path-a');
    await mw(a.req, a.res, () => {
      handler();
      a.res.status(201).json({ id: 'a' });
    });
    await flush();

    // Same key on a different path is independent.
    const b = makeReqRes('CONTRACT', { a: 1 }, 'POST', '/public/v1/path-b');
    await mw(b.req, b.res, () => {
      handler();
      b.res.status(201).json({ id: 'b' });
    });
    await flush();

    // Same key + method + path ignores body differences when includeBodyInKey
    // is false (the public API's body guard owns payload-mismatch 409s).
    const c = makeReqRes('CONTRACT', { a: 2 }, 'POST', '/public/v1/path-a');
    await mw(c.req, c.res, () => {
      handler();
      c.res.status(201).json({ id: 'c' });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(b.res.body).toEqual({ id: 'b' });
    expect(c.res.body).toEqual({ id: 'a' });
  });

  it('covers DELETE natively', async () => {
    const mw = await makeMiddleware();
    const handler = vi.fn();

    const a = makeReqRes('DEL-1', undefined, 'DELETE', '/public/v1/posts/p1');
    await mw(a.req, a.res, () => {
      handler();
      a.res.status(200).json({ ok: true });
    });
    await flush();

    const b = makeReqRes('DEL-1', undefined, 'DELETE', '/public/v1/posts/p1');
    await mw(b.req, b.res, () => {
      handler();
      b.res.status(200).json({ ok: false });
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(b.res.body).toEqual({ ok: true });
  });

  it('passes through when no key is sent', async () => {
    const mw = await makeMiddleware();
    const next = vi.fn();
    const req: any = {
      method: 'POST',
      path: '/public/v1/upload',
      headers: {},
      body: {},
    };
    const res: any = { status: vi.fn(), json: vi.fn() };
    await mw(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
