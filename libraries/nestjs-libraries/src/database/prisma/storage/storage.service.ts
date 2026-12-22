import { BadRequestException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, StorageProviderType } from '@prisma/client';
import { StorageRepository } from './storage.repository';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { accountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';
import { SubscriptionRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.repository';
import {
  FileRepository,
  mimeFromStoredFile,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { OrgMediaProviderSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { mergeEffectiveLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { getPlatformStorageConfig } from '@postmill-ai/helpers/storage/platform-storage';
import { isSafePublicHttpsUrl } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { isStoragePathWithinPrefixes } from '@postmill-ai/nestjs-libraries/upload/storage-path';
import {
  canonicalizeStoragePrefix,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storagePathForLog,
  storageProviderTypeUsesFlatKey,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';
import { storageProviderTypeToKernelId } from '@postmill-ai/helpers/utils/storage-provider-id';

// Synthetic id presented for the implicit platform LOCAL provider when the org has no
// explicit LOCAL StorageProviderConfig row. It is a UI/selection sentinel only — never
// a real foreign-key value (MediaProviderConfig.storageProviderId = null means LOCAL).
export const VIRTUAL_LOCAL_STORAGE_PROVIDER_ID = '__virtual_local__';
export const MEDIA_QUEUE_ARTIFACT_CAP_BYTES = 512 * 1024 * 1024;

const UNMOUNTED_FOLDER_WRITE =
  'This folder belongs to an unmounted storage provider. Remount it or move the files first.';

type StorageConfigRow = {
  id: string;
  organizationId: string;
  type: StorageProviderType;
  version: string | null;
  name: string;
  credentials: string | null;
  region: string | null;
  bucket: string | null;
  endpoint: string | null;
  publicUrl: string | null;
  mounted: boolean;
  quotaBytes: bigint | null;
  createdAt: Date;
  updatedAt: Date;
};

type StoragePathOwner = {
  prefix: string;
  config: StorageConfigRow | null;
};

/** Unsaved form values used to preflight a connection test (never persisted). */
export type StorageConnectionOverrides = {
  credentials?: Record<string, string>;
  region?: string;
  bucket?: string;
  endpoint?: string;
  publicUrl?: string;
};

/**
 * Everything needed to rebuild an adapter after the owning organization (and its
 * StorageProviderConfig row) has been deleted. `credentials` stays encrypted.
 * A `baseStorage` snapshot rebuilds the deployment's platform/base adapter for
 * `organizationId` instead of using the config fields.
 */
export type StorageObjectSnapshot = {
  organizationId: string;
  baseStorage: boolean;
  type: StorageProviderType;
  version: string;
  credentials: string | null;
  region: string | null;
  bucket: string | null;
  endpoint: string | null;
  publicUrl: string | null;
};

@Injectable()
export class StorageService {
  private readonly _logger = new Logger(StorageService.name);

  constructor(
    private _storageRepository: StorageRepository,
    private _auditService: AuditService,
    private _encryptionService: EncryptionService,
    private _resolution: ProviderResolutionService,
    // layering: sanctioned leaf-read — reading the subscription through
    // SubscriptionService would close a DI cycle (IntegrationService → StorageService →
    // SubscriptionService → IntegrationService, the last edge already forwardRef'd), which
    // crashes Nest at boot. The repository is a pure leaf with no back-edge, so read it directly.
    private _subscriptionRepository: SubscriptionRepository,
    private _fileRepository: FileRepository,
    // Leaf repository (no back-edge to StorageService), used to detach media
    // providers when a storage config goes offline. Routing through
    // OrgMediaProviderSettingsService would close the DI cycle
    // StorageService → OrgMediaProviderSettingsService → StorageService.
    private _mediaProviderSettingsRepository: OrgMediaProviderSettingsRepository,
  ) {}

  // Strip the (encrypted) credential blob from anything returned to a client (#54).
  #sanitize<T extends { credentials?: string | null }>(config: T) {
    if (!config) return config;
    const { credentials, ...rest } = config as any;
    return rest;
  }

  // Recursively coerce BigInt values to Number so service results are safe for
  // JSON serialization without leaking the bigint type into controllers.
  #stripBigInts(obj: any): any {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj === 'bigint') return Number(obj);
    if (Array.isArray(obj)) return obj.map((v) => this.#stripBigInts(v));
    if (typeof obj === 'object') {
      const stripped: any = {};
      for (const [k, v] of Object.entries(obj)) {
        stripped[k] = this.#stripBigInts(v);
      }
      return stripped;
    }
    return obj;
  }

  async #audit(
    action: string,
    orgId: string,
    config: { id?: string; type?: StorageProviderType; name?: string },
    userId?: string
  ) {
    // Persist to DB: no secrets in details (#59, DB-backed audit)
    await this._auditService.create({
      organizationId: orgId,
      userId,
      action: `storage.${action}`,
      entity: 'storage_provider',
      entityId: config.id,
      entityName: config.name,
      details: config.type ? JSON.stringify({ type: config.type }) : undefined,
    });
    // Also log for immediate visibility
    this._logger.log(
      `storage.${action} org=${orgId} user=${userId || 'n/a'} ` +
        `provider=${config.id || 'n/a'} type=${config.type || 'n/a'}`
    );
  }

  async #getOrgScopedConfig(id: string, orgId: string): Promise<StorageConfigRow> {
    const config = await this._storageRepository.findById(orgId, id);
    if (!config || config.organizationId !== orgId) {
      throw new NotFoundException('Storage config not found');
    }
    return config as StorageConfigRow;
  }

  /**
   * Apply the deployment's outbound SSRF policy to tenant-controlled storage
   * endpoints before they are persisted. The S3 SDK does not go through
   * `safeFetch`, so without this a storage admin could point the backend at
   * loopback, link-local, or private services. Connect-time DNS pinning lives
   * in the provider kernel (`ssrfSafeS3RequestOptions`); this save-time gate
   * fails the request before any SDK request is made.
   */
  async #assertSafeStorageUrls(
    type: StorageProviderType,
    endpoint: string | null | undefined,
    publicUrl: string | null | undefined
  ) {
    if (type === StorageProviderType.LOCAL) return;

    const urls: Array<[string, string | null | undefined]> = [
      ['Endpoint', endpoint],
      ['Public URL', publicUrl],
    ];
    for (const [label, value] of urls) {
      if (value === null || value === undefined || !value.trim()) continue;
      if (!(await isSafePublicHttpsUrl(value.trim()))) {
        throw new BadRequestException(
          `${label} must be a public HTTPS URL that does not resolve to a private, loopback, or link-local address`
        );
      }
    }
  }

  #decryptCredentials(config: Pick<StorageConfigRow, 'credentials'>) {
    return config.credentials
      ? (JSON.parse(this._encryptionService.decrypt(config.credentials)) as Record<string, string>)
      : {};
  }

  #buildAdapter(
    config: StorageConfigRow,
    overrides?: StorageConnectionOverrides
  ): IStorageAdapter {
    return this._resolution.resolveStorage(
      storageProviderTypeToKernelId(config.type),
      {
        version: config.version ?? 'v1',
        // The edit form never receives stored secrets, so it only posts the
        // fields the user typed. Merge those over the saved credentials —
        // blank/absent fields keep validating the stored value.
        credentials: {
          ...this.#decryptCredentials(config),
          ...this.#nonBlankCredentials(overrides?.credentials),
        },
        orgId: config.organizationId,
        extras: {
          bucket: this.#overrideValue(overrides?.bucket, config.bucket),
          region: this.#overrideValue(overrides?.region, config.region),
          endpoint: this.#overrideValue(overrides?.endpoint, config.endpoint),
          publicUrl: this.#overrideValue(overrides?.publicUrl, config.publicUrl),
        },
      }
    );
  }

  /** Drop blank values so they fall back to the stored configuration. */
  #nonBlankCredentials(
    credentials?: Record<string, string>
  ): Record<string, string> {
    if (!credentials) return {};
    return Object.fromEntries(
      Object.entries(credentials).filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0
      )
    );
  }

  // Config fields keep their empty value: a cleared field is an intentional
  // edit and Save persists it, so Test must exercise the same value.
  #overrideValue(
    override: string | undefined,
    stored: string | null
  ): string | null {
    return override !== undefined ? override : stored;
  }

  #hasTestOverrides(overrides?: StorageConnectionOverrides): boolean {
    if (!overrides) return false;
    return (
      Object.keys(this.#nonBlankCredentials(overrides.credentials)).length > 0 ||
      [overrides.region, overrides.bucket, overrides.endpoint, overrides.publicUrl].some(
        (value) => value !== undefined
      )
    );
  }

  // Migration-target resolver: a LOCAL target is the logical platform base, not
  // necessarily local disk. With STORAGE_PROVIDER=s3 it represents the
  // tenant-scoped platform S3 backend, so resolve it the same way normal
  // root/unmounted writes do (#KAN-1247). A LOCAL migration *source* keeps its
  // own backend: on an S3 platform it is the LOCAL-provenance local-disk backend
  // and is read through `#buildAdapter` (see `StorageRepository` source
  // selection).
  async #buildMigrationTargetAdapter(
    config: StorageConfigRow
  ): Promise<IStorageAdapter> {
    if (config.type === StorageProviderType.LOCAL) {
      return this.getBaseAdapterForOrg(config.organizationId);
    }
    return this.#buildAdapter(config);
  }


  async getProviderConfigs(orgId: string) {
    const configs = await this._storageRepository.findByOrg(orgId);
    const results = configs.map((c) => this.#sanitize(c));

    if (!configs.some((c) => c.type === StorageProviderType.LOCAL)) {
      results.unshift({
        id: VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
        organizationId: orgId,
        type: StorageProviderType.LOCAL,
        name: 'Local Storage',
        region: null,
        bucket: null,
        endpoint: null,
        publicUrl: null,
        mounted: false,
        quotaBytes: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
    }

    return results;
  }

  getMountedConfigs(orgId: string) {
    return this._storageRepository.findMountedByOrg(orgId);
  }

  async createConfig(
    orgId: string,
    data: {
      type: StorageProviderType;
      name: string;
      credentials?: Record<string, string>;
      region?: string;
      bucket?: string;
      endpoint?: string;
      publicUrl?: string;
      quotaBytes?: bigint;
      version?: string;
    },
    userId?: string
  ) {
    const publicUrl = data.publicUrl?.trim();
    await this.#assertSafeStorageUrls(
      data.type,
      data.endpoint,
      publicUrl
    );

    const encrypted = data.credentials
      ? this._encryptionService.encrypt(JSON.stringify(data.credentials))
      : undefined;

    const fp = this.#computeFingerprint(data.type, data.credentials);
    if (fp) {
      const existing = await this._storageRepository.findByFingerprint(orgId, fp);
      if (existing) {
        throw new HttpException(
          'A storage provider with these credentials is already configured for this organization',
          409
        );
      }
    }

    // Route the pinned version through the lifecycle gate (1.4): a supplied
    // version is validated (deprecated/retired/unknown rejected), and an absent
    // version resolves to latest-active.
    const version = this._resolution.resolveWriteVersion(
      'storage',
      storageProviderTypeToKernelId(data.type),
      data.version
    );

    const created = await this._storageRepository.create({
      organizationId: orgId,
      type: data.type,
      name: data.name,
      credentials: encrypted,
      region: data.region,
      bucket: data.bucket,
      endpoint: data.endpoint,
      publicUrl,
      quotaBytes: data.quotaBytes,
      accountFingerprint: fp,
      version,
    });

    await this.#audit('create', orgId, created, userId);
    return this.#sanitize(created);
  }

  /**
   * Create a storage config, test the connection, and roll back on failure.
   * Returns a DTO-ready (BigInt-stripped, credential-sanitized) shape.
   */
  async createAndTestConfig(
    orgId: string,
    data: {
      type: StorageProviderType;
      name: string;
      credentials?: Record<string, string>;
      region?: string;
      bucket?: string;
      endpoint?: string;
      publicUrl?: string;
      quotaBytes?: bigint;
      version?: string;
    },
    userId?: string
  ) {
    const created = await this.createConfig(orgId, data, userId);

    // Adapter construction can throw synchronously (e.g. R2 without an
    // endpoint — POSTMILL-APP-W). Treat it like a failed test: roll back the
    // persisted row and surface a 400, never a 500 + orphaned config.
    let testResult: { ok: boolean; error?: string };
    try {
      testResult = await this.testConnection(created.id, orgId);
    } catch (err) {
      await this.deleteConfig(created.id, orgId);
      throw new HttpException(
        `Connection test failed: ${(err as Error)?.message || String(err)}`,
        400
      );
    }
    if (!testResult.ok) {
      await this.deleteConfig(created.id, orgId);
      throw new HttpException(
        `Connection test failed: ${testResult.error}`,
        400
      );
    }

    // A proven non-LOCAL config is live immediately: run the standard mount
    // flow (mounted flag + mount-root folder + audit) instead of leaving the
    // customer to discover the Mount button. LOCAL is the always-on base
    // provider and is never mounted. mount() returns the same sanitized,
    // BigInt-stripped shape as below.
    if (created.type !== StorageProviderType.LOCAL) {
      return this.mount(created.id, orgId);
    }

    return this.#stripBigInts(created);
  }

  #computeFingerprint(
    type: StorageProviderType,
    credentials?: Record<string, string>
  ): string | undefined {
    if (!credentials) return undefined;
    // Backblaze B2 keys its credentials on keyId; every other S3-compatible
    // provider (S3, R2, IDrive, Wasabi, DO Spaces, Hetzner, Storj, Scaleway,
    // Vultr, Linode, generic) keys on accessKeyId.
    if (type === 'BACKBLAZE_B2') {
      return credentials.keyId
        ? accountFingerprint(type, credentials.keyId)
        : undefined;
    }
    return credentials.accessKeyId
      ? accountFingerprint(type, credentials.accessKeyId)
      : undefined;
  }

  /**
   * KAN-1432: never pair a stored secret with a destination the editor just
   * changed. MediaLocker's `baseUrl` is a `text` credential and its adapter
   * sends the stored `apiKey` as a bearer token to that URL, so merging a new
   * destination over a stored secret would exfiltrate a secret the API never
   * returns. When any non-secret credential field changes, require the operator
   * to resubmit every stored secret.
   */
  #assertSecretsResubmittedOnReroute(
    type: StorageProviderType,
    stored: Record<string, string>,
    submitted: Record<string, string>
  ) {
    const kernelId = storageProviderTypeToKernelId(type);
    const manifest = this._resolution
      .listManifests('storage')
      .find((m) => m.providerId === kernelId);
    const secretKeys = new Set(
      (manifest?.credentialFields ?? [])
        .filter((f) => f.type === 'password')
        .map((f) => f.key)
    );
    const rerouted = Object.entries(submitted).some(
      ([key, value]) => !secretKeys.has(key) && stored[key] !== value
    );
    if (!rerouted) return;
    if ([...secretKeys].some((key) => stored[key] && !submitted[key])) {
      throw new HttpException(
        'Re-enter the secret credentials when changing where they are sent.',
        400
      );
    }
  }

  /**
   * Test a candidate config that has not been persisted yet, using the config
   * fields the same request would write. Kept separate from testConnection so a
   * rejected edit never touches the stored row's health columns (KAN-1432).
   */
  async #testCandidate(
    config: StorageConfigRow,
    credentials: Record<string, string>,
    extras: Pick<StorageConfigRow, 'region' | 'bucket' | 'endpoint' | 'publicUrl'>
  ): Promise<{ ok: boolean; error?: string }> {
    const candidate: StorageConfigRow = {
      ...config,
      ...extras,
      credentials: this._encryptionService.encrypt(JSON.stringify(credentials)),
    };
    try {
      return await this.#buildAdapter(candidate).testConnection();
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || String(err) };
    }
  }

  async updateConfig(
    id: string,
    orgId: string,
    data: {
      name?: string;
      credentials?: Record<string, string>;
      region?: string;
      bucket?: string;
      endpoint?: string;
      publicUrl?: string;
      quotaBytes?: bigint;
      version?: string;
    },
    userId?: string
  ) {
    const config = await this.#getOrgScopedConfig(id, orgId);

    // KAN-1432: the edit form only submits non-empty credential fields, so an
    // absent or empty field means "keep the stored value". Merge over the
    // decrypted stored blob — replacing the blob with the partial submission
    // wiped the other fields (e.g. a secret-only edit dropped the access key
    // id) and produced a fingerprint for a credential set the row never had.
    let mergedCredentials: Record<string, string> | undefined;
    if (data.credentials !== undefined) {
      const storedCredentials = this.#decryptCredentials(config);
      // Test and Save must agree on blank values: both treat a blank (empty or
      // whitespace-only) credential as "keep stored", so Test can never pass on
      // a value Save would reject or persist as whitespace.
      const submittedCredentials = this.#nonBlankCredentials(data.credentials);
      // A changed non-secret field (e.g. MediaLocker's baseUrl) may redirect
      // the stored secret to a new host, so refuse to reuse it unless it was
      // resubmitted (KAN-1432).
      this.#assertSecretsResubmittedOnReroute(
        config.type,
        storedCredentials,
        submittedCredentials
      );
      mergedCredentials = {
        ...storedCredentials,
        ...submittedCredentials,
      };
    }

    const publicUrl = data.publicUrl?.trim();
    await this.#assertSafeStorageUrls(
      config.type,
      data.endpoint !== undefined ? data.endpoint : config.endpoint,
      publicUrl !== undefined ? publicUrl : config.publicUrl
    );

    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (mergedCredentials) {
      updateData.credentials = this._encryptionService.encrypt(
        JSON.stringify(mergedCredentials)
      );
      // 3.5: recompute the account fingerprint on credential rotation. Only
      // createConfig computed it, so a rotated credential kept the stale
      // fingerprint — blocking re-adding the old account and failing to dedupe
      // the new one. Uses the stored row's type (updateConfig can't change type)
      // and the merged credential set, which is what the row will actually hold.
      updateData.accountFingerprint = this.#computeFingerprint(
        config.type,
        mergedCredentials
      );
      // 3.6(a): rotating to another config's credentials collides on the
      // @@unique([organizationId, accountFingerprint]) index. Pre-check
      // (excluding this row) and map to the same friendly 409 createConfig
      // returns, instead of a raw P2002 → 500.
      if (updateData.accountFingerprint) {
        const clash = await this._storageRepository.findByFingerprint(
          orgId,
          updateData.accountFingerprint
        );
        if (clash && clash.id !== id) {
          throw new HttpException(
            'A storage provider with these credentials is already configured for this organization',
            409
          );
        }
      }
    }
    if (data.region !== undefined) updateData.region = data.region;
    if (data.bucket !== undefined) updateData.bucket = data.bucket;
    if (data.endpoint !== undefined) updateData.endpoint = data.endpoint;
    if (publicUrl !== undefined) updateData.publicUrl = publicUrl;
    if (data.quotaBytes !== undefined) updateData.quotaBytes = data.quotaBytes;
    if (data.version !== undefined) {
      // 3.6(b): route the version through the lifecycle gate. This is an
      // in-place update, so pass the row's existing version as `currentVersion`
      // — a deprecated-pinned config can still be updated in place (only a write
      // that would newly pin a deprecated/retired/preview version is rejected).
      updateData.version = this._resolution.resolveWriteVersion(
        'storage',
        storageProviderTypeToKernelId(config.type),
        data.version,
        config.version ? { currentVersion: config.version } : undefined
      );
    }

    // KAN-1432: verify a credential edit before it replaces the stored blob,
    // mirroring createAndTestConfig's "no save on a failed test". The merged
    // credential set is tested with the config fields this same request would
    // persist, so a combined credential + endpoint edit is exercised exactly as
    // it will be stored. On failure nothing is written: no update, no audit,
    // no health change.
    if (mergedCredentials) {
      const testResult = await this.#testCandidate(config, mergedCredentials, {
        region: data.region !== undefined ? data.region : config.region,
        bucket: data.bucket !== undefined ? data.bucket : config.bucket,
        endpoint: data.endpoint !== undefined ? data.endpoint : config.endpoint,
        publicUrl: publicUrl !== undefined ? publicUrl : config.publicUrl,
      });
      if (!testResult.ok) {
        throw new HttpException(
          `Connection test failed: ${testResult.error}`,
          400
        );
      }
    }

    let updated;
    try {
      updated = await this._storageRepository.update(orgId, id, updateData);
    } catch (err) {
      // Belt-and-suspenders for a TOCTOU race on the fingerprint pre-check.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new HttpException(
          'A storage provider with these credentials is already configured for this organization',
          409
        );
      }
      throw err;
    }
    // 6.5: await the audit write so the row is not dropped on process exit.
    await this.#audit('update', orgId, updated, userId);
    return this.#stripBigInts(this.#sanitize(updated));
  }

  async ensureLocalProvider(orgId: string) {
    const existing = await this._storageRepository.findByOrg(orgId);
    if (existing.some((c) => c.type === StorageProviderType.LOCAL)) return;

    await this._storageRepository.create({
      organizationId: orgId,
      type: StorageProviderType.LOCAL,
      name: 'Local Storage',
    });
  }

  async deleteConfig(id: string, orgId: string, userId?: string) {
    const config = await this.#getOrgScopedConfig(id, orgId);
    if (config.type === StorageProviderType.LOCAL) {
      throw new BadRequestException('Cannot delete the local storage provider.');
    }
    if (config.mounted) {
      throw new BadRequestException(
        'Cannot delete a mounted storage provider. Unmount first.'
      );
    }
    // Deleting the config would cascade-null the provenance on its Files and
    // folders, silently repointing them at platform storage. Require the org to
    // move or delete the objects first.
    const remaining = await this._storageRepository.countFilesByProvider(orgId, id);
    if (remaining > 0) {
      throw new BadRequestException(
        'Cannot delete a storage provider that still holds files. Move or delete them first.'
      );
    }
    const deleted = await this._storageRepository.delete(orgId, id);
    this.#audit('delete', orgId, config, userId);
    return deleted;
  }

  async testConnection(
    id: string,
    orgId: string,
    overrides?: StorageConnectionOverrides
  ): Promise<{ ok: boolean; error?: string }> {
    const config = await this.#getOrgScopedConfig(id, orgId);
    // Adapter construction can throw synchronously on incomplete config
    // (e.g. R2 without an endpoint) — report it as a failed test so the
    // health check records it and callers get ok:false, not a 500.
    let result: { ok: boolean; error?: string };
    try {
      if (overrides?.credentials) {
        this.#assertSecretsResubmittedOnReroute(
          config.type,
          this.#decryptCredentials(config),
          this.#nonBlankCredentials(overrides.credentials)
        );
      }
      result = await this.#buildAdapter(config, overrides).testConnection();
    } catch (err) {
      result = { ok: false, error: (err as Error)?.message || String(err) };
    }
    // Track health (#62) — but only for a test of the saved row. A preflight
    // with unsaved form values must not mark the stored config unhealthy.
    if (!this.#hasTestOverrides(overrides)) {
      await this._storageRepository.updateHealthCheck(orgId, id, result.ok, result.error);
    }
    return result;
  }

  async getAdapter(id: string, orgId: string): Promise<IStorageAdapter> {
    const config = await this.#getOrgScopedConfig(id, orgId);
    return this.#buildAdapter(config);
  }

  #snapshotOfConfig(config: StorageConfigRow): StorageObjectSnapshot {
    return {
      organizationId: config.organizationId,
      baseStorage: false,
      type: config.type,
      version: config.version ?? 'v1',
      credentials: config.credentials,
      region: config.region,
      bucket: config.bucket,
      endpoint: config.endpoint,
      publicUrl: config.publicUrl,
    };
  }

  #snapshotOfBase(orgId: string): StorageObjectSnapshot {
    const platform = getPlatformStorageConfig();
    return {
      organizationId: orgId,
      baseStorage: true,
      type:
        platform.provider === 's3'
          ? StorageProviderType.S3
          : StorageProviderType.LOCAL,
      version: 'v1',
      credentials: null,
      region: null,
      bucket: null,
      endpoint: null,
      publicUrl: null,
    };
  }

  /**
   * Snapshot the adapter that currently owns an org file/folder path. The
   * folder chain is walked exactly like resolveAdapterForFolder so a mount-root
   * provider is captured before erasure deletes both the folder and config rows.
   */
  async snapshotForFolder(
    folderId: string | null | undefined,
    orgId: string
  ): Promise<StorageObjectSnapshot> {
    const { configId } = await this.resolveAdapterForFolderWithConfigId(folderId, orgId);
    if (!configId) return this.#snapshotOfBase(orgId);
    const config = await this._storageRepository.findById(orgId, configId);
    if (!config) {
      throw new NotFoundException('Storage config not found');
    }
    return this.#snapshotOfConfig(config as StorageConfigRow);
  }

  async snapshotForConfig(providerId: string, orgId: string): Promise<StorageObjectSnapshot> {
    const config = await this.#getOrgScopedConfig(providerId, orgId);
    return this.#snapshotOfConfig(config);
  }

  snapshotForBase(orgId: string): StorageObjectSnapshot {
    return this.#snapshotOfBase(orgId);
  }

  /**
   * Remove one object using a previously captured snapshot. Used by the
   * erasure path (before rows are torn down) and by the durable retry sweep
   * (after the org and provider config no longer exist).
   */
  async removeObjectForSnapshot(
    snapshot: StorageObjectSnapshot,
    path: string
  ): Promise<void> {
    const adapter = snapshot.baseStorage
      ? await this.getBaseAdapterForOrg(snapshot.organizationId)
      : this.#buildAdapter({
          id: '__snapshot__',
          organizationId: snapshot.organizationId,
          type: snapshot.type,
          version: snapshot.version,
          name: 'snapshot',
          credentials: snapshot.credentials,
          region: snapshot.region,
          bucket: snapshot.bucket,
          endpoint: snapshot.endpoint,
          publicUrl: snapshot.publicUrl,
          mounted: false,
          quotaBytes: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        });
    await adapter.removeFile(path);
  }

  async getBaseAdapterForOrg(orgId: string, createIfMissing = false): Promise<IStorageAdapter> {
    const platform = getPlatformStorageConfig();
    if (platform.provider === 's3') {
      const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
      return this._resolution.resolveStorage('s3', {
        version: 'v1',
        credentials: {
          accessKeyId: platform.accessKeyId,
          secretAccessKey: platform.secretAccessKey,
        },
        orgId,
        extras: {
          bucket: platform.bucket,
          region: platform.region,
          endpoint: platform.endpoint,
          publicUrl: platform.publicUrl,
          tenantId: orgId,
          legacyPublicUrl: frontendUrl ? `${frontendUrl}/uploads` : undefined,
        },
      });
    }

    return this.getLocalDiskAdapterForOrg(orgId, createIfMissing);
  }

  // Backward-compatible name for callers writing org-owned base-storage objects.
  async getLocalAdapterForOrg(orgId: string, createIfMissing = false): Promise<IStorageAdapter> {
    return this.getBaseAdapterForOrg(orgId, createIfMissing);
  }

  private async getLocalDiskAdapterForOrg(
    orgId: string,
    createIfMissing = false,
  ): Promise<IStorageAdapter> {
    const configs = await this._storageRepository.findByOrg(orgId);
    const local = configs.find(
      (c) => c.type === StorageProviderType.LOCAL
    ) as StorageConfigRow | undefined;

    if (local) {
      return this.#buildAdapter(local);
    }

    if (createIfMissing) {
      await this.ensureLocalProvider(orgId);
      const updated = await this._storageRepository.findByOrg(orgId);
      const created = updated.find(
        (c) => c.type === StorageProviderType.LOCAL
      ) as StorageConfigRow;
      return this.#buildAdapter(created);
    }

    return this.#buildAdapter({
      id: VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
      organizationId: orgId,
      type: StorageProviderType.LOCAL,
      version: 'v1',
      name: 'Local Storage',
      credentials: null,
      region: null,
      bucket: null,
      endpoint: null,
      publicUrl: null,
      mounted: false,
      quotaBytes: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
  }

  /**
   * Resolve the hosted-storage meter for a write.
   *
   * `capBytes` is the effective hosted-storage cap in bytes, or `null` when the
   * org is unmetered: self-host deployments, and writes destined for an
   * entitled BYO provider. `configId` is the destination storage config
   * resolved from the target folder (`null`/omitted for platform/root writes).
   * The hosted meter is waived only for a write that actually lands in an
   * entitled, org-owned BYO provider — never merely because some unrelated
   * provider is mounted.
   *
   * `byoEntitled` is the live plan's BYO-storage entitlement regardless of the
   * write destination. It controls whether provider-backed `File` rows are
   * excluded from the hosted byte count; a lapsed/downgraded org loses that
   * exclusion and all of its live bytes count against the hosted cap.
   */
  async #hostedStorageMeter(
    orgId: string,
    configId?: string | null
  ): Promise<{ capBytes: number | null; byoEntitled: boolean }> {
    // Self-host deployments are fully unlocked.
    if (!billingEnabled()) {
      return { capBytes: null, byoEntitled: false };
    }

    const rawSubscription =
      await this._subscriptionRepository.getSubscriptionByOrganizationId(orgId);
    // Entitlement liveness: a lapsed dunning grace window, a soft-deleted row,
    // or a scheduled end more than a day past `cancelAt` no longer entitles
    // the org. Mirror the billing gates' live-subscription rule so the
    // generation pre-flight refuses at the same boundary as the STORAGE
    // policy: fall back to the STARTER base and drop the paid tier's add-ons,
    // overrides, and BYO-storage entitlement.
    const subscription = isSubscriptionLive(rawSubscription)
      ? rawSubscription
      : null;
    const tier = subscription?.subscriptionTier || 'STARTER';
    const plan = pricing[tier] ?? pricing['STARTER'];
    const byoEntitled = !!plan.byo_storage;

    // A BYO destination is not hosted: its bytes live in the org's own bucket
    // and are bounded by that provider's optional quota instead. The waiver
    // needs an entitled plan *and* a real org-owned non-LOCAL destination —
    // mounting any bucket must not stop platform/root writes being metered.
    if (await this.#isEntitledByoDestination(orgId, configId, byoEntitled)) {
      return { capBytes: null, byoEntitled };
    }

    // Effective cap: plan + add-on extras + super-admin limitOverrides, all
    // merged in one place so the upload path honors overrides too.
    return {
      capBytes:
        mergeEffectiveLimits(plan, subscription).storage_gb *
        1024 *
        1024 *
        1024,
      byoEntitled,
    };
  }

  #hostedQuotaError() {
    return new HttpException(
      'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
      402
    );
  }

  // Pre-flight admission for generation entry points that persist an artifact
  // whose final size is not known yet (media generation). The STORAGE billing
  // policy grants while `used < cap` — i.e. a full org is refused — so check
  // against the one-byte minimum a generated artifact can occupy. The exact
  // artifact size is still enforced by assertWithinQuota at save time.
  async assertStorageHeadroom(orgId: string) {
    return this.assertWithinQuota(orgId, 1);
  }

  /**
   * Enforce the per-org hosted storage quota before a platform write (#57).
   *
   * `configId` is the destination storage config resolved from the target
   * folder (`null`/omitted for platform/root writes). The hosted meter is
   * waived only for a write that actually lands in an entitled, org-owned BYO
   * provider — never merely because some unrelated provider is mounted.
   */
  async assertWithinQuota(
    orgId: string,
    incomingBytes: number,
    configId?: string | null
  ) {
    await this.#assertWithinHostedQuota(orgId, incomingBytes, configId);
  }

  /**
   * Hosted-cap check for moving an existing `File` row to a new backend.
   *
   * A metered row's bytes are already part of the org total; the move removes
   * them from the source backend as it copies them to the destination, so net
   * usage is unchanged. Discounting the row makes the comparison reflect
   * post-move usage — otherwise a file at the cap is refused as if it were a
   * second write (#KAN-1900).
   */
  async assertWithinQuotaForMove(
    orgId: string,
    incomingBytes: number,
    fileId: string,
    configId?: string | null
  ) {
    await this.#assertWithinHostedQuota(orgId, incomingBytes, configId, fileId);
  }

  async #assertWithinHostedQuota(
    orgId: string,
    incomingBytes: number,
    configId?: string | null,
    excludeFileId?: string
  ) {
    const { capBytes, byoEntitled } = await this.#hostedStorageMeter(
      orgId,
      configId
    );
    if (capBytes === null) {
      return;
    }

    const used = excludeFileId
      ? await this._fileRepository.getStorageBytes(orgId, {
          excludeFileId,
          byoEntitled,
        })
      : await this._fileRepository.getStorageBytes(orgId, { byoEntitled });
    if (used + incomingBytes > capBytes) {
      throw this.#hostedQuotaError();
    }
  }

  /**
   * Pre-flight admission for a paid call whose artifact will be persisted
   * after the provider runs: refuse when the destination has no hosted-storage
   * headroom left. `configId` is the destination storage config resolved from
   * the target folder or media-provider binding (`null`/omitted for platform
   * writes). An entitled BYO destination is not hosted, so it passes even when
   * the hosted meter is full.
   */
  async assertHostedStorageHeadroom(
    orgId: string,
    configId?: string | null
  ): Promise<void> {
    const { capBytes, byoEntitled } = await this.#hostedStorageMeter(
      orgId,
      configId
    );
    if (capBytes === null) {
      return;
    }

    const used = await this._fileRepository.getStorageBytes(orgId, {
      byoEntitled,
    });
    if (used >= capBytes) {
      throw this.#hostedQuotaError();
    }
  }

  /**
   * Quota-check and media insert as one per-org critical section.
   *
   * `assertWithinQuota` alone is check-then-insert: concurrent uploads each
   * read the same committed usage, all pass, and the org ends up over its cap.
   * This takes a Postgres advisory lock keyed on the org (see
   * `FileRepository.withOrgQuotaLock`) and re-reads usage inside it; `write`
   * must insert through the supplied transaction client so the lock is held
   * until the row is committed. Unmetered orgs skip the lock entirely.
   */
  async withHostedStorageQuota<T>(
    orgId: string,
    incomingBytes: number,
    write: (tx?: Prisma.TransactionClient) => Promise<T>,
    configId?: string | null
  ): Promise<T> {
    const { capBytes, byoEntitled } = await this.#hostedStorageMeter(
      orgId,
      configId
    );
    if (capBytes === null) {
      return write();
    }

    return this._fileRepository.withOrgQuotaLock(orgId, async (tx) => {
      const used = await this._fileRepository.getStorageBytes(orgId, tx, {
        byoEntitled,
      });
      if (used + incomingBytes > capBytes) {
        throw this.#hostedQuotaError();
      }
      return write(tx);
    });
  }

  /**
   * Take the per-org hosted-storage quota lock inside a caller-owned
   * transaction. Callers that stage bytes before opening their row-insert
   * transaction (organization import) lock at the start of that transaction so
   * their lock order matches `withHostedStorageQuota`: quota lock first, then
   * any row/FK locks their writes need. Unmetered orgs skip the lock entirely.
   */
  async lockHostedStorageQuotaInTransaction(
    tx: Prisma.TransactionClient,
    orgId: string,
    configId?: string | null
  ): Promise<void> {
    const { capBytes } = await this.#hostedStorageMeter(orgId, configId);
    if (capBytes === null) {
      return;
    }
    await this._fileRepository.lockOrgQuota(tx, orgId);
  }

  /**
   * Re-run the authoritative hosted-storage quota check inside a caller-owned
   * transaction. Re-acquires the same per-org advisory lock (re-entrant when
   * the caller already locked at transaction start) and reads usage through
   * `tx`, so callers that stage bytes outside the DB transaction cannot commit
   * their File rows over the cap.
   */
  async assertHostedStorageQuotaInTransaction(
    tx: Prisma.TransactionClient,
    orgId: string,
    incomingBytes: number,
    configId?: string | null
  ): Promise<void> {
    const { capBytes, byoEntitled } = await this.#hostedStorageMeter(
      orgId,
      configId
    );
    if (capBytes === null) {
      return;
    }
    await this._fileRepository.lockOrgQuota(tx, orgId);
    const used = await this._fileRepository.getStorageBytes(orgId, tx, {
      byoEntitled,
    });
    if (used + incomingBytes > capBytes) {
      throw this.#hostedQuotaError();
    }
  }

  async withMediaQueueArtifactCapacity<T>(
    orgId: string,
    incomingBytes: number,
    write: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    const { capBytes } = await this.#hostedStorageMeter(orgId);
    if (capBytes !== null && capBytes <= 0) {
      throw this.#hostedQuotaError();
    }
    return this._fileRepository.withOrgQuotaLock(orgId, async (tx) => {
      const used = await this._fileRepository.getMediaQueueArtifactBytes(orgId, tx);
      if (used + incomingBytes > MEDIA_QUEUE_ARTIFACT_CAP_BYTES) {
        throw this.#hostedQuotaError();
      }
      return write(tx);
    });
  }

  /**
   * Non-throwing sibling of `assertWithinQuota` for callers deciding whether
   * billable work is worth starting: a generated image whose import can only
   * be refused wastes the provider spend.
   *
   * `incomingBytes` is the artifact size the caller means to store; it must be
   * a positive estimate, never zero. A zero-byte probe (`used + 0 > cap`) is
   * false even at the exact cap, so it would admit a generation whose artifact
   * can never be kept. Callers that do not know the exact size pass their
   * smallest plausible artifact; the near-cap band below that floor is refused
   * here, before any provider is billed. Save-time `assertWithinQuota` remains
   * authoritative for the real bytes.
   *
   * Self-host and BYO-entitled mounts have no hosted meter and always report
   * headroom. An unexpected meter failure fails open — quota enforcement is
   * still authoritative at save time, and a pre-flight must not become a new
   * availability dependency.
   */
  async hasHostedStorageHeadroom(
    orgId: string,
    incomingBytes = 1
  ): Promise<boolean> {
    // One byte, not zero: the exact-cap boundary must report "no headroom".
    const probeBytes = Math.max(1, Math.floor(incomingBytes));
    try {
      await this.assertWithinQuota(orgId, probeBytes);
      return true;
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === 402) {
        return false;
      }
      this._logger.warn(
        `Storage headroom check failed for org ${orgId}; continuing without a pre-flight refusal (${err instanceof Error ? err.message : String(err)}).`
      );
      return true;
    }
  }

  /**
   * True when `configId` identifies a non-LOCAL storage config owned by
   * `orgId` and the plan entitles the org to BYO storage. Any write routed
   * through that config lands in the org's own bucket, not hosted storage.
   */
  async #isEntitledByoDestination(
    orgId: string,
    configId: string | null | undefined,
    byoEntitled: boolean
  ): Promise<boolean> {
    if (!byoEntitled || !configId) return false;
    const config = (await this._storageRepository.findById(
      orgId,
      configId,
    )) as StorageConfigRow | undefined;
    return (
      !!config &&
      config.organizationId === orgId &&
      config.type !== StorageProviderType.LOCAL
    );
  }

  // Platform-hosted storage has no config id and keeps the hosted quota in both
  // local and S3 modes. BYO providers use their own optional quota instead.
  async assertWithinProviderQuota(
    adapter: IStorageAdapter,
    orgId: string,
    incomingBytes: number,
    configId?: string | null,
    options?: { excludeFileId?: string }
  ) {
    if (!configId || adapter.type === StorageProviderType.LOCAL) {
      // LOCAL (and root/platform) writes are hosted writes: always metered.
      const hostedConfigId =
        adapter.type === StorageProviderType.LOCAL ? null : configId;
      return options?.excludeFileId
        ? hostedConfigId
          ? this.assertWithinQuotaForMove(
              orgId,
              incomingBytes,
              options.excludeFileId,
              hostedConfigId
            )
          : this.assertWithinQuotaForMove(
              orgId,
              incomingBytes,
              options.excludeFileId
            )
        : this.assertWithinQuota(orgId, incomingBytes, hostedConfigId);
    }

    const config = (await this._storageRepository.findById(
      orgId,
      configId,
    )) as StorageConfigRow | undefined;

    if (!config || !config.quotaBytes) return;

    let usage: bigint | null = null;
    try {
      usage = await adapter.getUsageBytes();
    } catch {
      usage = null;
    }
    if (usage === null) return;

    if (usage + BigInt(Math.max(0, Math.floor(incomingBytes))) > config.quotaBytes) {
      throw new HttpException(
        'Storage quota exceeded for this provider. Free up space or increase your quota.',
        413
      );
    }
  }

  async getMigrationPreview(
    sourceId: string,
    orgId: string
  ): Promise<{ count: number; totalBytes: number }> {
    const source = await this.#getOrgScopedConfig(sourceId, orgId);
    const { count, totalBytes } = await this._storageRepository.countSourceMedia(
      orgId,
      source
    );
    return { count, totalBytes: Number(totalBytes) };
  }

  // Batched, verify-before-delete cross-provider migration (#48–#52).
  async migrate(
    sourceId: string,
    targetId: string,
    orgId: string,
    cursor?: string,
    limit = 25
  ): Promise<{
    migrated: number;
    failed: number;
    errors: string[];
    nextCursor?: string;
    done: boolean;
  }> {
    if (sourceId === targetId) {
      throw new BadRequestException('Source and target providers must be different.');
    }

    const source = await this.#getOrgScopedConfig(sourceId, orgId);
    const target = await this.#getOrgScopedConfig(targetId, orgId);

    const sourceAdapter = this.#buildAdapter(source);
    const targetAdapter = await this.#buildMigrationTargetAdapter(target);
    // Platform base (LOCAL target) has no config id, so its quota check must
    // use the hosted cap rather than the LOCAL row's (unset) BYO quota.
    const targetQuotaConfigId =
      target.type === StorageProviderType.LOCAL ? null : target.id;

    // Where migrated files land in the folder tree (#52), and the provenance to
    // stamp on each moved File row (null = platform base). A LOCAL target is the
    // platform base when local disk is the platform, so normalize it the same way
    // writes do.
    let targetFolderId: string | null = null;
    const targetStorageProviderId = await this.normalizeStorageProviderId(
      orgId,
      target.type === StorageProviderType.LOCAL ? null : targetId
    );
    if (target.type !== StorageProviderType.LOCAL) {
      const existing = await this._storageRepository.findMountFolder(
        orgId,
        targetId
      );
      targetFolderId =
        existing?.id ||
        (await this._storageRepository.createMountFolder(
          orgId,
          targetId,
          target.name
        )).id;
    }

    const page = await this._storageRepository.findSourceMediaPage(
      orgId,
      source,
      cursor,
      limit
    );

    let migrated = 0;
    let failed = 0;
    const errors: string[] = [];
    let lastId: string | undefined;

    for (const media of page) {
      lastId = media.id;
      let newPath: string | undefined;
      let wroteTarget = false;
      // True once the destination is either confirmed tracked by the row, or
      // its tracking state could not be read and must be preserved for
      // reconciliation. Prevents deleting a committed destination object.
      let preserveTarget = false;
      try {
        const buffer = await sourceAdapter.readFile(media.path);

        // Enforce the destination's applicable quota (BYO config quota or the
        // hosted cap for Postmill Storage) before writing. The rejection is
        // per-file, so over-quota objects stay on the source while the rest of
        // the batch can still migrate.
        await this.assertWithinProviderQuota(
          targetAdapter,
          orgId,
          buffer.length,
          targetQuotaConfigId,
          { excludeFileId: media.id }
        );

        // `media.type` is a category ('document'), not a MIME. Carry the stored
        // MIME or the extension so text documents survive the move to S3.
        newPath = await targetAdapter.writeBuffer(
          buffer,
          mimeFromStoredFile(media)
        );
        wroteTarget = true;

        // Verify the target object is complete before destroying the source (#51).
        const written = await targetAdapter.readFile(newPath);
        if (written.length !== buffer.length) {
          throw new Error('Target verification failed (size mismatch)');
        }

        const poster = generatedPosterUrlFromMetadata(media.metadata);
        const originalTiffPath = originalTiffPathFromMetadata(media.metadata);
        const secondaryPaths = [
          ...new Set(
            [media.thumbnail, poster, originalTiffPath].filter(
              (path): path is string => typeof path === 'string' && !!path
            )
          ),
        ].filter((path) => path !== media.path && path !== newPath);
        let identityOptions: StoredStorageIdentityOptions | undefined;
        if (secondaryPaths.length) {
          let secondaryOwners = new Map<string, string | null>();
          let unresolvedIdentity = false;
          if (typeof this.resolveStorageConfigIdsForPaths === 'function') {
            try {
              secondaryOwners = await this.resolveStorageConfigIdsForPaths(
                orgId,
                secondaryPaths
              );
            } catch (err) {
              unresolvedIdentity = true;
              this._logger.warn(
                `Storage migration: could not resolve secondary storage owners for media ${media.id}; persisting the unresolved guard: ${(err as Error).message}`
              );
            }
          }
          const ownerIds = [
            ...new Set(
              [
                targetStorageProviderId,
                media.storageProviderId,
                ...secondaryPaths.map((path) =>
                  secondaryOwners.has(path)
                    ? secondaryOwners.get(path) ?? null
                    : media.storageProviderId
                ),
              ].filter((id): id is string => typeof id === 'string' && !!id)
            ),
          ];
          let identityMetadata = new Map<string, StorageConfigIdentityMetadata>();
          if (
            !unresolvedIdentity &&
            ownerIds.length &&
            typeof this.getStorageIdentityMetadataForConfigs === 'function'
          ) {
            try {
              identityMetadata =
                await this.getStorageIdentityMetadataForConfigs(
                  orgId,
                  ownerIds
                );
            } catch (err) {
              unresolvedIdentity = true;
              this._logger.warn(
                `Storage migration: could not resolve storage identity metadata for media ${media.id}; persisting the unresolved guard: ${(err as Error).message}`
              );
            }
            if (
              !unresolvedIdentity &&
              ownerIds.some((id) => !identityMetadata.has(id))
            ) {
              unresolvedIdentity = true;
              this._logger.warn(
                `Storage migration: storage identity metadata is missing for media ${media.id}; persisting the unresolved guard`
              );
            }
          }
          if (unresolvedIdentity) {
            identityOptions = { unresolved: true };
          } else {
            const makeIdentityOptions = (
              providerId: string | null | undefined
            ): StoredStorageObjectIdentityOptions => {
              const resolvedProviderId = providerId ?? null;
              const config = resolvedProviderId
                ? identityMetadata.get(resolvedProviderId) ?? null
                : null;
              return {
                storageProviderId: resolvedProviderId,
                storageConfig: config,
                flatKey: resolvedProviderId
                  ? storageProviderTypeUsesFlatKey(
                      config?.type,
                      resolvedProviderId
                    )
                  : false,
              };
            };
            const objectOptions = new Map<
              string,
              StoredStorageObjectIdentityOptions
            >();
            objectOptions.set(
              newPath,
              makeIdentityOptions(targetStorageProviderId)
            );
            for (const path of secondaryPaths) {
              objectOptions.set(
                path,
                makeIdentityOptions(
                  secondaryOwners.has(path)
                    ? secondaryOwners.get(path) ?? null
                    : media.storageProviderId
                )
              );
            }
            let storagePrefixes: string[] | undefined;
            if (typeof this.getOrgStoragePublicPrefixes === 'function') {
              try {
                const prefixes = await this.getOrgStoragePublicPrefixes(orgId);
                if (Array.isArray(prefixes)) storagePrefixes = prefixes;
              } catch (err) {
                this._logger.warn(
                  `Storage migration: could not resolve storage prefixes for media ${media.id}; external secondary URLs may remain keyed: ${(err as Error).message}`
                );
              }
            }
            identityOptions = {
              ...makeIdentityOptions(targetStorageProviderId),
              objectOptions,
              ...(storagePrefixes ? { storagePrefixes } : {}),
            };
          }
        }
        try {
          if (identityOptions) {
            await this._storageRepository.updateMediaLocation(
              orgId,
              media.id,
              newPath,
              targetFolderId,
              targetStorageProviderId,
              identityOptions
            );
          } else {
            await this._storageRepository.updateMediaLocation(
              orgId,
              media.id,
              newPath,
              targetFolderId,
              targetStorageProviderId
            );
          }
        } catch (repointErr) {
          // The update may have committed before its response was lost. Reread
          // the row before treating the destination as untracked; delete only
          // when a fresh read proves the row still points elsewhere, and
          // preserve the object when the read fails (KAN-2563).
          let fresh: { path: string } | null | undefined;
          try {
            fresh = await this._storageRepository.findMediaLocation(
              orgId,
              media.id
            );
          } catch (readErr) {
            preserveTarget = true;
            this._logger.warn(
              `Storage migration: repoint for media ${media.id} failed and its current path could not be reread; preserving destination ${newPath} for reconciliation: ${(readErr as Error).message}`
            );
            throw repointErr;
          }
          if (fresh?.path === newPath) {
            preserveTarget = true;
            this._logger.warn(
              `Storage migration: repoint for media ${media.id} reported an error but the row already references ${newPath}; treating the move as committed`
            );
          } else {
            throw repointErr;
          }
        }
      } catch (err: any) {
        // Only remove a destination that a fresh read proved untracked. A
        // repoint that committed despite throwing, or whose state is unknown,
        // keeps the destination object (KAN-2563).
        if (wroteTarget && newPath && !preserveTarget) {
          try {
            await targetAdapter.removeFile(newPath);
          } catch (cleanupErr) {
            this._logger.warn(
              `Storage migration: could not remove untracked target object ${newPath} for media ${media.id}: ${(cleanupErr as Error).message}`
            );
          }
        }
        failed++;
        errors.push(`${media.name || media.id}: ${err.message}`);
        continue;
      }

      // The row now points at newPath. Another File row (in this org or another
      // tenant sharing the bucket) may share the source object through its
      // path, thumbnail, poster, or an equivalent storage identity alias.
      // Resolve the source object's concrete provider and bucket metadata
      // before running the global guard so its flat-key identity matches the
      // v5 identity persisted on rows in any organization. Never remove bytes
      // that are still referenced; fail closed if metadata or the guard cannot
      // be resolved. A source-delete failure is post-commit and warn-only: the
      // move itself already succeeded.
      let sourceStillReferenced = true;
      try {
        const sourceIsPlatformLocal =
          source.type === StorageProviderType.LOCAL &&
          getPlatformStorageConfig().provider !== 's3';
        const sourceStorageProviderId =
          media.storageProviderId ??
          (sourceIsPlatformLocal ? null : source.id);
        let sourceConfigMetadata: StorageConfigIdentityMetadata | null = null;
        if (sourceStorageProviderId) {
          const metadataByConfig =
            await this.getStorageIdentityMetadataForConfigs(orgId, [
              sourceStorageProviderId,
            ]);
          sourceConfigMetadata =
            metadataByConfig instanceof Map
              ? metadataByConfig.get(sourceStorageProviderId) ?? null
              : null;
          if (!sourceConfigMetadata) {
            throw new Error(
              `storage config metadata unavailable for config ${sourceStorageProviderId}`
            );
          }
        }
        const pathIdentities = new Map<
          string,
          {
            flatKey: boolean;
            storageProviderId: string | null;
            storageConfig: StorageConfigIdentityMetadata | null;
          }
        >([
          [
            media.path,
            {
              flatKey: sourceStorageProviderId
                ? storageProviderTypeUsesFlatKey(
                    sourceConfigMetadata?.type,
                    sourceStorageProviderId
                  )
                : false,
              storageProviderId: sourceStorageProviderId,
              storageConfig: sourceConfigMetadata,
            },
          ],
        ]);
        const references =
          await this._fileRepository.findReferencedStoragePaths(
            orgId,
            media.id,
            [media.path],
            { pathIdentities }
          );
        sourceStillReferenced =
          references.guard !== null ||
          references.referencedPaths.has(media.path);
      } catch (err) {
        this._logger.warn(
          `Storage migration: could not check storage references for media ${media.id}; keeping source object ${storagePathForLog(media.path)}: ${(err as Error).message}`
        );
      }
      if (!sourceStillReferenced) {
        try {
          await sourceAdapter.removeFile(media.path);
        } catch (err) {
          this._logger.warn(
            `Storage migration: repointed media ${media.id} but could not remove source object ${storagePathForLog(media.path)}: ${(err as Error).message}`
          );
        }
      }
      migrated++;
    }

    const done = page.length < limit;
    // 6.5: await the audit write so the row is not dropped on process exit.
    await this.#audit('migrate', orgId, source);
    return {
      migrated,
      failed,
      errors,
      nextCursor: done ? undefined : lastId,
      done,
    };
  }

  /**
   * Validate that a client-supplied `storageProviderId` may be written onto a
   * FileFolder. Only an org-owned, mounted config may become a mount root:
   * mount() is the audited flow that creates them, and an unmounted config's
   * bucket must not receive uploads through a hand-made folder binding. A
   * foreign id is a 404 (never echo another org's config).
   */
  async assertFolderProviderBinding(id: string, orgId: string) {
    const config = await this.#getOrgScopedConfig(id, orgId);
    if (!config.mounted) {
      throw new BadRequestException(
        'Cannot bind a folder to a storage provider that is not mounted. Mount it first.'
      );
    }
    return config;
  }

  async mount(id: string, orgId: string) {
    const config = await this.#getOrgScopedConfig(id, orgId);

    // LOCAL is the platform base, not a BYO provider: it is never mounted.
    // Refusing here mirrors unmount() and keeps a LOCAL-bound mount root from
    // being created (KAN-1442).
    if (config.type === StorageProviderType.LOCAL) {
      throw new BadRequestException('Cannot mount the local storage provider.');
    }

    await this._storageRepository.update(orgId, id, { mounted: true });

    // Reuse the existing root folder if this provider was mounted before (#55).
    const existing = await this._storageRepository.findMountFolder(orgId, id);
    if (!existing) {
      const folderName = config.name || config.type.toLowerCase();
      await this._storageRepository.createMountFolder(orgId, id, folderName);
    }

    const updated = await this.#getOrgScopedConfig(id, orgId);
    this.#audit('mount', orgId, updated);
    return this.#stripBigInts(this.#sanitize(updated));
  }

  async unmount(id: string, orgId: string) {
    const config = await this.#getOrgScopedConfig(id, orgId);
    if (config.type === StorageProviderType.LOCAL) {
      throw new BadRequestException('Cannot unmount the local storage provider.');
    }

    // Delete the auto-created root folder when empty. A non-empty root stays
    // attached so files keep resolving to this provider's backend; the config
    // itself is never deleted while it still holds files (see deleteConfig).
    await this._storageRepository.removeEmptyMountFolders(orgId, id);

    // A media provider bound to this config must not keep writing generated
    // media into a bucket the org just detached. Drop the binding (and its
    // storage root) so the next generation lands on the org's base storage.
    const cleared = await this._mediaProviderSettingsRepository.clearStorageBindings(orgId, id);
    if (cleared.count > 0) {
      this._logger.log(
        `storage.unmount org=${orgId} cleared ${cleared.count} media provider binding(s)`
      );
    }

    const updated = await this._storageRepository.update(orgId, id, { mounted: false });
    this.#audit('unmount', orgId, updated);
    return this.#stripBigInts(this.#sanitize(updated));
  }

  async getUsage(orgId: string): Promise<{
    totalBytes: bigint;
    quotaBytes: bigint;
    providers: Array<{ id: string; name: string; usageBytes: bigint | null }>;
  }> {
    const configs = await this._storageRepository.findByOrg(orgId);
    let totalBytes = BigInt(0);
    const providerUsage: Array<{
      id: string;
      name: string;
      usageBytes: bigint | null;
    }> = [];

    const platformS3 = getPlatformStorageConfig().provider === 's3';
    if (platformS3) {
      const localCard = configs.find((c) => c.type === StorageProviderType.LOCAL);
      let usage: bigint | null = null;
      try {
        usage = await (await this.getBaseAdapterForOrg(orgId)).getUsageBytes();
      } catch {
        usage = null;
      }
      providerUsage.push({
        id: localCard?.id || VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
        name: 'Postmill Storage',
        usageBytes: usage,
      });
      if (usage !== null) totalBytes += usage;
    }

    for (const config of configs) {
      if (platformS3 && config.type === StorageProviderType.LOCAL) continue;
      let usage: bigint | null = null;
      try {
        usage = await this.#buildAdapter(config as StorageConfigRow).getUsageBytes();
      } catch {
        usage = null;
      }
      providerUsage.push({ id: config.id, name: config.name, usageBytes: usage });
      if (usage !== null) {
        totalBytes += usage;
      }
    }

    const quotaBytes = await this._storageRepository.getOrgQuota(orgId);

    return {
      totalBytes,
      quotaBytes,
      providers: providerUsage,
    };
  }

  async setOrgQuota(orgId: string, quotaBytes: bigint): Promise<void> {
    await this._storageRepository.setOrgQuota(orgId, quotaBytes);
  }

  async getQuotaStatus(orgId: string): Promise<{
    usedBytes: bigint;
    quotaBytes: bigint;
    percentUsed: number;
    warning: boolean;
  }> {
    const usedBytes = await this._storageRepository.getStorageUsedByOrg(orgId);
    const quotaBytes = await this._storageRepository.getOrgQuota(orgId);
    const percentUsed =
      quotaBytes > BigInt(0)
        ? Number((usedBytes * BigInt(100)) / quotaBytes)
        : 0;
    return {
      usedBytes,
      quotaBytes,
      percentUsed,
      warning: percentUsed >= 80,
    };
  }

  async getUsageBreakdown(orgId: string): Promise<{
    byFolder: Array<{ folderId: string; folderName: string; totalBytes: bigint }>;
    byProvider: Array<{ providerId: string; providerName: string; totalBytes: bigint }>;
  }> {
    const byFolder = await this._storageRepository.getUsageByFolder(orgId);
    const byProvider = await this._storageRepository.getUsageByProvider(orgId);
    return { byFolder, byProvider };
  }

  // DTO-ready variants that strip BigInt values before crossing the HTTP boundary.
  async getUsageDto(orgId: string) {
    const usage = await this.getUsage(orgId);
    return {
      totalBytes: Number(usage.totalBytes),
      quotaBytes: Number(usage.quotaBytes),
      providers: usage.providers.map((p) => ({
        ...p,
        usageBytes: p.usageBytes !== null ? Number(p.usageBytes) : null,
      })),
    };
  }

  async getQuotaStatusDto(orgId: string) {
    const status = await this.getQuotaStatus(orgId);
    return {
      usedBytes: Number(status.usedBytes),
      quotaBytes: Number(status.quotaBytes),
      percentUsed: status.percentUsed,
      warning: status.warning,
    };
  }

  async getUsageBreakdownDto(orgId: string) {
    const breakdown = await this.getUsageBreakdown(orgId);
    return {
      byFolder: breakdown.byFolder.map((f) => ({
        ...f,
        totalBytes: Number(f.totalBytes),
      })),
      byProvider: breakdown.byProvider.map((p) => ({
        ...p,
        totalBytes: Number(p.totalBytes),
      })),
    };
  }

  /**
   * Canonical form of a configured storage URL prefix: trim surrounding
   * whitespace, lowercase the URL origin, normalize repeated/trailing slashes
   * and ensure a directory-boundary trailing slash. Client paths are compared
   * after WHATWG normalization (canonicalStoragePath), so uncanonicalized
   * configured spellings (uppercase hosts, trailing whitespace) would never
   * match them.
   */
  #storagePrefix(rawUrl: string | null | undefined): string | null {
    return canonicalizeStoragePrefix(rawUrl);
  }

  /**
   * Map every public URL prefix an org's storage objects may use to the
   * provider that owns it. A `null` config means the platform base adapter
   * (platform S3, or local disk under FRONTEND_URL/uploads).
   *
   * Platform storage is tenant-partitioned (`<publicUrl>/<orgId>/...`), so the
   * shared platform base must be scoped to this org's directory here — a bare
   * `/uploads/` prefix would accept every other tenant's object URLs. Org-owned
   * provider configs stay as configured; their public URL is already scoped to
   * the org.
   */
  private async getOrgStoragePathOwners(
    orgId: string
  ): Promise<StoragePathOwner[]> {
    const owners: StoragePathOwner[] = [];
    const addOwner = (
      rawPrefix: string | null | undefined,
      config: StorageConfigRow | null
    ) => {
      const prefix = this.#storagePrefix(rawPrefix);
      if (prefix) owners.push({ prefix, config });
    };

    addOwner(`/uploads/${orgId}/`, null);
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    if (frontendUrl) {
      addOwner(`${frontendUrl}/uploads/${orgId}/`, null);
    }

    const platform = getPlatformStorageConfig();
    if (platform.provider === 's3') {
      addOwner(
        `${platform.publicUrl.replace(/\/+$/, '')}/${orgId}/`,
        null
      );
    } else if (process.env.S3_PUBLIC_URL) {
      addOwner(
        `${process.env.S3_PUBLIC_URL.replace(/\/+$/, '')}/${orgId}/`,
        null
      );
    }

    const configs = await this._storageRepository.findByOrg(orgId);
    for (const config of configs) {
      // LOCAL config rows write beneath the frontend uploads prefix already
      // added above; their publicUrl (when set) is not a storage key root.
      if (config.type === StorageProviderType.LOCAL) continue;

      if (config.publicUrl) {
        addOwner(config.publicUrl, config as StorageConfigRow);
        continue;
      }
      if (
        // R2/MediaLocker have no derivable public base: without a Public URL
        // their getFileUrl returns a relative path (R2) or an async presigned
        // GET (MediaLocker). Legacy rows may still lack one, so never invoke
        // it here — their persisted prefixes remain publicUrl-only.
        config.type === StorageProviderType.CLOUDFLARE_R2 ||
        config.type === StorageProviderType.MEDIALOCKER
      ) {
        continue;
      }
      // No Public URL/CDN configured: ask the resolved adapter for the base it
      // actually persists. This keeps the accepted prefix in lockstep with
      // getFileUrl (custom endpoints use path-style `<endpoint>/<bucket>`, only
      // native AWS falls back to the virtual-hosted amazonaws.com URL).
      try {
        const prefix = this.#buildAdapter(config).getFileUrl('');
        if (/^https?:\/\//i.test(prefix)) {
          addOwner(prefix, config as StorageConfigRow);
        }
      } catch {
        // A config that cannot derive a public reference never persists one.
      }
    }

    return owners;
  }

  /**
   * Return the set of public URL prefixes that storage objects for this org may
   * have. Used by /files/save-media and /files/bulk/save to validate that a
   * client-supplied path actually belongs to the org's storage.
   */
  async getOrgStoragePublicPrefixes(orgId: string): Promise<string[]> {
    const owners = await this.getOrgStoragePathOwners(orgId);
    return [...new Set(owners.map((owner) => owner.prefix))];
  }

  /**
   * True when a client-supplied path points at an object inside this org's
   * storage namespace. Paths outside it must never be read, re-saved or
   * deleted (cross-tenant data destruction guard).
   */
  async isOrgStoragePath(orgId: string, filePath: string): Promise<boolean> {
    const prefixes = await this.getOrgStoragePublicPrefixes(orgId);
    return isStoragePathWithinPrefixes(filePath, prefixes);
  }

  /**
   * Resolve the provider that owns a stored object by matching its path/URL
   * against the org's storage prefixes. Unlike `resolveAdapterForFolder`, this
   * follows the object's location, not the folder it is being filed into, so a
   * save can read the bytes before copying them to a folder on another provider.
   * Returns null for a path outside every org-owned prefix.
   */
  #matchStoragePathOwner(
    owners: readonly StoragePathOwner[],
    filePath: string
  ): StoragePathOwner | undefined {
    return owners
      .filter((owner) =>
        isStoragePathWithinPrefixes(filePath, [owner.prefix])
      )
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  }

  /**
   * Resolve the owning provider config id for each stored object path against
   * the org's storage prefixes. Only paths that match an org-owned prefix are
   * present in the returned map; `null` means the platform base adapter.
   * Unmatched paths (bare keys or provider URLs without a derivable public
   * prefix) are omitted so callers can fall back to the File row's recorded
   * provenance.
   *
   * Used after cross-provider moves, where a row's primary path may live on the
   * destination provider while its thumbnail or generated poster still resides
   * on the source provider.
   */
  async resolveStorageConfigIdsForPaths(
    orgId: string,
    filePaths: readonly string[]
  ): Promise<Map<string, string | null>> {
    const owners = await this.getOrgStoragePathOwners(orgId);
    const resolved = new Map<string, string | null>();
    for (const filePath of new Set(filePaths)) {
      const match = this.#matchStoragePathOwner(owners, filePath);
      if (!match) continue;
      resolved.set(filePath, match.config?.id ?? null);
    }
    return resolved;
  }

  /**
   * Concrete bucket/endpoint metadata for the requested storage configs in an
   * organization, used to persist and resolve bucket-scoped flat-key
   * identities without exposing credentials.
   */
  async getStorageIdentityMetadataForConfigs(
    orgId: string,
    providerIds: readonly string[]
  ): Promise<Map<string, StorageConfigIdentityMetadata>> {
    const ids = new Set(providerIds.filter((id) => typeof id === 'string' && !!id));
    const resolved = new Map<string, StorageConfigIdentityMetadata>();
    if (!ids.size) return resolved;
    const configs = await this._storageRepository.findByOrg(orgId);
    for (const config of configs) {
      if (!ids.has(config.id)) continue;
      resolved.set(config.id, {
        type: config.type,
        bucket: config.bucket,
        endpoint: config.endpoint,
        publicUrl: config.publicUrl,
        region: config.region,
      });
    }
    return resolved;
  }

  async resolveAdapterForPathWithConfigId(
    filePath: string,
    orgId: string
  ): Promise<{ adapter: IStorageAdapter; configId: string | null } | null> {
    const owners = await this.getOrgStoragePathOwners(orgId);
    const match = this.#matchStoragePathOwner(owners, filePath);
    if (!match) return null;

    if (match.config) {
      return {
        adapter: this.#buildAdapter(match.config),
        configId: match.config.id,
      };
    }

    return {
      adapter: await this.getBaseAdapterForOrg(orgId, true),
      configId: null,
    };
  }

  /**
   * Compatibility wrapper: resolve the provider that owns a stored path.
   * Delegates to {@link resolveAdapterForPathWithConfigId}.
   */
  async resolveAdapterForPath(
    orgId: string,
    filePath: string
  ): Promise<{ adapter: IStorageAdapter; configId: string | null } | null> {
    return this.resolveAdapterForPathWithConfigId(filePath, orgId);
  }

  /**
   * Folder id that represents a provider's storage root. `null` is the base
   * provider's library root; `undefined` means the config has no mount folder,
   * so it cannot be used as a fallback destination.
   */
  async getMountRootFolderId(
    orgId: string,
    configId: string | null
  ): Promise<string | null | undefined> {
    if (!configId) return null;
    const folder = await this._storageRepository.findMountFolder(orgId, configId);
    return folder?.id ?? undefined;
  }

  // Resolve the storage adapter for a given folder by walking the parentId
  // chain up to a mount-root folder carrying storageProviderId. No folder
  // or null folder → the operator-selected platform base. Never returns null.
  async resolveAdapterForFolder(
    folderId: string | null | undefined,
    orgId: string,
    options?: { forWrite?: boolean }
  ): Promise<IStorageAdapter> {
    const { adapter } = await this.resolveAdapterForFolderWithConfigId(
      folderId,
      orgId,
      options
    );
    return adapter;
  }

  /**
   * Same as `resolveAdapterForFolder`, but also returns the resolved config id
   * so callers can do stable quota/identity lookups without relying on class
   * identity. Write paths pass `forWrite` so a folder belonging to an unmounted
   * provider is refused instead of silently writing to a bucket the org has
   * detached (e.g. after revoking its key).
   */
  async resolveAdapterForFolderWithConfigId(
    folderId: string | null | undefined,
    orgId: string,
    options?: { forWrite?: boolean }
  ): Promise<{ adapter: IStorageAdapter; configId: string | null }> {
    const binding = await this.resolveFolderBinding(folderId, orgId);
    if (binding.configId) {
      if (options?.forWrite && !binding.mounted) {
        throw new BadRequestException(UNMOUNTED_FOLDER_WRITE);
      }
      const config = await this._storageRepository.findById(orgId, binding.configId);
      if (config) {
        return {
          adapter: this.#buildAdapter(config as StorageConfigRow),
          configId: config.id,
        };
      }
    }
    return { adapter: await this.getBaseAdapterForOrg(orgId, true), configId: null };
  }

  /**
   * Walk a folder's parentId chain and return the mount-root provider config id
   * that owns it, or null for platform storage. Adapter construction is skipped
   * so write paths can compare backends cheaply (e.g. "is this client folder on
   * the same backend the artifact was written to?").
   */
  async resolveStorageConfigIdForFolder(
    folderId: string | null | undefined,
    orgId: string,
    options?: { forWrite?: boolean }
  ): Promise<string | null> {
    const binding = await this.resolveFolderBinding(folderId, orgId);
    if (options?.forWrite && binding.configId && !binding.mounted) {
      throw new BadRequestException(UNMOUNTED_FOLDER_WRITE);
    }
    return binding.configId;
  }

  /**
   * The folder's provider id plus its mount state. Non-empty mount roots stay
   * attached to their config after an unmount (so their files keep resolving to
   * the right backend), but writes into that folder must be refused.
   */
  async resolveFolderBinding(
    folderId: string | null | undefined,
    orgId: string
  ): Promise<{ configId: string | null; mounted: boolean }> {
    if (!folderId) return { configId: null, mounted: true };

    const seen = new Set<string>();
    let currentId: string | null = folderId;

    while (currentId) {
      if (seen.has(currentId)) {
        throw new Error('Cyclic parentId chain detected in folder tree');
      }
      seen.add(currentId);

      const folder = await this._storageRepository.findFolderWithProvider(currentId, orgId);
      if (!folder) break;
      if (folder.organizationId !== orgId) {
        throw new HttpException('Folder not found', 404);
      }

      if (folder.storageProviderId) {
        // Org-scope the lookup: a folder id could otherwise carry another
        // tenant's config id into a File write.
        const config = await this._storageRepository.findById(
          orgId,
          folder.storageProviderId
        );
        return config
          ? { configId: config.id, mounted: config.mounted }
          : { configId: null, mounted: true };
      }

      currentId = folder.parentId;
    }

    return { configId: null, mounted: true };
  }

  /**
   * Canonical provenance for a config id. The org's LOCAL config is the platform
   * base when the deployment stores the platform base on local disk, so it is
   * recorded as `null` (the same backend). With an S3 platform base, LOCAL is a
   * distinct backend and keeps its id.
   */
  async normalizeStorageProviderId(
    orgId: string,
    storageProviderId: string | null | undefined
  ): Promise<string | null> {
    if (!storageProviderId) return null;
    const config = await this._storageRepository.findById(orgId, storageProviderId);
    if (!config) return storageProviderId;
    return config.type === StorageProviderType.LOCAL &&
      getPlatformStorageConfig().provider !== 's3'
      ? null
      : storageProviderId;
  }

  /**
   * Resolve the adapter that holds a File's bytes. File.storageProviderId is the
   * provenance written at storage time; a null value means the platform base.
   * Folder ancestry is deliberately not consulted — the folder may since have
   * been re-parented or detached from its mount. Rows that predate the column
   * are backfilled by the 20261220000010_file_storage_provider_backfill migration.
   */
  async resolveAdapterForFile(
    file: {
      folderId?: string | null;
      storageProviderId?: string | null;
    },
    orgId: string
  ): Promise<{ adapter: IStorageAdapter; configId: string | null }> {
    if (file.storageProviderId) {
      const config = await this._storageRepository.findById(
        orgId,
        file.storageProviderId
      );
      if (config) {
        return {
          adapter: this.#buildAdapter(config as StorageConfigRow),
          configId: config.id,
        };
      }
      // The provider row is gone. Falling back to the folder (or platform) would
      // point at an unrelated backend, so fail loudly instead of stranding the
      // object silently.
      throw new HttpException(
        'Storage provider for this file no longer exists',
        409
      );
    }

    return { adapter: await this.getBaseAdapterForOrg(orgId, true), configId: null };
  }

  // Legacy — delegates to the ancestor-aware resolver. Kept for backward compat
  // during the Part 1 rename transition; remove after all callers are migrated.
  async getAdapterForFolder(folderId: string, orgId: string): Promise<IStorageAdapter | null> {
    return this.resolveAdapterForFolder(folderId, orgId);
  }

  async setDefaultFolderForProvider(
    providerId: string,
    folderId: string | null,
    orgId: string,
    userId?: string
  ) {
    const config = await this._storageRepository.findById(orgId, providerId);
    if (!config) {
      throw new HttpException('Provider not found', 404);
    }

    // Validate cross-org / missing folder before persisting. `findFolder` is
    // org-scoped and returns null for a missing or foreign folder; mirror the
    // controller's 400-on-not-found behaviour.
    if (folderId) {
      const folder = await this._storageRepository.findFolder(folderId, orgId);
      if (!folder) {
        throw new HttpException('folderId does not belong to this organization', 400);
      }
    }

    const updated = await this._storageRepository.setDefaultFolder(providerId, folderId, orgId);
    await this.#audit('set-default-folder', orgId, config, userId);
    return this.#stripBigInts(this.#sanitize(updated));
  }
}
