import { StorageProviderType } from '@prisma/client';

export interface StorageProvenanceConfig {
  id: string;
  organizationId: string;
  type: StorageProviderType;
  publicUrl: string | null;
  bucket: string | null;
  region: string | null;
}

export interface StorageProvenancePlatform {
  provider: 'local' | 's3';
  publicUrl?: string;
}

interface PrefixBinding {
  prefix: string;
  providerId: string | null;
}

const trimSlash = (value: string) => value.replace(/\/+$/, '');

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
): (organizationId: string, path: string) => string | null | undefined {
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
      if (config.organizationId !== organizationId || config.type === StorageProviderType.LOCAL) {
        continue;
      }
      if (config.publicUrl) {
        bindings.push({ prefix: `${trimSlash(config.publicUrl)}/`, providerId: config.id });
      } else if (
        config.bucket &&
        config.region &&
        (config.type === StorageProviderType.S3 ||
          config.type === StorageProviderType.S3_COMPATIBLE)
      ) {
        // Default S3 virtual-hosted URL, mirroring getOrgStoragePublicPrefixes.
        bindings.push({
          prefix: `https://${config.bucket}.s3.${config.region}.amazonaws.com/`,
          providerId: config.id,
        });
      }
    }

    // Longest prefix wins so a provider URL nested under another one is not
    // shadowed by the shorter platform prefix.
    bindings.sort((a, b) => b.prefix.length - a.prefix.length);
    byOrg.set(organizationId, bindings);
  }

  return (organizationId, path) => {
    if (!path) return undefined;
    const bindings = byOrg.get(organizationId) ?? platformBindings;
    for (const binding of bindings) {
      if (path.startsWith(binding.prefix)) return binding.providerId;
    }
    return undefined;
  };
}
