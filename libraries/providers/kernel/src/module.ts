import { ProviderManifest, ProviderHealth } from './manifest';
import { ProviderMetadata } from './domains/metadata';
import {
  EncryptionPort,
  LoggerPort,
  RedisPort,
  SafeFetchPort,
  SsrfSafeLookup,
  TelemetryPort,
} from './ports';
import { ProviderVersionRetiredError } from './errors';

export interface ProviderRuntimeContext {
  credentials: Record<string, string>;
  encryption: EncryptionPort;
  fetch: SafeFetchPort;
  /** SSRF-pinned DNS lookup for clients that cannot use SafeFetchPort (S3 SDK). */
  ssrfSafeLookup?: SsrfSafeLookup;
  logger: LoggerPort;
  telemetry: TelemetryPort;
  /** Shared Redis client for cross-replica provider state (optional in tests). */
  redis?: RedisPort;
  orgId?: string;
  /** Domain-specific extras (e.g. full StorageProviderConfig). */
  extras?: Record<string, unknown>;
}

export interface CredentialValidationResult {
  ok: boolean;
  error?: string;
}

export interface ProviderModule<Caps = unknown, Capability = unknown> {
  manifest: ProviderManifest<Caps>;
  metadata?: ProviderMetadata;
  create(ctx: ProviderRuntimeContext): Capability;
  validateCredentials?(
    ctx: ProviderRuntimeContext,
  ): Promise<CredentialValidationResult>;
  /**
   * Optional lifecycle hook invoked by `ProviderResolutionService.invalidate`
   * after a provider config/credential change. Modules that cache constructed
   * clients inside a process-level adapter must drop them here so rotated
   * credentials are released immediately rather than lingering until eviction.
   */
  invalidate?(): void;
  health?: ProviderHealth;
}

/**
 * A fully-resolved provider: the registered module, a ready-to-use capability
 * instance built from it, and the version that was pinned for this resolution.
 * Domain resolution paths return this so services get a usable capability plus
 * the manifest/version metadata in one shot.
 */
export interface ResolvedProvider<C = unknown> {
  module: ProviderModule;
  capability: C;
  version: string;
}

export function tombstone<Caps, Capability>(
  manifest: ProviderManifest<Caps>,
): ProviderModule<Caps, Capability> {
  return {
    manifest,
    create(): Capability {
      throw new ProviderVersionRetiredError({
        domain: manifest.domain,
        providerId: manifest.providerId,
        version: manifest.version,
      });
    },
  };
}
