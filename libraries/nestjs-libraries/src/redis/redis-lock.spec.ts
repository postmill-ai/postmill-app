import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockEval, mockGet, mockDel } = vi.hoisted(() => ({
  mockEval: vi.fn(),
  mockGet: vi.fn(),
  mockDel: vi.fn(),
}));

vi.mock('./redis.service', () => ({
  ioRedis: {
    eval: (...args: unknown[]) => mockEval(...args),
    get: (...args: unknown[]) => mockGet(...args),
    del: (...args: unknown[]) => mockDel(...args),
  },
}));

import { releaseLock } from './redis-lock';

describe('releaseLock', () => {
  let savedRedisUrl: string | undefined;

  beforeEach(() => {
    savedRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = 'redis://localhost:6379';
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = savedRedisUrl;
  });

  it('does not delete a newer owner token when the lock was re-acquired', async () => {
    // The key now belongs to a newer owner, while a stale GET would still have
    // seen the old token (TTL expired and another worker acquired the lock).
    const state = new Map<string, string>([['lock:key', 'new-owner']]);
    mockGet.mockImplementation(async () => 'old-owner');
    mockDel.mockImplementation(async (key: string) => {
      return state.delete(key) ? 1 : 0;
    });
    mockEval.mockImplementation(
      async (script: string, _numKeys: number, key: string, token: string) => {
        expect(script).toContain("redis.call('GET', KEYS[1]) == ARGV[1]");
        if (state.get(key) === token) {
          state.delete(key);
          return 1;
        }
        return 0;
      },
    );

    await releaseLock('lock:key', 'old-owner');

    expect(state.get('lock:key')).toBe('new-owner');
    expect(mockEval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('GET', KEYS[1]) == ARGV[1]"),
      1,
      'lock:key',
      'old-owner',
    );
    expect(mockDel).not.toHaveBeenCalled();
  });

  it('deletes the key when the caller still owns the lock', async () => {
    const state = new Map<string, string>([['lock:key', 'owner']]);
    mockGet.mockImplementation(async (key: string) => state.get(key) ?? null);
    mockDel.mockImplementation(async (key: string) => {
      return state.delete(key) ? 1 : 0;
    });
    mockEval.mockImplementation(
      async (_script: string, _numKeys: number, key: string, token: string) => {
        if (state.get(key) === token) {
          state.delete(key);
          return 1;
        }
        return 0;
      },
    );

    await releaseLock('lock:key', 'owner');

    expect(state.has('lock:key')).toBe(false);
    expect(mockEval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('GET', KEYS[1]) == ARGV[1]"),
      1,
      'lock:key',
      'owner',
    );
  });
});
