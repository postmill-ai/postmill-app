import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { ProviderKernel } from '@postmill-ai/provider-kernel';
import { OrgShortLinkSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ShortLinkAdapter } from '@postmill-ai/nestjs-libraries/short-linking/short-link.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { shortLinkAccountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

@Injectable()
export class OrgShortLinkSettingsService {
  private readonly _logger = new Logger(OrgShortLinkSettingsService.name);

  constructor(
    private _repository: OrgShortLinkSettingsRepository,
    private _encryption: EncryptionService,
    private _resolution: ProviderResolutionService,
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
  ) {}

  // Resolve a single short-link adapter through the kernel, or null when the
  // provider is unknown/retired.
  private _adapterFor(identifier: string, version?: string): ShortLinkAdapter | null {
    try {
      return this._resolution.resolveShortLink(identifier, {
        version: version ?? 'v1',
      });
    } catch {
      return null;
    }
  }

  // The full catalog of registered short-link providers (one adapter per id),
  // sourced from the kernel manifests now that the in-memory registry is gone.
  private _listAdapters(): ShortLinkAdapter[] {
    const byId = new Map<string, ShortLinkAdapter>();
    for (const manifest of this._kernel.listManifests('shortlink')) {
      if (byId.has(manifest.providerId)) continue;
      const adapter = this._adapterFor(manifest.providerId, manifest.version);
      if (adapter) byId.set(manifest.providerId, adapter);
    }
    return [...byId.values()];
  }

  // Static provider metadata (no org context) for the settings list route.
  listProviderMetadata() {
    return this._listAdapters().map((adapter) => ({
      identifier: adapter.identifier,
      name: adapter.name,
      capabilities: adapter.capabilities,
      credentialFields: adapter.credentialFields,
      authType: adapter.authType,
      defaultDomain: adapter.defaultDomain,
      setupNotes: adapter.setupNotes,
    }));
  }

  /**
   * Resolve a short-link adapter through the kernel, throwing when the provider
   * is unknown/retired.
   */
  requireAdapter(identifier: string, version?: string): ShortLinkAdapter {
    const adapter = this._adapterFor(identifier, version);
    if (!adapter) {
      throw new BadRequestException('Unknown short-link provider');
    }
    return adapter;
  }

  /**
   * Upsert a short-link config, routing an existing row to an in-place update
   * and a new row to a fingerprint-based create.
   */
  async upsertConfig(
    orgId: string,
    identifier: string,
    data: {
      credentials?: Record<string, string>;
      customDomain?: string;
      extraConfig?: Record<string, string>;
      name?: string;
      version?: string;
    },
  ) {
    this.requireAdapter(identifier);

    // PROVIDER_REMEDIATION_02 §0.3: when a config already exists for this
    // provider (the normal edit/rotate flow — the UI is single-config-per-
    // provider), update THAT row in place. Routing a rotation through the
    // fingerprint-`upsert` branch created a second inactive row with the new key
    // while `getActive()` kept returning the old row with the *revoked* key. The
    // explicit fingerprint-`create` path is reserved for a first save / an
    // explicit "add another account" flow (no existing row).
    const existingId = await this.getExistingConfigId(orgId, identifier);
    if (existingId) {
      // `updateById` merges the submitted maps into the stored ones before
      // computing the fingerprint — a partial edit must not be fingerprinted as
      // though the omitted fields were removed (KAN-1184).
      await this.updateById(
        orgId,
        existingId,
        {
          credentials: data.credentials,
          customDomain: data.customDomain,
          extraConfig: data.extraConfig,
          name: data.name,
          version: data.version,
        },
        identifier,
      );
      return { identifier, success: true };
    }

    // PROVIDER_REMEDIATION 6.6: compute the fingerprint SERVER-SIDE with the shared
    // util (as Storage does) and ignore any client-supplied `body.accountFingerprint`
    // — a client-controlled value lets an attacker mint unlimited duplicate rows /
    // defeat dedupe. The create path receives the complete initial credential map,
    // so there is nothing to merge.
    const accountFingerprint = shortLinkAccountFingerprint(
      identifier,
      data.credentials,
      data.customDomain,
    );

    await this.upsert(orgId, identifier, {
      enabled: true,
      credentials: data.credentials,
      customDomain: data.customDomain,
      extraConfig: data.extraConfig,
      name: data.name,
      accountFingerprint,
      version: data.version,
    });

    return { identifier, success: true };
  }

