import { StorageProviderType } from '@prisma/client';
import {
  resolveS3PublicBaseUrl,
  resolveS3StorageEndpoint,
  resolveS3StorageRegion,
} from '@postmill-ai/provider-kernel';

export interface StorageProvenanceConfig {
  id: string;
  organizationId: string;
  type: StorageProviderType;
  publicUrl: string | null;
  bucket: string | null;
  region: string | null;
  endpoint: string | null;
}

export interface StorageProvenancePlatform {
  provider: 'local' | 's3';
  publicUrl?: string;
}

interface PrefixBinding {
  prefix: string;
  providerId: string | null;
  /**
   * Present only for the org's LOCAL config prefixes under an S3 platform base.
   * resolve() continues to treat /uploads paths as platform storage; these
   * bindings exist solely so matchesProvider() recognizes the distinct
   * local-disk backend when the current provenance already points at it.
   */
  matchOnly?: boolean;
}

const trimSlash = (value: string) => value.replace(/\/+$/, '');

// R2 and MediaLocker use bespoke adapters whose persisted references do not
// follow the S3StorageBase public-base contract (R2 falls back to root-relative
// keys, MediaLocker may presign). Every other non-LOCAL type is an S3-family
// adapter that persists resolveS3PublicBaseUrl(...) + '/' + encoded key.
const isS3FamilyConfig = (type: StorageProviderType) =>
  type !== StorageProviderType.LOCAL &&
  type !== StorageProviderType.CLOUDFLARE_R2 &&
  type !== StorageProviderType.MEDIALOCKER;

export interface StorageProvenanceResolver {
  (organizationId: string, path: string): string | null | undefined;
  /**
   * True when `path` still starts with one of `providerId`'s own persisted
   * prefixes. Used to leave a row alone when a nested/longer prefix resolves it
   * to a different owner but the current provider could also have written it.
   */
  matchesProvider(
    organizationId: string,
    path: string,
    providerId: string | null,
  ): boolean;
}

/**
 * Build a `(organizationId, path) => providerId | null | undefined` resolver for
 * the legacy storage-provenance backfill (KAN-1171).
 *
 * The stored path is the one value every move rewrites, so it proves which
 * backend actually holds the bytes now — unlike `metadata.storageProviderId`,
 * which release never updated on move. `null` means the platform base;
 * `undefined` means "no owned prefix matched" and the caller keeps the value it
 * already had.
 */
export function createStorageProvenanceResolver(
  configs: StorageProvenanceConfig[],
  platform: StorageProvenancePlatform,
  frontendUrl: string,
): StorageProvenanceResolver {
  const frontend = trimSlash(frontendUrl);
  // Local adapter paths are `${FRONTEND_URL}/uploads/...`; bare `/uploads/...`
  // is the same adapter when FRONTEND_URL is unset (self-host).
  const localPrefixes = [
    ...(frontend ? [`${frontend}/uploads/`] : []),
    '/uploads/',
  ];

  // Bindings that apply to every org, config or not.
  // Legacy `/uploads` paths are always served by the platform base, even when
  // the deployment's platform base is S3: the local-to-S3 cutover keeps old
  // `/uploads` keys readable through the platform adapter's `legacyPublicUrl`
  // without rewriting rows. An org's LOCAL config row is not that base in S3
  // mode — it is a distinct backend — so it must not capture these paths.
  const platformBindings: PrefixBinding[] = localPrefixes.map((prefix) => ({
    prefix,
    providerId: null,
  }));
  if (platform.provider === 's3' && platform.publicUrl) {
    platformBindings.push({ prefix: `${trimSlash(platform.publicUrl)}/`, providerId: null });
  }

  const byOrg = new Map<string, PrefixBinding[]>();
  for (const organizationId of new Set(configs.map((config) => config.organizationId))) {
    const bindings = [...platformBindings];

    for (const config of configs) {
      if (config.organizationId !== organizationId) {
        continue;
      }
      if (config.type === StorageProviderType.LOCAL) {
        // With an S3 platform base the org's LOCAL config is a distinct
        // local-disk backend, so paths on its own /uploads prefixes must match
        // it in matchesProvider(). resolve() still maps those legacy paths to
        // the platform base. With a local-disk platform base, LOCAL is that
        // base and normalizes to NULL provenance, so no LOCAL binding is added.
        if (platform.provider === 's3') {
          for (const prefix of localPrefixes) {
            bindings.push({
              prefix,
              providerId: config.id,
              matchOnly: true,
            });
          }
        }
        continue;
      }
      if (config.publicUrl) {
        bindings.push({ prefix: `${trimSlash(config.publicUrl)}/`, providerId: config.id });
      } else if (isS3FamilyConfig(config.type) && config.bucket) {
        // Mirror the adapter's persisted public base: resolve the same vendor
        // region/endpoint defaults the provider module applies, then derive
        // path-style `<endpoint>/<encoded bucket>` (or native AWS virtual
        // hosting when no endpoint exists).
        let region: string | undefined;
        let endpoint: string | undefined;
        try {
          region = resolveS3StorageRegion(config.type, config.region ?? undefined);
          endpoint = resolveS3StorageEndpoint(config.type, region, config.endpoint ?? undefined);
        } catch {
          // The adapter rejects this config before it can persist a URL.
        }

        if (config.type !== StorageProviderType.S3 || region) {
          const base = resolveS3PublicBaseUrl({
            type: config.type,
            region: region ?? '',
            bucket: config.bucket,
            endpoint,
          });
          if (base) {
            bindings.push({ prefix: `${trimSlash(base)}/`, providerId: config.id });
          }
        }

        // Pre-v2 adapters persisted virtual-hosted AWS URLs even when a custom
        // endpoint is configured; keep recognizing them as a fallback after the
        // endpoint path-style prefix.
        if (
          (config.type === StorageProviderType.S3 ||
            config.type === StorageProviderType.S3_COMPATIBLE) &&
          config.region
        ) {
          const legacyPrefix = `https://${config.bucket}.s3.${config.region}.amazonaws.com/`;
          if (
            !bindings.some(
              (binding) =>
                binding.prefix === legacyPrefix &&
                binding.providerId === config.id,
            )
          ) {
            bindings.push({ prefix: legacyPrefix, providerId: config.id });
          }
        }
      }
    }

    // Longest prefix wins so a provider URL nested under another one is not
    // shadowed by the shorter platform prefix.
    bindings.sort((a, b) => b.prefix.length - a.prefix.length);
    byOrg.set(organizationId, bindings);
  }

  const resolve = ((organizationId: string, path: string) => {
    if (!path) return undefined;
    const bindings = byOrg.get(organizationId) ?? platformBindings;
    for (const binding of bindings) {
      if (binding.matchOnly) continue;
      if (path.startsWith(binding.prefix)) return binding.providerId;
    }
    return undefined;
  }) as StorageProvenanceResolver;

  resolve.matchesProvider = (organizationId, path, providerId) => {
    if (!path) return false;
    const bindings = byOrg.get(organizationId) ?? platformBindings;
    return bindings.some(
      (binding) =>
        binding.providerId === providerId && path.startsWith(binding.prefix),
    );
  };

  return resolve;
}
