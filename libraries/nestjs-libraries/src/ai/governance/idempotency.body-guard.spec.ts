import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  createIdempotencyBodyGuard,
  type IdempotencyBodyGuardRedis,
} from './idempotency.body-guard';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeRedis(overrides: Partial<IdempotencyBodyGuardRedis> = {}) {
  const store = new Map<string, string>();
  const expiries = new Map<string, number>();
  const redis: IdempotencyBodyGuardRedis = {
    set: vi.fn(
      async (key: string, value: string, ...args: Array<string | number>) => {
        if (args[args.length - 1] === 'NX' && store.has(key)) return null;
        store.set(key, value);
        const exIndex = args.indexOf('EX');
        if (exIndex >= 0) expiries.set(key, Number(args[exIndex + 1]));
        return 'OK';
      },
    ),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    del: vi.fn(async (key: string) => {
      store.delete(key);
      return 1;
    }),
    ...overrides,
  };
  return { redis, store, expiries };
}

function makeReqRes(key: string | undefined, body: unknown = { a: 1 }, method = 'POST') {
  const req: any = {
    method,
    path: '/public/v1/upload-from-url',
    headers: key ? { 'idempotency-key': key } : {},
    body,
  };
  const res: any = new EventEmitter();
  res.statusCode = 201;
  res.status = vi.fn(function (this: any, status: number) {
    this.statusCode = status;
    return this;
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

describe('createIdempotencyBodyGuard', () => {
  it('lets the first request through and refreshes the fingerprint TTL on success', async () => {
    const { redis, store, expiries } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);
    const next = vi.fn();

    const a = makeReqRes('k1');
    guard(a.req, a.res, next);
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(1);
    expect([...expiries.values()]).toEqual([900]);

    a.res.json({ ok: true });
    await flush();

    expect([...expiries.values()]).toEqual([86_400]);
  });

  it('passes a retry with the same body through to the upstream middleware', async () => {
    const { redis } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);
    const next = vi.fn();

    const a = makeReqRes('same');
    guard(a.req, a.res, next);
    await flush();
    a.res.json({ ok: true });
    await flush();

    const b = makeReqRes('same');
    const retryNext = vi.fn();
    guard(b.req, b.res, retryNext);
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
    expect(retryNext).toHaveBeenCalledTimes(1);
    expect(b.res.status).not.toHaveBeenCalled();
  });

  it('rejects reusing a key for a different body with 409', async () => {
    const { redis } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);
    const next = vi.fn();

    const a = makeReqRes('reuse', { url: 'a' });
    guard(a.req, a.res, next);
    await flush();
    a.res.json({ ok: true });
    await flush();

    const b = makeReqRes('reuse', { url: 'b' });
    const retryNext = vi.fn();
    guard(b.req, b.res, retryNext);
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
    expect(retryNext).not.toHaveBeenCalled();
    expect(b.res.status).toHaveBeenCalledWith(409);
    expect(b.res.body).toEqual({ error: 'Idempotency conflict' });
  });

  it('releases the fingerprint on a definite failure so it stays retryable', async () => {
    const { redis, store } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);

    const a = makeReqRes('retryable', { url: 'a' });
    guard(a.req, a.res, vi.fn());
    await flush();
    a.res.status(400).json({ error: 'bad request' });
    await flush();

    expect(store.size).toBe(0);

    const b = makeReqRes('retryable', { url: 'b' });
    const next = vi.fn();
    guard(b.req, b.res, next);
    await flush();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('finalizes a disconnected 2xx response at the 24-hour TTL when the handler later writes it', async () => {
    const { redis, store, expiries } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);

    const a = makeReqRes('aborted-success', { url: 'a' });
    guard(a.req, a.res, vi.fn());
    await flush();

    // The client disconnects before the handler finishes. A `finish` event will
    // never fire, but the handler still writes its successful response.
    a.res.emit('close');
    a.res.status(201).json({ id: 'created' });
    await flush();

    expect(store.size).toBe(1);
    const [recordKey] = [...store.keys()];
    // Not the 900s pending TTL: a later retry after 15 minutes with a different
    // payload must still be rejected rather than replaying the cached 201.
    expect(expiries.get(recordKey)).toBe(86_400);

    const b = makeReqRes('aborted-success', { url: 'b' });
    const retryNext = vi.fn();
    guard(b.req, b.res, retryNext);
    await flush();

    expect(retryNext).not.toHaveBeenCalled();
    expect(b.res.status).toHaveBeenCalledWith(409);
    expect(b.res.body).toEqual({ error: 'Idempotency conflict' });
  });

  it('releases a disconnected failure immediately when the handler later writes it', async () => {
    const { redis, store } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);

    const a = makeReqRes('aborted-failure', { url: 'a' });
    guard(a.req, a.res, vi.fn());
    await flush();

    a.res.emit('close');
    a.res.status(500).json({ error: 'boom' });
    await flush();

    expect(store.size).toBe(0);

    const b = makeReqRes('aborted-failure', { url: 'b' });
    const retryNext = vi.fn();
    guard(b.req, b.res, retryNext);
    await flush();

    expect(retryNext).toHaveBeenCalledTimes(1);
  });

  it('finalizes responses written through send() and end()', async () => {
    for (const write of ['send', 'end'] as const) {
      const { redis, store, expiries } = makeRedis();
      const guard = createIdempotencyBodyGuard(redis);
      const a = makeReqRes(`write-${write}`, { a: 1 });
      guard(a.req, a.res, vi.fn());
      await flush();
      a.res.status(202);
      a.res[write]({ ok: true });
      await flush();
      expect(store.size).toBe(1);
      expect([...expiries.values()]).toEqual([86_400]);
    }
  });

  it('fails open when Redis is unavailable', async () => {
    const { redis } = makeRedis({
      set: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    const guard = createIdempotencyBodyGuard(redis);
    const next = vi.fn();

    const a = makeReqRes('down');
    guard(a.req, a.res, next);
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('applies to DELETE as well as POST', async () => {
    const { redis, store } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);

    const a = makeReqRes('del', undefined, 'DELETE');
    guard(a.req, a.res, vi.fn());
    await flush();

    expect(store.size).toBe(1);

    const b = makeReqRes('del', undefined, 'DELETE');
    const next = vi.fn();
    guard(b.req, b.res, next);
    await flush();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('ignores requests without a key or with an uncovered method', async () => {
    const { redis, store } = makeRedis();
    const guard = createIdempotencyBodyGuard(redis);

    const noKey = makeReqRes(undefined);
    const nextNoKey = vi.fn();
    guard(noKey.req, noKey.res, nextNoKey);

    const get = makeReqRes('k', { a: 1 }, 'GET');
    const nextGet = vi.fn();
    guard(get.req, get.res, nextGet);

    await flush();
    expect(nextNoKey).toHaveBeenCalledTimes(1);
    expect(nextGet).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });
});
