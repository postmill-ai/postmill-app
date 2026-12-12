import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    keys: vi.fn(),
    del: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
  },
}));

import {
  bustDefaultsCatalogCache,
  getOrCacheModelList,
  getOrCacheModelListWithSource,
  FALLBACK_MODEL_LIST_TTL_SECONDS,
  MODEL_LIST_TTL_SECONDS,
} from './defaults-cache';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  mergeLiveModels,
  type AiCapabilities,
  type AiModelInfo,
} from '@postmill-ai/provider-kernel';

const TEXT_CAPS: AiCapabilities = {
  text: true,
  image: false,
  vision: false,
  embeddings: false,
  speech: false,
  tools: true,
};

const STATIC_MODELS: AiModelInfo[] = [
  { id: 'static-1', label: 'Static 1', kind: 'text', capabilities: TEXT_CAPS },
];

/** A list tagged `fallback` exactly like a live-first adapter's static catalog. */
const fallbackList = () => mergeLiveModels(null, STATIC_MODELS, TEXT_CAPS);

describe('bustDefaultsCatalogCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deletes keys for both AI and media catalog prefixes', async () => {
    (ioRedis.keys as ReturnType<typeof vi.fn>).mockResolvedValue(['key1', 'key2']);

    bustDefaultsCatalogCache('org-1');
    // Give the fire-and-forget promises a tick to run.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ioRedis.keys).toHaveBeenCalledTimes(2);
    expect(ioRedis.keys).toHaveBeenCalledWith(
      'settings:ai:defaults:catalog:org-1:*'
    );
    expect(ioRedis.keys).toHaveBeenCalledWith(
      'settings:content:media-defaults:catalog:org-1:*'
    );
    expect(ioRedis.del).toHaveBeenCalledWith('key1', 'key2');
  });

  it('does not call del when no keys match', async () => {
    (ioRedis.keys as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    bustDefaultsCatalogCache('org-2');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ioRedis.keys).toHaveBeenCalledTimes(2);
    expect(ioRedis.del).not.toHaveBeenCalled();
  });

  it('swallows Redis errors non-fatally', async () => {
    (ioRedis.keys as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('redis down')
    );

    expect(() => bustDefaultsCatalogCache('org-3')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ioRedis.del).not.toHaveBeenCalled();
  });
});

describe('getOrCacheModelList', () => {
  const creds = { apiKey: 'sk-test', baseURL: 'https://api.example.com/v1' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches a live catalog on a miss and caches it for 24h', async () => {
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ioRedis.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');
    const models = mergeLiveModels(
      [{ id: 'm-1' }, { id: 'm-2' }],
      STATIC_MODELS,
      TEXT_CAPS,
    );
    const fetcher = vi.fn().mockResolvedValue(models);

    const result = await getOrCacheModelListWithSource('ai', 'deepseek', 'v1', creds, fetcher);

    expect(result).toEqual({ models, source: 'live' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [key, payload, ex, ttl] = (ioRedis.set as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(key).toMatch(/^providers:models:ai:deepseek:v1:[0-9a-f]{16}$/);
    expect(key).not.toContain('sk-test');
    expect(JSON.parse(payload)).toEqual({ models, fallback: false });
    expect(ex).toBe('EX');
    expect(ttl).toBe(MODEL_LIST_TTL_SECONDS);
    expect(ttl).toBe(24 * 60 * 60);
  });

  it('caches a static fallback only briefly and remembers it is partial', async () => {
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ioRedis.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');
    const models = fallbackList();
    const fetcher = vi.fn().mockResolvedValue(models);

    const result = await getOrCacheModelListWithSource('ai', 'openrouter', 'v1', creds, fetcher);

    expect(result).toEqual({ models, source: 'fallback' });
    const [, payload, , ttl] = (ioRedis.set as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse(payload).fallback).toBe(true);
    expect(ttl).toBe(FALLBACK_MODEL_LIST_TTL_SECONDS);
    // The whole point of the ticket: a failed live fetch is NOT cached as the
    // 24h catalog.
    expect(ttl).toBeLessThan(MODEL_LIST_TTL_SECONDS);
  });

  it('reports a cached fallback as partial on later reads', async () => {
    const models = fallbackList();
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ models, fallback: true }),
    );
    const fetcher = vi.fn();

    const result = await getOrCacheModelListWithSource('ai', 'openrouter', 'v1', creds, fetcher);

    expect(result).toEqual({ models, source: 'fallback' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('treats a legacy raw-array cache entry as partial', async () => {
    // Entries written before the provenance marker may be a 24h-cached static
    // fallback. Treating them as partial is the safe migration: stored defaults
    // are kept until the ambiguous entry expires.
    const models = [{ id: 'legacy' }];
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(models));

    const result = await getOrCacheModelListWithSource('ai', 'deepseek', 'v1', creds, vi.fn());

    expect(result).toEqual({ models, source: 'fallback' });
  });

  it('serves from the cache without calling the fetcher', async () => {
    const models = [{ id: 'cached' }];
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(models));
    const fetcher = vi.fn();

    const result = await getOrCacheModelList('ai', 'deepseek', 'v1', creds, fetcher);

    expect(result).toEqual(models);
    expect(fetcher).not.toHaveBeenCalled();
    expect(ioRedis.set).not.toHaveBeenCalled();
  });

  it('does not cache empty or failed results', async () => {
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const empty = await getOrCacheModelList('ai', 'groq', 'v1', creds, vi.fn().mockResolvedValue([]));
    expect(empty).toEqual([]);

    const failed = await getOrCacheModelList('ai', 'groq', 'v1', creds, vi.fn().mockResolvedValue(undefined));
    expect(failed).toBeUndefined();

    expect(ioRedis.set).not.toHaveBeenCalled();
  });

  it('falls through to the fetcher when Redis is down', async () => {
    (ioRedis.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('redis down'));
    (ioRedis.set as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('redis down'));
    const models = [{ id: 'fresh' }];
    const fetcher = vi.fn().mockResolvedValue(models);

    const result = await getOrCacheModelList('media', 'fal', 'v1', creds, fetcher);

    expect(result).toEqual(models);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keys by credential hash so different keys get different cache entries', async () => {
    (ioRedis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ioRedis.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');
    const fetcher = vi.fn().mockResolvedValue([{ id: 'm' }]);

    await getOrCacheModelList('ai', 'openai', 'v1', { apiKey: 'key-a' }, fetcher);
    await getOrCacheModelList('ai', 'openai', 'v1', { apiKey: 'key-b' }, fetcher);

    const keys = (ioRedis.set as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(keys[0]).not.toBe(keys[1]);
  });
});