  /**
   * Row-id-targeted in-place update (rotation / rename / re-key of a specific
   * account). Delegates to `updateById`, which merges partial maps and computes
   * the fingerprint server-side.
   */
  async updateConfigById(
    orgId: string,
    configId: string,
    identifier: string,
    data: {
      credentials?: Record<string, string>;
      customDomain?: string;
      extraConfig?: Record<string, string>;
      name?: string;
      version?: string;
    },
  ) {
    this.requireAdapter(identifier);

    await this.updateById(
      orgId,
      configId,
      {
        credentials: data.credentials,
        customDomain: data.customDomain,
        extraConfig: data.extraConfig,
        name: data.name,
        version: data.version,
      },
      identifier,
    );

    return { identifier, configId, success: true };
  }

  async getProviders(orgId: string) {
    const configs = await this._repository.getByOrg(orgId);
    const adapters = this._listAdapters();
    return adapters.map((adapter) => {
      const dbConfigs = configs.filter((c) => c.identifier === adapter.identifier);
      const dbConfig = dbConfigs[dbConfigs.length - 1];
      const isConfigured = this._isConfigured(adapter, dbConfig);
      const extraConfig =
        dbConfig && adapter.authType === 'oauth2'
          ? this._parseExtraConfig(dbConfig.extraConfig)
          : {};
      const oauthClientId =
        typeof extraConfig.clientId === 'string'
          ? extraConfig.clientId.trim()
          : '';
      const oauthClientSecretConfigured =
        typeof extraConfig.clientSecret === 'string' &&
        extraConfig.clientSecret.trim().length > 0;
      return {
        identifier: adapter.identifier,
        name: adapter.name,
        capabilities: adapter.capabilities,
        credentialFields: adapter.credentialFields,
        authType: adapter.authType,
        defaultDomain: adapter.defaultDomain,
        setupNotes: adapter.setupNotes,
        enabled: dbConfig?.enabled || false,
        isActive: dbConfig?.isActive || false,
        isConfigured,
        // OAuth client settings are saved in extraConfig, not credentials, so
        // they are not part of `isConfigured` (which only checks the required
        // access token). Expose the non-secret client id plus booleans so the
        // settings form can recognise a saved client setup across reopenings
        // before an access token exists — without leaking the client secret.
        oauthClientId,
        oauthClientSecretConfigured,
        oauthClientConfigured:
          oauthClientId.length > 0 && oauthClientSecretConfigured,
        customDomain: dbConfig?.customDomain || '',
        configName: dbConfig?.name || '',
        accountFingerprint: dbConfig?.accountFingerprint || '',
        version: dbConfig?.version ?? 'v1',
        createdAt: dbConfig?.createdAt || null,
        updatedAt: dbConfig?.updatedAt || null,
        configs: dbConfigs.map((c) => ({
          id: c.id,
          name: c.name || '',
          accountFingerprint: c.accountFingerprint || '',
          isActive: c.isActive,
          customDomain: c.customDomain || '',
          version: c.version ?? 'v1',
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
      };
    });
  }

  async getActiveProvider(orgId: string) {
    const config = await this._repository.getActive(orgId);
    if (!config || !config.enabled) return null;

    const adapter = this._adapterFor(config.identifier, config.version ?? 'v1');
    if (!adapter) return null;

    const decrypted = this._decryptCredentials(config.credentials);
    return {
      identifier: config.identifier,
      name: adapter.name,
      capabilities: adapter.capabilities,
      customDomain: config.customDomain,
      credentials: decrypted,
      version: config.version ?? 'v1',
    };
  }

  /**
   * Every stored short-link configuration for an org, with decrypted
   * credentials. Analytics collection uses this instead of the single active
   * provider: a link must be queried through the provider/version it was
   * recorded with, even after the org switches its active provider.
   */
  async getCollectionConfigs(orgId: string): Promise<
    {
      identifier: string;
      version: string;
      credentials: Record<string, string>;
      customDomain?: string;
      isActive: boolean;
    }[]
  > {
    const configs = await this._repository.getByOrg(orgId);
    return configs.map((config) => ({
      identifier: config.identifier,
      version: config.version ?? 'v1',
      credentials: this._decryptCredentials(config.credentials),
      customDomain: config.customDomain || undefined,
      isActive: config.isActive,
    }));
  }

  async upsert(
    orgId: string,
    identifier: string,
    data: {
      enabled?: boolean;
      isActive?: boolean;
      credentials?: Record<string, string>;
      customDomain?: string;
      extraConfig?: Record<string, string>;
      name?: string;
      accountFingerprint?: string;
      version?: string;
    },
  ) {
    const encryptedCredentials = data.credentials
      ? this._encryption.encrypt(JSON.stringify(data.credentials))
      : undefined;

    const encryptedExtraConfig = data.extraConfig
      ? this._encryption.encrypt(JSON.stringify(data.extraConfig))
      : undefined;

    // 1.1: validate the client-supplied (or defaulted) version against the
    // lifecycle before pinning — a deprecated version rejects the write, retired
    // is 410, unknown is 400. Replaces the unvalidated `latestActive ?? 'v1'`.
    const version = this._resolution.resolveWriteVersion('shortlink', identifier, data.version);

    const result = await this._repository.upsert(orgId, identifier, {
      ...data,
      credentials: encryptedCredentials,
      extraConfig: encryptedExtraConfig,
      customDomain: data.customDomain,
      name: data.name,
      accountFingerprint: data.accountFingerprint,
      version,
    });
    // 1.3a: drop any cached capability so the next resolve rebuilds with fresh creds.
    this._resolution.invalidate('shortlink', identifier, orgId);
    return result;
  }

  // The existing config row for this org+identifier, or null. Prefers the
  // ACTIVE row (the one getActive()/short-link calls actually read) over the
  // newest — orgs already carrying pre-fix duplicate rows have an active row on
  // the revoked key plus a newer inactive one, and rotation must heal the active
  // row, not the newest (PROVIDER_REMEDIATION_02 §0.3 + review F7). The row (not
  // just its id) is returned so callers can fingerprint against its current
  // custom domain.
  async getExistingConfig(orgId: string, identifier: string) {
    const active = await this._repository.getActiveByIdentifier(orgId, identifier);
    if (active) return active;
    return this._repository.getByIdentifier(orgId, identifier);
  }

  async getExistingConfigId(
    orgId: string,
    identifier: string,
  ): Promise<string | null> {
    const config = await this.getExistingConfig(orgId, identifier);
    return config?.id ?? null;
  }

  // Row-id-targeted in-place update — the rotation-safe path. Preserves the row's
  // pinned version (an in-place edit is allowed even on a deprecated-pinned row);
  // only an explicit version *change* re-pins through the lifecycle validator.
  // `identifier` (when supplied) must match the row's provider — the row-id route
  // carries both, and a mismatch would stamp a fingerprint computed for the wrong
  // provider onto the row (review F9).
  async updateById(
    orgId: string,
    configId: string,
    data: {
      credentials?: Record<string, string>;
      customDomain?: string;
      extraConfig?: Record<string, string>;
      name?: string;
      version?: string;
    },
    identifier?: string,
  ) {
    const existing = await this._repository.getById(orgId, configId);
    if (!existing) {
      throw new Error('Configuration not found');
    }
    if (identifier && existing.identifier !== identifier) {
      throw new BadRequestException(
        'Configuration does not belong to this provider',
      );
    }

    // Forms never receive stored secrets, so a save carries only the fields the
    // user touched. Merge the submitted maps into the stored ones instead of
    // replacing them wholesale — rotating one credential must not silently drop
    // the sibling fields (KAN-1184). The inputs start empty, so a blank value is
    // indistinguishable from an untouched field: blank means "keep the stored
    // value", never "delete it".
    const mergedCredentials =
      data.credentials !== undefined
        ? this._mergeSecretMap(
            this._decryptCredentials(existing.credentials),
            data.credentials,
          )
        : undefined;
    const mergedExtraConfig =
      data.extraConfig !== undefined
        ? this._mergeSecretMap(
            this._parseExtraConfig(existing.extraConfig),
            data.extraConfig,
          )
        : undefined;

    const encryptedCredentials = mergedCredentials
      ? this._encryption.encrypt(JSON.stringify(mergedCredentials))
      : undefined;
    const encryptedExtraConfig = mergedExtraConfig
      ? this._encryption.encrypt(JSON.stringify(mergedExtraConfig))
      : undefined;

    // Fingerprint the EFFECTIVE configuration after the merge. Using only the
    // submitted subset would pin a fingerprint for a credential set that was
    // never stored, breaking dedupe and re-add semantics. Recompute whenever
    // either input that makes up the fingerprint (credentials or the custom
    // domain) is supplied.
    const effectiveCustomDomain =
      data.customDomain !== undefined
        ? data.customDomain
        : existing.customDomain ?? undefined;
    const accountFingerprint =
      data.credentials !== undefined || data.customDomain !== undefined
        ? shortLinkAccountFingerprint(
            existing.identifier,
            mergedCredentials ?? this._decryptCredentials(existing.credentials),
            effectiveCustomDomain,
          ) ?? null
        : undefined;

    let version = existing.version ?? undefined;
    if (data.version && data.version !== existing.version) {
      version = this._resolution.resolveWriteVersion(
        'shortlink',
        existing.identifier,
        data.version,
      );
    }

    let result;
    try {
      result = await this._repository.updateById(orgId, configId, {
        enabled: true,
        ...(encryptedCredentials !== undefined
          ? { credentials: encryptedCredentials }
          : {}),
        ...(encryptedExtraConfig !== undefined
          ? { extraConfig: encryptedExtraConfig }
          : {}),
        ...(data.customDomain !== undefined
          ? { customDomain: data.customDomain }
          : {}),
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(accountFingerprint !== undefined
          ? { accountFingerprint }
          : {}),
        ...(version !== undefined ? { version } : {}),
      });
    } catch (err) {
      // Duplicate-row orgs (pre-fix state): writing this row's fingerprint can
      // collide with a stale sibling row's on the compound unique — map the
      // P2002 to a clean 400 instead of a raw 500 (review F8).
      if ((err as { code?: string })?.code === 'P2002') {
        throw new BadRequestException(
          'Another configuration for this provider already uses these credentials. Remove the duplicate configuration first.',
        );
      }
      throw err;
    }
    // 1.3a: drop any cached capability so the next resolve rebuilds with fresh creds.
    this._resolution.invalidate('shortlink', existing.identifier, orgId);
    return result;
  }

  async setActive(orgId: string, identifier: string, version?: string) {
    const config = await this._repository.getByIdentifier(orgId, identifier);
    if (!config) {
      throw new BadRequestException(`Short-link provider "${identifier}" not configured for this organization`);
    }

    const adapter = this._adapterFor(identifier, config.version ?? 'v1');
    if (!adapter) {
      throw new BadRequestException(`Unknown short-link provider: ${identifier}`);
    }

    if (adapter.capabilities?.create !== true) {
      throw new BadRequestException(
        `Short-link provider "${identifier}" cannot create short links. Choose a provider that supports link creation.`
      );
    }

    const decrypted = this._decryptCredentials(config.credentials);
    if (!this._hasRequiredCredentials(adapter, decrypted)) {
      throw new BadRequestException(`Short-link provider "${identifier}" is not fully configured. Fill in all required credential fields first.`);
    }

    const pinnedVersion =
      version ?? this._resolution.latestActiveVersion('shortlink', identifier) ?? 'v1';

    return this._repository.setActive(orgId, identifier, pinnedVersion);
  }

  async delete(orgId: string, identifier: string) {
    const result = await this._repository.delete(orgId, identifier);
    // 1.3a: evict the cached capability so a re-add rebuilds it fresh.
    this._resolution.invalidate('shortlink', identifier, orgId);
    return result;
  }

  async deleteById(orgId: string, id: string) {
    const config = await this._repository.getById(orgId, id);
    if (!config) throw new Error('Configuration not found');
    const result = await this._repository.deleteById(orgId, id);
    // 1.3a: evict the cached capability for this provider.
    this._resolution.invalidate('shortlink', config.identifier, orgId);
    return result;
  }

  getLinksForOrg(orgId: string) {
    return this._repository.getLinksForOrg(orgId);
  }

  upsertSnapshotsBatch(
    rows: {
      shortLinkId: string;
      organizationId: string;
      date: Date;
      clicks: number;
    }[],
  ) {
    return this._repository.upsertSnapshotsBatch(rows);
  }

  pruneSnapshots(orgId: string, before: Date) {
    return this._repository.pruneSnapshots(orgId, before);
  }

  getAggregatedClicks(orgId: string, from: Date, to: Date) {
    return this._repository.getAggregatedClicks(orgId, from, to);
  }

  getLatestClicksBefore(orgId: string, from: Date) {
    return this._repository.getLatestClicksBefore(orgId, from);
  }

  // Resolve the version pinned for this org+identifier (the same way upsert /
  // set-active do): the stored config's version, else the latest active version,
  // else v1. Used by the OAuth subroutes so authorize/callback resolve the same
  // pinned version as the config.
  async getPinnedVersion(orgId: string, identifier: string): Promise<string> {
    const config = await this._repository.getByIdentifier(orgId, identifier);
    return (
      config?.version ??
      this._resolution.latestActiveVersion('shortlink', identifier) ??
      'v1'
    );
  }

  async getConfigForProvider(orgId: string, identifier: string) {
    const config = await this._repository.getByIdentifier(orgId, identifier);
    if (!config) return null;
    const credentials = this._decryptCredentials(config.credentials);
    const extraConfig = this._parseExtraConfig(config.extraConfig);
    return { credentials, extraConfig };
  }

  async testConnection(
    orgId: string,
    identifier: string,
    credentials?: Record<string, string>,
    customDomain?: string,
  ) {
    // An untouched edit form posts `{}` (or blank fields), and a partly edited
    // form posts only the typed fields because the form never receives stored
    // secrets. Blank values mean "keep the stored value" — the same rule as the
    // save path — and the stored domain/OAuth extraConfig stay in play unless
    // the user supplied a replacement.
    const edits = this._nonBlankCredentials(credentials);
    const config = await this._repository.getByIdentifier(orgId, identifier);

    if (!config) {
      // First-time setup: nothing is stored, so validate exactly what was typed.
      if (Object.keys(edits).length === 0) {
        throw new BadRequestException(
          `Short-link provider "${identifier}" not configured for this organization`,
        );
      }
      const adapter = this.requireAdapter(identifier);
      return adapter.validateCredentials({
        orgId,
        credentials: edits,
        customDomain,
      });
    }

    const adapter = this.requireAdapter(identifier);
    const decrypted = this._decryptCredentials(config.credentials);
    return adapter.validateCredentials({
      orgId,
      credentials: { ...decrypted, ...edits },
      customDomain: customDomain || config.customDomain || undefined,
      extraConfig: this._parseExtraConfig(config.extraConfig),
    });
  }

  private _nonBlankCredentials(
    credentials?: Record<string, string>,
  ): Record<string, string> {
    if (!credentials) return {};
    return Object.fromEntries(
      Object.entries(credentials).filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      ),
    );
  }

  private _decryptCredentials(encrypted: string | null): Record<string, string> {
    if (!encrypted) return {};
    try {
      return JSON.parse(this._encryption.decrypt(encrypted));
    } catch {
      this._logger.warn('Failed to decrypt short-link provider credentials');
      return {};
    }
  }

  /**
   * Merge a partial map submitted by the form into the stored map.
   *
   * Stored secrets are never sent to the client, so an edit payload contains
   * only the fields the user typed. Keys absent from the patch keep their stored
   * value. The inputs start empty, so a field the user typed into and then
   * cleared is indistinguishable from one they never touched: blank (including
   * whitespace-only) therefore means "keep", never "delete".
   */
  private _mergeSecretMap(
    stored: Record<string, string>,
    patch: Record<string, string>,
  ): Record<string, string> {
    const merged = { ...stored };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      merged[key] = value;
    }
    return merged;
  }

  private _parseExtraConfig(extraConfig: string | null): Record<string, string> {
    if (!extraConfig) return {};
    try {
      const decrypted = this._encryption.decrypt(extraConfig);
      const parsed = JSON.parse(decrypted);
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      // Fallback for legacy plaintext extraConfig
    }
    try {
      const parsed = JSON.parse(extraConfig);
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  private _isConfigured(
    adapter: { credentialFields: { key: string; required: boolean }[] },
    config: { credentials?: string | null; enabled?: boolean } | undefined,
  ): boolean {
    if (!config) return false;
    const decrypted = this._decryptCredentials(config.credentials);
    return this._hasRequiredCredentials(adapter, decrypted);
  }

  private _hasRequiredCredentials(
    adapter: { credentialFields: { key: string; required: boolean }[] },
    credentials: Record<string, string>,
  ): boolean {
    return adapter.credentialFields
      .filter((f) => f.required)
      .every((f) => {
        const value = credentials[f.key];
        return typeof value === 'string' && value.trim().length > 0;
      });
  }
}
