import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { OrgAiSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { AIProviderAdapter } from '@postmill-ai/nestjs-libraries/ai/ai-provider.interface';
import { ProviderCredentialLinkService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/provider-credential-link.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { ProviderKernel, DEFAULT_VERSION } from '@postmill-ai/provider-kernel';
import { isSafePublicHttpsUrl } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { bustDefaultsCatalogCache } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-cache';
import { DefaultsSeedService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-seed.service';
import { AiSettingsService, OrgAiBudget } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';

@Injectable()
export class OrgAiSettingsService {
  private readonly _logger = new Logger(OrgAiSettingsService.name);

  constructor(
    private _repository: OrgAiSettingsRepository,
    private _encryption: EncryptionService,
    private _resolution: ProviderResolutionService,
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
    @Inject(forwardRef(() => DefaultsSeedService))
    private _defaultsSeed: DefaultsSeedService,
    private _aiSettings: AiSettingsService,
    @Optional() private _credentialLink?: ProviderCredentialLinkService,
    // Optional + last so existing positional spec constructions stay valid. Lets a
    // cap save enforce on this instance immediately instead of after the 60s cache.
    @Optional() private _budget?: BudgetService,
  ) {}

  // Resolve a single AI adapter through the ProviderKernel; null for an
  // unknown/unregistered provider (mirrors the old registry.getAdapter).
  private _resolveAdapter(identifier: string, version?: string): AIProviderAdapter | null {
    try {
      return this._resolution.resolveAI(identifier, version ? { version } : {});
    } catch {
      return null;
    }
  }

  // Enumerate the registered AI adapters (one per provider id, latest registered
  // manifest wins) — replaces the legacy in-memory registry enumeration.
  private _listAdapters(): AIProviderAdapter[] {
    const seen = new Set<string>();
    const adapters: AIProviderAdapter[] = [];
    for (const manifest of this._kernel.listManifests('ai')) {
      if (seen.has(manifest.providerId)) continue;
      seen.add(manifest.providerId);
      const adapter = this._resolveAdapter(manifest.providerId, manifest.version);
      if (adapter) adapters.push(adapter);
    }
    return adapters;
  }

  async getProviders(orgId: string) {
    const configs = await this._repository.getByOrg(orgId);
    const adapters = this._listAdapters();

    return adapters.map((adapter) => {
      const dbConfig = configs.find((c) => c.identifier === adapter.identifier);
      const isConfigured = this._isConfigured(adapter, dbConfig);
      return {
        identifier: adapter.identifier,
        name: adapter.name,
        type: adapter.type,
        capabilities: adapter.capabilities,
        credentialFields: adapter.credentialFields,
        enabled: dbConfig?.enabled || false,
        // A switched-off provider is not the effective Primary, even though the
        // stored `isActive` flag is retained for re-enable. Keeps the settings
        // badge and availability reads consistent with runtime resolution.
        isActive: !!dbConfig?.isActive && dbConfig?.enabled !== false,
        isConfigured,
        defaultModel: dbConfig?.defaultModel || '',
        reasoningModel: dbConfig?.reasoningModel || '',
        budgetMonthlyCap: dbConfig?.budgetMonthlyCap ?? null,
        budgetDailyCap: dbConfig?.budgetDailyCap ?? null,
        budgetAlertThresholdPct: dbConfig?.budgetAlertThresholdPct ?? null,
        // Non-secret stored credential values (e.g. baseURL) so the settings form
        // can prefill them; password-typed fields are never returned.
        credentials: this._nonSecretCredentials(adapter, dbConfig),
        version: dbConfig?.version ?? 'v1',
        createdAt: dbConfig?.createdAt || null,
        updatedAt: dbConfig?.updatedAt || null,
      };
    });
  }

  async getActiveProvider(orgId: string) {
    const config = await this._repository.getActive(orgId);
    if (!config) return null;
    // Defense in depth for callers/mocks that bypass the repository filter: a
    // disabled row must never expose decrypted credentials as the org's active
    // provider. The stored `isActive` flag alone is not enough.
    if (config.enabled === false) return null;

    const adapter = this._resolveAdapter(config.identifier, config.version ?? 'v1');
    if (!adapter) return null;

    const decrypted = this._decryptCredentials(config.credentials);
    return {
      identifier: config.identifier,
      version: config.version ?? 'v1',
      name: adapter.name,
      type: adapter.type,
      capabilities: adapter.capabilities,
      credentialFields: adapter.credentialFields,
      // `Boolean(...)` keeps the returned flag typed as `boolean`: after the
      // disabled-row guard above, TypeScript narrows `config.enabled` to the
      // literal `true`, which makes callers' defensive `enabled === false`
      // checks compile as impossible comparisons.
      enabled: Boolean(config.enabled),
      isActive: config.isActive,
      defaultModel: config.defaultModel,
      reasoningModel: config.reasoningModel,
      budgetMonthlyCap: config.budgetMonthlyCap ?? null,
      budgetDailyCap: config.budgetDailyCap ?? null,
      budgetAlertThresholdPct: config.budgetAlertThresholdPct ?? null,
      credentials: decrypted,
    };
  }

  async getByIdentifier(orgId: string, identifier: string, version?: string) {
    const resolvedVersion = this._resolveVersion(identifier, version);
    const config = await this._repository.getByIdentifier(orgId, identifier, resolvedVersion);
    if (!config) return null;

    const adapter = this._resolveAdapter(identifier, resolvedVersion);
    if (!adapter) return null;

    const decrypted = this._decryptCredentials(config.credentials);
    return {
      identifier: config.identifier,
      version: config.version ?? 'v1',
      name: adapter.name,
      type: adapter.type,
      capabilities: adapter.capabilities,
      credentialFields: adapter.credentialFields,
      enabled: config.enabled,
      isActive: config.isActive,
      defaultModel: config.defaultModel || '',
      reasoningModel: config.reasoningModel || '',
      budgetMonthlyCap: config.budgetMonthlyCap ?? null,
      budgetDailyCap: config.budgetDailyCap ?? null,
      budgetAlertThresholdPct: config.budgetAlertThresholdPct ?? null,
      credentials: decrypted,
    };
  }

  async upsert(
    orgId: string,
    identifier: string,
    data: {
      enabled?: boolean;
      isActive?: boolean;
      credentials?: Record<string, string>;
      defaultModel?: string;
      reasoningModel?: string;
      budgetMonthlyCap?: number;
      budgetDailyCap?: number;
      budgetAlertThresholdPct?: number;
      extraConfig?: Record<string, unknown> | string;
      version?: string;
    },
  ) {
    const adapter = this._resolveAdapter(identifier, data.version);
    if (!adapter) {
      throw new BadRequestException('Unknown provider');
    }

    this._assertCredentialFieldsValid(adapter, data.credentials);
    await this._assertBaseURLSafe(data.credentials?.baseURL);

    const { version: requestedVersion, ...payload } = data;
    // 1.1: validate the (client-supplied or defaulted) version against the
    // lifecycle before pinning — a deprecated version rejects the write (400), a
    // retired version is 410, an unknown version is 400. Persist the resolved
    // version rather than the unvalidated client string.
    const version = this._resolution.resolveWriteVersion('ai', identifier, requestedVersion);

    // §3.5 — capture BEFORE the write whether this org has any provider configured yet.
    // Only a first-time setup (the org's very first provider) auto-activates below, so the
    // normal Settings flow on an established org (any existing config, active or not) is never
    // touched — otherwise re-saving credentials could silently flip AI on and start billing
    // the org's key.
    const isFirstProvider =
      !!payload.credentials && (await this._repository.getByOrg(orgId)).length === 0;

    const existing = await this._repository.getByIdentifier(orgId, identifier, version);

    const encryptedCredentials = payload.credentials
      ? this._encryption.encrypt(JSON.stringify(payload.credentials))
      : undefined;

    const extraConfig = payload.extraConfig
      ? (typeof payload.extraConfig === 'string' ? payload.extraConfig : JSON.stringify(payload.extraConfig))
      : undefined;

    const result = await this._repository.upsert(orgId, identifier, {
      ...payload,
      credentials: encryptedCredentials,
      extraConfig,
    }, version);

    await this._auditBudgetChange(orgId, identifier, version, existing, result);
    this._budget?.invalidateProviderCaps(orgId, identifier);

    // §11.4 auto-config: OpenAI/MiniMax AI credentials live-link to the media surface.
    if (data.credentials && this._credentialLink) {
      await this._credentialLink.syncFromAiProvider(orgId, identifier, data.credentials);
    }

    // 1.3a: drop the cached capability so the next resolve rebuilds with the
    // freshly-written credentials/config rather than a stale closure.
    this._resolution.invalidate('ai', identifier, orgId);

    // §3.5 auto-activate the org's first-ever LLM provider on save so the setup wizard's
    // step-1 gate clears without a separate "Make Primary" click. Scoped to a first-time
    // setup (see isFirstProvider above); an established org is never auto-activated.
    if (isFirstProvider && payload.credentials) {
      if (this._hasRequiredCredentials(adapter, payload.credentials)) {
        try {
          await this.setActive(orgId, identifier, version);
        } catch (err) {
          this._logger.warn(`Auto-activation of first LLM provider "${identifier}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Eagerly seed any unset model/media defaults now that a provider is available.
    // Intentionally detached + non-fatal: seeding must never delay or fail the provider
    // config response.
    this._defaultsSeed.seedUnset(orgId).catch(() => undefined);
    bustDefaultsCatalogCache(orgId);

    return result;
  }

  async setActive(orgId: string, identifier: string, version?: string) {
    const resolvedVersion = this._resolveVersion(identifier, version);
    const config = await this._repository.getByIdentifier(orgId, identifier, resolvedVersion);
    if (!config) {
      throw new NotFoundException(`Provider "${identifier}" not configured for this organization`);
    }

    const adapter = this._resolveAdapter(identifier, resolvedVersion);
    if (!adapter) {
      throw new Error(`Unknown provider: ${identifier}`);
    }

    const decrypted = this._decryptCredentials(config.credentials);
    if (!this._hasRequiredCredentials(adapter, decrypted)) {
      throw new Error(`Provider "${identifier}" is not fully configured. Fill in all required credential fields first.`);
    }

    // D3: provider-scoped budgets copy from the previously active row when the new
    // row's budget columns are null. This keeps a version activation from silently
    // dropping an org's configured cap. Read the stored "Primary" flag, not the
    // runtime-active row: switching the old primary Off retains `isActive` so its
    // budget must still carry over when the org makes another provider Primary.
    const previousActive = await this._repository.getStoredPrimary(orgId);
    const shouldCopyBudget =
      previousActive &&
      (previousActive.identifier !== identifier || previousActive.version !== resolvedVersion);

    if (shouldCopyBudget) {
      const budgetUpdates: {
        budgetMonthlyCap?: number | null;
        budgetDailyCap?: number | null;
        budgetAlertThresholdPct?: number | null;
      } = {};
      if (config.budgetMonthlyCap == null && previousActive.budgetMonthlyCap != null) {
        budgetUpdates.budgetMonthlyCap = previousActive.budgetMonthlyCap;
      }
      if (config.budgetDailyCap == null && previousActive.budgetDailyCap != null) {
        budgetUpdates.budgetDailyCap = previousActive.budgetDailyCap;
      }
      if (config.budgetAlertThresholdPct == null && previousActive.budgetAlertThresholdPct != null) {
        budgetUpdates.budgetAlertThresholdPct = previousActive.budgetAlertThresholdPct;
      }
      if (Object.keys(budgetUpdates).length > 0) {
        await this._repository.upsert(orgId, identifier, budgetUpdates, resolvedVersion);
      }
    }

    const result = await this._repository.setActive(orgId, identifier, resolvedVersion);

    // Eagerly seed any unset model/media defaults now that the active provider changed.
    this._defaultsSeed.seedUnset(orgId).catch(() => undefined);
    bustDefaultsCatalogCache(orgId);

    return result;
  }

  async delete(orgId: string, identifier: string) {
    // 1.4: delete the actually-pinned row, not a hardcoded v1 — otherwise a
    // config pinned to a later version 404s the delete (Prisma P2025 → 500) and
    // orphans the row.
    const version = await this._getPinnedVersion(orgId, identifier);
    const result = await this._repository.delete(orgId, identifier, version);
    // 1.3a: evict the cached capability for the deleted config.
    this._resolution.invalidate('ai', identifier, orgId);
    bustDefaultsCatalogCache(orgId);
    return result;
  }

  async testConnection(
    orgId: string,
    identifier: string,
    credentials?: Record<string, string>,
  ) {
    const adapter = this._resolveAdapter(identifier);
    if (!adapter) {
      throw new BadRequestException('Unknown provider');
    }

    if (credentials) {
      await this._assertBaseURLSafe(credentials.baseURL);
      return adapter.validateCredentials(credentials);
    }

    // 1.4: resolve the pinned version so the test operates on the same row a
    // read would (stored row's version, else latest-active).
    const version = await this._getPinnedVersion(orgId, identifier);
    const config = await this._repository.getByIdentifier(orgId, identifier, version);
    if (!config) {
      throw new NotFoundException(`Provider "${identifier}" not configured for this organization`);
    }

    const decrypted = this._decryptCredentials(config.credentials);
    await this._assertBaseURLSafe(decrypted.baseURL);
    return adapter.validateCredentials(decrypted);
  }

  // ── Org-wide AI budget ceiling (Organization.aiBudget*) ──
  async getBudget(orgId: string): Promise<OrgAiBudget | null> {
    return this._aiSettings.getOrgBudget(orgId);
  }

  /**
   * `enabled: false` clears all three caps (the UI toggle-off); otherwise only the
   * fields present in the body change (`null` clears one). There is no stored
   * enabled flag — "disabled" is all three columns null.
   */
  async updateBudget(orgId: string, data: {
    monthlyCap?: number | null;
    dailyCap?: number | null;
    alertThresholdPct?: number | null;
    enabled?: boolean;
  }): Promise<OrgAiBudget> {
    const before = await this._aiSettings.getOrgBudget(orgId);
    const patch: Partial<OrgAiBudget> =
      data.enabled === false
        ? { monthlyCap: null, dailyCap: null, alertThresholdPct: null }
        : {
            ...(data.monthlyCap !== undefined && { monthlyCap: data.monthlyCap }),
            ...(data.dailyCap !== undefined && { dailyCap: data.dailyCap }),
            ...(data.alertThresholdPct !== undefined && { alertThresholdPct: data.alertThresholdPct }),
          };
    const after = await this._aiSettings.updateOrgBudget(orgId, patch);
    await this._auditChange(
      'org_budget_updated',
      { organizationId: orgId },
      ['monthlyCap', 'dailyCap', 'alertThresholdPct'],
      before,
      after,
    );
    this._budget?.invalidateOrgCaps(orgId);
    return after;
  }

  // Provider-declared structural validation for values that are not URLs (e.g. the
  // Azure resource name, which becomes a request host). Save-time rejection keeps a
  // hostile value out of storage; the adapters re-check on use for rows written by an
  // older release.
  private _assertCredentialFieldsValid(
    adapter: AIProviderAdapter,
    credentials: Record<string, string> | undefined,
  ) {
    if (!credentials) return;
    for (const field of adapter.credentialFields) {
      if (!field.pattern) continue;
      const value = credentials[field.key];
      if (typeof value !== 'string' || value.length === 0) continue;
      if (!new RegExp(field.pattern).test(value)) {
        throw new BadRequestException(`${field.label} is invalid`);
      }
    }
  }

  private async _assertBaseURLSafe(baseURL: string | undefined) {
    if (typeof baseURL !== 'string' || !baseURL.trim()) return;
    const safe = await isSafePublicHttpsUrl(baseURL);
    if (!safe) {
      throw new BadRequestException(
        'Base URL must be a public HTTPS URL (private, loopback, and non-HTTPS hosts are not allowed)',
      );
    }
  }

  private _auditBudgetChange(
    orgId: string,
    identifier: string,
    version: string,
    before: { budgetMonthlyCap?: number | null; budgetDailyCap?: number | null; budgetAlertThresholdPct?: number | null } | null,
    after: { budgetMonthlyCap?: number | null; budgetDailyCap?: number | null; budgetAlertThresholdPct?: number | null },
  ): Promise<void> {
    return this._auditChange(
      'provider_budget_updated',
      { organizationId: orgId, identifier, version },
      ['budgetMonthlyCap', 'budgetDailyCap', 'budgetAlertThresholdPct'],
      before,
      after,
    );
  }

  /** Writes one audit row listing the numeric fields that actually changed; none → no row. */
  private async _auditChange<F extends string>(
    action: string,
    context: Record<string, unknown>,
    fields: readonly F[],
    before: Partial<Record<F, number | null | undefined>> | null,
    after: Partial<Record<F, number | null | undefined>>,
  ): Promise<void> {
    const changed: Record<string, { old: number | null; new: number | null }> = {};
    for (const field of fields) {
      const oldVal = before?.[field] ?? null;
      const newVal = after[field] ?? null;
      if (oldVal !== newVal) {
        changed[field] = { old: oldVal, new: newVal };
      }
    }
    if (Object.keys(changed).length === 0) return;

    try {
      await this._aiSettings.createAuditLog({
        action,
        detail: JSON.stringify({ ...context, changes: changed }),
      });
    } catch (err) {
      this._logger.warn(
        `Failed to write AI settings audit log for budget change: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private _resolveVersion(identifier: string, version?: string): string {
    if (version) return version;
    const latest = this._kernel.latestActive('ai', identifier);
    return latest?.manifest.version ?? DEFAULT_VERSION;
  }

  // 1.4: the version an org's row is pinned to — the stored row's version, else
  // the latest active version, else the default. Mirrors
  // OrgShortLinkSettingsService.getPinnedVersion (the reference implementation).
  private async _getPinnedVersion(orgId: string, identifier: string): Promise<string> {
    // 1.2: version-AGNOSTIC read — `getByIdentifier` findUnique-defaults to v1, so
    // a config pinned to v2 would return null and wrongly fall through to
    // latestActive (resolving the wrong row, reading empty creds, deleting the
    // wrong row). Use the newest-row-any-version read instead.
    const config = await this._repository.findAnyByIdentifier(orgId, identifier);
    return (
      config?.version ??
      this._resolution.latestActiveVersion('ai', identifier) ??
      DEFAULT_VERSION
    );
  }

  private _decryptCredentials(encrypted: string | null): Record<string, string> {
    if (!encrypted) return {};
    try {
      return JSON.parse(this._encryption.decrypt(encrypted));
    } catch {
      this._logger.warn('Failed to decrypt provider credentials');
      return {};
    }
  }

  private _isConfigured(adapter: { credentialFields: { key: string; required: boolean }[] }, config: { credentials?: string | null; enabled?: boolean } | undefined): boolean {
    if (!config) return false;
    const decrypted = this._decryptCredentials(config.credentials);
    return this._hasRequiredCredentials(adapter, decrypted);
  }

  // The stored credential values that are safe to hand back to the settings UI
  // for prefilling: only fields the adapter explicitly declares as plain
  // 'string'/'select' (baseURL and similar non-secret settings). 'password' and
  // 'textarea' are always secret, and anything with a sensitive-looking key is
  // excluded too — secrets never leave the server.
  private _nonSecretCredentials(
    adapter: { credentialFields: { key: string; type?: string }[] },
    config: { credentials?: string | null } | undefined,
  ): Record<string, string> {
    if (!config?.credentials) return {};
    const decrypted = this._decryptCredentials(config.credentials);
    const returnableKeys = new Set(
      adapter.credentialFields
        .filter(
          (f) =>
            (f.type === 'string' || f.type === 'select') &&
            !/key|token|secret|password/i.test(f.key),
        )
        .map((f) => f.key),
    );
    return Object.fromEntries(
      Object.entries(decrypted).filter(
        ([key, value]) => returnableKeys.has(key) && typeof value === 'string' && value.length > 0,
      ),
    );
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
