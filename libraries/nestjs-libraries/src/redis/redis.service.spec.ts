import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { RedisService } from './redis.service';

describe('RedisService.compareAndDelete', () => {
  it('uses an atomic compare-and-delete EVAL on a real Redis client', async () => {
    const service = Object.create(RedisService.prototype) as RedisService;
    const evalMock = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    (service as any)._client = { eval: evalMock };

    await expect(service.compareAndDelete('key', 'expected')).resolves.toBe(true);
    await expect(service.compareAndDelete('key', 'expected')).resolves.toBe(false);

    expect(evalMock).toHaveBeenNthCalledWith(
      1,
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
      1,
      'key',
      'expected',
    );
  });
});

describe('RedisService.setIfAbsent', () => {
  it('uses SET NX EX on a real Redis client and reports whether the claim won', async () => {
    const service = Object.create(RedisService.prototype) as RedisService;
    const setMock = vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    (service as any)._client = { set: setMock };

    await expect(service.setIfAbsent('key', 'value', 60)).resolves.toBe(true);
    await expect(service.setIfAbsent('key', 'value', 60)).resolves.toBe(false);

    expect(setMock).toHaveBeenNthCalledWith(1, 'key', 'value', 'EX', 60, 'NX');
    expect(setMock).toHaveBeenNthCalledWith(2, 'key', 'value', 'EX', 60, 'NX');
  });
});
