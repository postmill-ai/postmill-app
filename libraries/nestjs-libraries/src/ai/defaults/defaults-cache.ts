import { createHmac } from 'crypto';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  getModelListSource,
  type ModelListSource,
} from '@postmill-ai/provider-kernel';

/**
 * Best-effort invalidation of the AI/media defaults catalog cache for an org.
 * Extracted to a standalone helper so OrgAiSettingsService can trigger it without
 * creating a dependency-injection cycle with AiDefaultsService.
 */
export function bustDefaultsCatalogCache(orgId: string): void {
  try {
    const prefixes = [
      `settings:ai:defaults:catalog:${orgId}:`,
      `settings:content:media-defaults:catalog:${orgId}:`,
    ];
    for (const prefix of prefixes) {
      ioRedis
        .keys(`${prefix}*`)
        .then((keys) => {
          if (keys.length) ioRedis.del(...keys);
        })
        .catch(() => undefined);
    }
  } catch {}
}

// Live provider model catalogs change rarely (new model releases) but are
// fetched on every catalog/resolve call — cache them for 24h. Keyed by a hash
// of the credential material (never the raw key) so a credential change lands
// on a fresh key naturally and the stale one expires on its own.
export const MODEL_LIST_TTL_SECONDS = 24 * 60 * 60;

// A failed live fetch returns the adapter's static fallback catalog. That is
// not a real upstream catalog — it may omit models the provider still serves —
// so cache it only briefly (enough to avoid hammering a failing endpoint) and
// remember that it is partial. It must never gate stored-default validation.
export const FALLBACK_MODEL_LIST_TTL_SECONDS = 60;

/** Result of a model-list read with its provenance. */
export interface ModelListResult<T> {
  models: T[] | undefined;
  source: ModelListSource;
}

interface CachedModelList<T> {
  models: T[];
  fallback: boolean;
}

function modelListCacheKey(
  domain: 'ai' | 'media',
  providerId: string,
  version: string,
  credentials: Record<string, string>,
  scope?: string,
): string {
  // HMAC with a fixed domain-separation key, NOT password storage: this derives
  // an opaque cache-key discriminator from the credential material so a
  // credential change lands on a fresh Redis key. Nothing is ever verified
  // against it, and only 16 hex chars survive into the key.
  const hash = createHmac('sha256', 'postmill:model-list-cache:v1')
    .update(`${credentials.apiKey ?? ''}|${credentials.baseURL ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  // `scope` discriminates listings that vary per call for the same provider —
  // media listModels is per-operation (image/video/audio), so categories sharing
  // a provider must not poison each other's cache entry.
  return `providers:models:${domain}:${providerId}:${version}:${hash}${scope ? `:${scope}` : ''}`;
}

/**
 * Return the provider's model list plus its provenance, using a Redis cache in
 * front of the (potentially live) `fetcher`.
 *
 * - A real/live catalog is cached for 24h as today.
 * - A fallback catalog (tagged by the adapter via `mergeLiveModels` when its
 *   live fetch failed) is cached for only {@link FALLBACK_MODEL_LIST_TTL_SECONDS}
 *   and is stored with `fallback: true`, so a later read still knows the list is
 *   partial.
 * - Empty/undefined results are never cached — the next call retries.
 *
 * Redis failures are best-effort: fall through to the fetcher rather than
 * failing the request. Cache entries written before the provenance marker
 * existed are raw arrays; they may be either a live catalog or a static
 * fallback cached for 24h by the old code, so they are treated as partial.
 * Keeping a stored default is safe, while rejecting one may be this bug.
 */
export async function getOrCacheModelListWithSource<T>(
  domain: 'ai' | 'media',
  providerId: string,
  version: string,
  credentials: Record<string, string>,
  fetcher: () => Promise<T[] | undefined>,
  scope?: string,
): Promise<ModelListResult<T>> {
  const key = modelListCacheKey(domain, providerId, version, credentials, scope);
  try {
    const cached = await ioRedis.get(key);
    if (cached) {
      const parsed = JSON.parse(cached) as T[] | CachedModelList<T>;
      if (Array.isArray(parsed)) {
        // Legacy entry: provenance is unknown, so do not let it reject a
        // stored default (the resolver treats this as a partial catalog).
        return { models: parsed, source: 'fallback' };
      }
      if (parsed && Array.isArray(parsed.models)) {
        return {
          models: parsed.models,
          source: parsed.fallback ? 'fallback' : 'live',
        };
      }
    }
  } catch {}

  const fresh = await fetcher();
  const source = getModelListSource(fresh) ?? 'live';
  if (fresh && fresh.length > 0) {
    const fallback = source === 'fallback';
    const payload: CachedModelList<T> = { models: fresh, fallback };
    try {
      await ioRedis.set(
        key,
        JSON.stringify(payload),
        'EX',
        fallback ? FALLBACK_MODEL_LIST_TTL_SECONDS : MODEL_LIST_TTL_SECONDS,
      );
    } catch {}
  }
  return { models: fresh, source };
}

/**
 * Return the provider's model list, using the cache above. Callers that must
 * distinguish a real catalog from a static fallback use
 * {@link getOrCacheModelListWithSource} instead.
 */
export async function getOrCacheModelList<T>(
  domain: 'ai' | 'media',
  providerId: string,
  version: string,
  credentials: Record<string, string>,
  fetcher: () => Promise<T[] | undefined>,
  scope?: string,
): Promise<T[] | undefined> {
  return (
    await getOrCacheModelListWithSource(
      domain,
      providerId,
      version,
      credentials,
      fetcher,
      scope,
    )
  ).models;
}
