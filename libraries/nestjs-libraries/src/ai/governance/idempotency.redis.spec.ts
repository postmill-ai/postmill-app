import { describe, it, expect, vi, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { RedisAdapter } from '@reaatech/idempotency-middleware-adapter-redis';
import { idempotentExpress } from '@reaatech/idempotency-middleware-express';
import { generateCacheKey } from '@reaatech/idempotency-middleware';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 3_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error('timed out waiting for condition');
}

function makeReqRes(
  key: string,
  body: unknown,
  method = 'POST',
  path = '/public/v1/upload-from-url',
) {
  const req: any = {
    method,
    path,
    headers: { 'idempotency-key': key },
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

const describeReal = process.env.REDIS_URL ? describe : describe.skip;

describeReal('RedisAdapter 2.0 with our shared ioredis 5 client', () => {
  const cleanupKeys: string[] = [];

  afterAll(async () => {
    for (const key of cleanupKeys) {
      await ioRedis.del(key).catch(() => undefined);
    }
    await ioRedis.quit().catch(() => undefined);
  });

  it('claims, stores, replays and expires against a real local Redis', async () => {
    // Guard against the adapter running blocking commands on the shared client.
    const blockingCommands = [
      'brpop',
      'blpop',
      'brpoplpush',
      'blmove',
      'blmpop',
      'bzmpop',
      'bzpopmin',
      'bzpopmax',
    ];
    const spies = blockingCommands.map((name) =>
      vi.spyOn(ioRedis as any, name).mockImplementation(() => {
        throw new Error(`blocking command ${name} must not run on ioRedis`);
      }),
    );

    const adapter = new RedisAdapter(ioRedis as any);
    await adapter.connect();

    const suffix = randomUUID();
    const lockKey = `idem-redis-test-lock:${suffix}`;
    const recordKey = `idem-redis-test-record:${suffix}`;
    cleanupKeys.push(lockKey, recordKey);

    expect(await adapter.acquireLock(lockKey, 1_000)).toBe(true);
    expect(await adapter.acquireLock(lockKey, 1_000)).toBe(false);
    await adapter.releaseLock(lockKey);
    expect(await adapter.acquireLock(lockKey, 1_000)).toBe(true);
    await adapter.releaseLock(lockKey);

    const record = {
      response: { id: 'one' },
      statusCode: 201,
      headers: { 'content-type': 'application/json' },
      createdAt: Date.now(),
      ttl: 1_000,
    };
    await adapter.set(recordKey, record);
    expect(await adapter.get(recordKey)).toEqual(record);

    await sleep(1_300);
    expect(await adapter.get(recordKey)).toBeNull();

    for (const spy of spies) spy.mockRestore();
  });

  it('works through the real 2.0 Express middleware', async () => {
    const adapter = new RedisAdapter(ioRedis as any);
    await adapter.connect();

    const suffix = randomUUID();
    const key = `redis-mw-${suffix}`;
    const path = '/public/v1/upload-from-url';
    const body = { url: `https://example.com/${suffix}` };
    const cacheKey = generateCacheKey({
      idempotencyKey: key,
      method: 'POST',
      path,
    });
    cleanupKeys.push(cacheKey, `lock:${cacheKey}`);

    const mw = idempotentExpress(adapter, {
      ttl: 1_000,
      methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
      includeBodyInKey: false,
      lockTimeout: 2_000,
      lockTtl: 5_000,
      lockPollInterval: 20,
      shouldCache: (_body, context) => {
        const statusCode = context?.statusCode ?? 200;
        return statusCode >= 200 && statusCode < 400;
      },
      errorHandler: (_err, _req, res) => {
        res.status(409).json({ error: 'Idempotency conflict' });
      },
    });

    let executions = 0;
    const first = makeReqRes(key, body, 'POST', path);
    await mw(first.req, first.res, () => {
      executions += 1;
      first.res.status(201).json({ id: executions });
    });
    await waitUntil(async () => (await ioRedis.exists(cacheKey)) === 1);
    expect(await ioRedis.exists(`lock:${cacheKey}`)).toBe(0);
    expect(executions).toBe(1);

    const replay = makeReqRes(key, body, 'POST', path);
    await mw(replay.req, replay.res, () => {
      executions += 1;
      replay.res.status(201).json({ id: executions });
    });
    await flush();
    expect(executions).toBe(1);
    expect(replay.res.statusCode).toBe(201);
    expect(replay.res.body).toEqual({ id: 1 });

    await waitUntil(async () => (await ioRedis.exists(cacheKey)) === 0, 4_000);

    const afterExpiry = makeReqRes(key, body, 'POST', path);
    await mw(afterExpiry.req, afterExpiry.res, () => {
      executions += 1;
      afterExpiry.res.status(201).json({ id: executions });
    });
    await waitUntil(async () => (await ioRedis.exists(cacheKey)) === 1);
    expect(executions).toBe(2);
    expect(afterExpiry.res.body).toEqual({ id: 2 });
  });
});
