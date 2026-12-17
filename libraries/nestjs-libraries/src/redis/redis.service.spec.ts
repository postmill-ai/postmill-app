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
