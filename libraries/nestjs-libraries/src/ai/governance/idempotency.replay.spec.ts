import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  createIdempotencyReplayMiddleware,
  type IdempotencyReplayRedis,
} from './idempotency.replay';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeRedis(overrides: Partial<IdempotencyReplayRedis> = {}) {
  const store = new Map<string, string>();
  const redis: IdempotencyReplayRedis = {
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
    ...overrides,
  };
  return { redis, store };
}

function makeReqRes(
  key: string | undefined,
  body: unknown = { a: 1 },
  method = 'POST',
) {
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
}

describe('createIdempotencyReplayMiddleware', () => {
  it('replays the first completed response for a retry', async () => {
    const { redis } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);
    const next = vi.fn();

    const a = makeReqRes('k1');
    mw(a.req, a.res, () => {
      next();
      a.res.json({ id: 'one' });
    });
    await flush();

    const b = makeReqRes('k1');
    mw(b.req, b.res, () => next());
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
    expect(b.res.statusCode).toBe(201);
    expect(b.res.body).toEqual({ id: 'one' });
  });

  it('uses a short TTL for the pending claim and the full TTL for the completed response', async () => {
    const { redis } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);
    const set = vi.mocked(redis.set);

    const a = makeReqRes('ttl');
    mw(a.req, a.res, () => a.res.json({ id: 'one' }));
    await flush();

    expect(set.mock.calls[0].slice(2)).toEqual(['EX', 900, 'NX']);
    expect(set.mock.calls[1].slice(2)).toEqual(['EX', 86_400]);
  });

  it('does not release the claim when the client disconnects', async () => {
    const { redis, store } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));

    const a = makeReqRes('abort');
    mw(a.req, a.res, markStarted);
    await started;
    a.res.emit('close');
    await flush();

    expect(store.size).toBe(1);
    expect(await redis.get([...store.keys()][0])).toContain('"pending"');
  });

  it('returns 409 while the first request is still in flight', async () => {
    const { redis } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);

    const a = makeReqRes('inflight');
    mw(a.req, a.res, () => undefined);
    await flush();

    const b = makeReqRes('inflight');
    mw(b.req, b.res, () => undefined);
    await flush();

    expect(b.res.statusCode).toBe(409);
    expect(b.res.body).toEqual({ error: 'Idempotency conflict' });
  });

  it('rejects reusing the key for a different body', async () => {
    const { redis } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);

    const a = makeReqRes('reuse', { url: 'a' });
    mw(a.req, a.res, () => a.res.json({ id: 'a' }));
    await flush();

    const b = makeReqRes('reuse', { url: 'b' });
    const next = vi.fn();
    mw(b.req, b.res, next);
    await flush();

    expect(next).not.toHaveBeenCalled();
    expect(b.res.statusCode).toBe(409);
  });

  it('releases the claim on a definite failure so it stays retryable', async () => {
    const { redis, store } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);

    const a = makeReqRes('retryable');
    mw(a.req, a.res, () => {
      a.res.statusCode = 400;
      a.res.json({ msg: 'bad request' });
    });
    await flush();

    expect(store.size).toBe(0);

    const b = makeReqRes('retryable');
    const next = vi.fn();
    mw(b.req, b.res, next);
    await flush();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('fails open when Redis is unavailable', async () => {
    const { redis } = makeRedis({
      set: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    const mw = createIdempotencyReplayMiddleware(redis);
    const next = vi.fn();

    const a = makeReqRes('down');
    mw(a.req, a.res, next);
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('applies to DELETE as well as POST', async () => {
    const { redis } = makeRedis();
    const mw = createIdempotencyReplayMiddleware(redis);
    const next = vi.fn();

    const a = makeReqRes('del', undefined, 'DELETE');
    mw(a.req, a.res, () => {
      next();
      a.res.json({ ok: true });
    });
    await flush();

    const b = makeReqRes('del', undefined, 'DELETE');
    mw(b.req, b.res, () => next());
    await flush();

    expect(next).toHaveBeenCalledTimes(1);
    expect(b.res.body).toEqual({ ok: true });
  });
});
