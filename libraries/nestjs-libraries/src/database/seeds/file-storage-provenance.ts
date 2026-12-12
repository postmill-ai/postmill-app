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
  const platformBindings: PrefixBinding[] = [];
  if (platform.provider === 'local') {
    for (const prefix of localPrefixes) {
      platformBindings.push({ prefix, providerId: null });
    }
  } else if (platform.publicUrl) {
    platformBindings.push({ prefix: `${trimSlash(platform.publicUrl)}/`, providerId: null });
  }

  const byOrg = new Map<string, PrefixBinding[]>();
  for (const organizationId of new Set(configs.map((config) => config.organizationId))) {
    const bindings = [...platformBindings];
    const localConfig = configs.find(
      (config) =>
        config.organizationId === organizationId &&
        config.type === StorageProviderType.LOCAL,
    );

    // With a local platform base the org's LOCAL config *is* the platform base,
    // so it must resolve to null (the same backend). With an S3 platform base it
    // is a distinct backend and keeps its id.
    if (platform.provider !== 'local' && localConfig) {
      for (const prefix of localPrefixes) {
        bindings.push({ prefix, providerId: localConfig.id });
      }
    }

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
