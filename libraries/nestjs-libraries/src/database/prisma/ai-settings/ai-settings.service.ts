import { Inject, Injectable } from '@nestjs/common';
import { AiSettingsRepository, CreateMediaJobData } from './ai-settings.repository';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { AIProviderAdapter } from '@postmill-ai/nestjs-libraries/ai/ai-provider.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/provider-kernel.token';
import { ProviderKernel, DEFAULT_VERSION } from '@postmill-ai/provider-kernel';
import { validateBrandProfileData } from './brand-profile.schema';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

export interface OrgAiBudget {
  monthlyCap: number | null;
  dailyCap: number | null;
  /** 0–1 fraction; null = global default. */
  alertThresholdPct: number | null;
}

const toOrgAiBudget = (row: {
  aiBudgetMonthlyCap: number | null;
  aiBudgetDailyCap: number | null;
  aiBudgetAlertThresholdPct: number | null;
}): OrgAiBudget => ({
  monthlyCap: row.aiBudgetMonthlyCap,
  dailyCap: row.aiBudgetDailyCap,
  alertThresholdPct: row.aiBudgetAlertThresholdPct,
});

const roundUsd = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Lower is preferred when several versions of one provider exist. */
const configPreference = (config: any) =>
  (config.isActive ? 0 : 2) + (config.enabled === true ? 0 : 1);

const reconcileUsdCents = (values: number[], total: number) => {
  if (!values.length) return [];

  const targetCents = Math.round((total + Number.EPSILON) * 100);
  const exactCents = values.map((value) => Math.max(0, value) * 100);
  const cents = exactCents.map(Math.floor);
  const order = exactCents
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  let remainder = targetCents - cents.reduce((sum, value) => sum + value, 0);

  for (let i = 0; remainder > 0; i++, remainder--) {
    cents[order[i % order.length].index]++;
  }

  return cents.map((value) => value / 100);
};

@Injectable()
export class AiSettingsService {
  constructor(
    private _repository: AiSettingsRepository,
    private _encryption: EncryptionService,
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
    private _resolution: ProviderResolutionService,
    private _brands: BrandsService,
  ) {}

  // ── Provider catalog helpers (A-07) ──

  private _resolveAdapter(identifier: string, version?: string): AIProviderAdapter | undefined {
    try {
      return this._resolution.resolveAI(identifier, version ? { version } : {});
    } catch {
      return undefined;
    }
  }

  private _listAdapters(): AIProviderAdapter[] {
    const seen = new Set<string>();
    const out: AIProviderAdapter[] = [];
    for (const manifest of this._kernel?.listManifests('ai') ?? []) {
      if (seen.has(manifest.providerId)) continue;
      seen.add(manifest.providerId);
      const adapter = this._resolveAdapter(manifest.providerId, manifest.version);
      if (adapter) out.push(adapter);
    }
    return out;
  }

  getProviderVersionMeta(identifier: string, preferredVersion?: string) {
    const manifests = this._kernel?.versions('ai', identifier) ?? [];
    const selected = preferredVersion
      ? manifests.find((m) => m.version === preferredVersion)
      : this._kernel?.latestActive('ai', identifier)?.manifest;
    const fallback = manifests[0];
    const target = selected ?? fallback;

    return {
      version: target?.version ?? preferredVersion ?? DEFAULT_VERSION,
      status: target?.status ?? 'active',
      availableVersions: manifests.map((m) => ({
        version: m.version,
        status: m.status,
        credentialFields: m.credentialFields,
      })),
      credentialFields: target?.credentialFields,
    };
  }

  private _isSensitiveKey(key: string): boolean {
    const SENSITIVE_KEY_PATTERNS = [
      'apikey',
      'api_key',
      'secret',
      'password',
      'token',
      'credential',
      'authorization',
      'bearer',
      'privatekey',
      'private_key',
    ];
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    return SENSITIVE_KEY_PATTERNS.some((pattern) =>
      normalized.includes(pattern.replace(/[^a-z0-9]/g, '')),
    );
  }

  redactSensitive(value: any): any {
    if (Array.isArray(value)) {
      return value.map((item) => this.redactSensitive(item));
    }
    if (!value || typeof value !== 'object') {
      return value;
    }

    return Object.entries(value).reduce((acc, [key, item]) => {
      acc[key] = this._isSensitiveKey(key)
        ? '[REDACTED]'
        : this.redactSensitive(item);
      return acc;
    }, {} as Record<string, any>);
  }

  safeJson(raw: any) {
    if (!raw) return null;
    if (typeof raw !== 'string') return this.redactSensitive(raw);
    try {
      return this.redactSensitive(JSON.parse(raw));
    } catch {
      return '[REDACTED_UNPARSEABLE_CONFIG]';
    }
  }

  // Kernel-only catalog — the deployment-wide AIProviderConfig table was dropped
  // (v1.0.0); provider enabled/configured state is per-org (AIOrgProviderConfig)
  // and surfaced by the org-level settings services.
  async listProviderCatalog() {
    const adapters = this._listAdapters();

    return adapters.map((adapter) => {
      const meta = this.getProviderVersionMeta(adapter.identifier);

      return {
        identifier: adapter.identifier,
        name: adapter.name,
        type: adapter.type,
        capabilities: adapter.capabilities,
        privacy: adapter.privacy,
        credentialFields: meta.credentialFields ?? adapter.credentialFields,
        ...meta,
      };
    });
  }

  // ── AISystemSettings (singleton) ──

  async getSystemSettings() {
    return this._repository.getSystemSettings();
  }

  private _tryParseJson(raw: string | null | undefined): any {
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  async getDecryptedSystemSettings() {
    const settings = await this._repository.getSystemSettings();
    if (!settings) return null;

    let secretSettings: Record<string, string> | undefined;
    if (settings.secretSettings) {
      try {
        secretSettings = JSON.parse(
          AuthService.fixedDecryption(settings.secretSettings),
        );
      } catch {
        secretSettings = undefined;
      }
    }

    return {
      ...settings,
      secretSettings,
      guardrailSettings: this._tryParseJson(settings.guardrailSettings),
      budgetSettings: this._tryParseJson(settings.budgetSettings),
      observability: this._tryParseJson(settings.observability),
      mcpSettings: this._tryParseJson(settings.mcpSettings),
      ragSettings: this._tryParseJson(settings.ragSettings),
    };
  }

  async upsertSystemSettings(data: Record<string, any>) {
    const processed = { ...data };

    const jsonFields = ['guardrailSettings', 'budgetSettings', 'observability', 'mcpSettings', 'ragSettings'];
    for (const field of jsonFields) {
      if (processed[field] === undefined || processed[field] === null) continue;
      if (typeof processed[field] === 'object') {
        processed[field] = JSON.stringify(processed[field]);
      } else if (typeof processed[field] === 'string' && processed[field] !== '') {
        try {
          JSON.parse(processed[field]);
        } catch {
          throw new Error(`Invalid JSON in ${field}: must be valid JSON string`);
        }
      }
    }

    if (processed.secretSettings && typeof processed.secretSettings === 'object') {
      processed.secretSettings = AuthService.fixedEncryption(
        JSON.stringify(processed.secretSettings),
      );
    }

    return this._repository.upsertSystemSettings(processed);
  }

  // ── AISpendLog ──

  createSpendLog(data: {
    id?: string;
    organizationId?: string;
    userId?: string;
    provider: string;
    model: string;
    scope: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }) {
    return this._repository.createSpendLog(data);
  }

  getSpendSummary(organizationId?: string, since?: Date) {
    return this._repository.getSpendSummary(organizationId, since);
  }

  // ── Org-wide AI budget ceiling ──
  async getOrgBudget(organizationId: string): Promise<OrgAiBudget | null> {
    const row = await this._repository.getOrgBudget(organizationId);
    return row ? toOrgAiBudget(row) : null;
  }

  /** `undefined` leaves a field untouched; `null` clears it. */
  async updateOrgBudget(organizationId: string, patch: Partial<OrgAiBudget>): Promise<OrgAiBudget> {
    const data: Parameters<AiSettingsRepository['updateOrgBudget']>[1] = {};
    if (patch.monthlyCap !== undefined) data.aiBudgetMonthlyCap = patch.monthlyCap;
    if (patch.dailyCap !== undefined) data.aiBudgetDailyCap = patch.dailyCap;
    if (patch.alertThresholdPct !== undefined) data.aiBudgetAlertThresholdPct = patch.alertThresholdPct;
    return toOrgAiBudget(await this._repository.updateOrgBudget(organizationId, data));
  }

  async getUsageSummary(organizationId: string) {
    // Keep these windows in UTC so the Usage headline and breakdowns reset with
    // the budget guard (`ai/governance/budget.service.ts`, which uses server
    // time; production runs with TZ=UTC). Do not switch one side to an
    // org/viewer time zone without changing the other in the same release.
    const now = dayjs.utc();
    const startOfMonth = now.startOf('month').toDate();
    const startOfDay = now.startOf('day').toDate();

    const [summary, monthSummary, daySummary, providerConfigs, orgBudget] = await Promise.all([
      this.getSpendSummary(organizationId),
      this.getSpendSummary(organizationId, startOfMonth),
      this.getSpendSummary(organizationId, startOfDay),
      this.getOrgProviderConfigs(organizationId),
      this.getOrgBudget(organizationId),
    ]);

    const sumSpend = (rows: any[]) =>
      rows.reduce((acc: number, row: any) => acc + (row._sum?.costUsd || 0), 0);
    const totalSpend = roundUsd(sumSpend(summary));
    const monthlySpendRaw = sumSpend(monthSummary);
    const monthlySpend = roundUsd(monthlySpendRaw);
    const dailySpend = roundUsd(sumSpend(daySummary));

    const scopeMap = new Map<
      string,
      { costUsd: number; inputTokens: number; outputTokens: number }
    >();
    for (const row of monthSummary) {
      const current = scopeMap.get(row.scope) ?? {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      current.costUsd += row._sum?.costUsd || 0;
      current.inputTokens += row._sum?.inputTokens || 0;
      current.outputTokens += row._sum?.outputTokens || 0;
      scopeMap.set(row.scope, current);
    }
    const scopeCosts = reconcileUsdCents(
      Array.from(scopeMap.values(), (sums) => sums.costUsd),
      monthlySpendRaw,
    );
    const byScope = Array.from(scopeMap.entries()).map(([scope, sums], index) => ({
      scope,
      _sum: { ...sums, costUsd: scopeCosts[index] },
    }));

    const providerMonthMap = new Map<
      string,
      { costUsd: number; inputTokens: number; outputTokens: number }
    >();
    for (const row of monthSummary) {
      const current = providerMonthMap.get(row.provider) ?? {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      current.costUsd += row._sum?.costUsd || 0;
      current.inputTokens += row._sum?.inputTokens || 0;
      current.outputTokens += row._sum?.outputTokens || 0;
      providerMonthMap.set(row.provider, current);
    }

    const providerDayMap = new Map<
      string,
      { costUsd: number; inputTokens: number; outputTokens: number }
    >();
    for (const row of daySummary) {
      const current = providerDayMap.get(row.provider) ?? {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      current.costUsd += row._sum?.costUsd || 0;
      current.inputTokens += row._sum?.inputTokens || 0;
      current.outputTokens += row._sum?.outputTokens || 0;
      providerDayMap.set(row.provider, current);
    }

    // One row per provider identifier. Multiple versions can share an identifier;
    // prefer the row budgeting resolves: active first, then enabled.
    const configByIdentifier = new Map<string, any>();
    for (const config of providerConfigs ?? []) {
      const existing = configByIdentifier.get(config.identifier);
      if (!existing || configPreference(config) < configPreference(existing)) {
        configByIdentifier.set(config.identifier, config);
      }
    }

    const providersWithSpend = new Set([
      ...providerMonthMap.keys(),
      ...providerDayMap.keys(),
    ]);
    // An active provider is shown unless it was switched off. Non-active
    // providers only get their own row when they are enabled and have a cap or
    // spend — otherwise they are disabled/removed and belong in the
    // `__other__` bucket. A switched-off Primary keeps `isActive` so that
    // re-enabling restores it, but it no longer serves calls.
    const usageConfigs = Array.from(configByIdentifier.values()).filter((config: any) => {
      if (config.isActive) return config.enabled !== false;
      const hasCap =
        config.budgetMonthlyCap != null || config.budgetDailyCap != null;
      return (
        config.enabled === true &&
        (hasCap || providersWithSpend.has(config.identifier))
      );
    });

    const listedProviders = new Set(
      usageConfigs.map((config: any) => config.identifier),
    );
    const removedMonthly = Array.from(providerMonthMap.entries())
      .filter(([provider]) => !listedProviders.has(provider))
      .reduce((sum, [, sums]) => sum + sums.costUsd, 0);
    const removedDaily = Array.from(providerDayMap.entries())
      .filter(([provider]) => !listedProviders.has(provider))
      .reduce((sum, [, sums]) => sum + sums.costUsd, 0);
    const providerRows = [
      ...usageConfigs.map((config: any) => ({
        provider: config.identifier as string,
        monthlySpendRaw: providerMonthMap.get(config.identifier)?.costUsd ?? 0,
        dailySpendRaw: providerDayMap.get(config.identifier)?.costUsd ?? 0,
        monthlyCap: config.budgetMonthlyCap ?? null,
        dailyCap: config.budgetDailyCap ?? null,
      })),
      ...(removedMonthly > 0 || removedDaily > 0
        ? [{
            provider: '__other__',
            monthlySpendRaw: removedMonthly,
            dailySpendRaw: removedDaily,
            monthlyCap: null,
            dailyCap: null,
          }]
        : []),
    ];
    const providerCosts = reconcileUsdCents(
      providerRows.map((row) => row.monthlySpendRaw),
      monthlySpendRaw,
    );
    const byProvider = providerRows.map((row, index) => {
      const monthly = providerCosts[index];
      const daily = roundUsd(row.dailySpendRaw);
      return {
        provider: row.provider,
        monthlySpendUsd: monthly,
        dailySpendUsd: daily,
        monthlyCap: row.monthlyCap,
        dailyCap: row.dailyCap,
        remainingMonthly:
          row.monthlyCap != null ? Math.max(0, row.monthlyCap - monthly) : null,
        remainingDaily:
          row.dailyCap != null ? Math.max(0, row.dailyCap - daily) : null,
      };
    });

    // The org-wide ceiling, in the shape the dashboard/usage widgets already render.
    const budget =
      orgBudget && (orgBudget.monthlyCap != null || orgBudget.dailyCap != null)
        ? {
            monthlyCap: orgBudget.monthlyCap,
            dailyCap: orgBudget.dailyCap,
            remainingMonthly:
              orgBudget.monthlyCap != null ? Math.max(0, orgBudget.monthlyCap - monthlySpend) : null,
            remainingDaily:
              orgBudget.dailyCap != null ? Math.max(0, orgBudget.dailyCap - dailySpend) : null,
          }
        : null;

    return {
      byScope,
      byProvider,
      totalSpendUsd: totalSpend,
      monthlySpendUsd: monthlySpend,
      dailySpendUsd: dailySpend,
      budget,
    };
  }

  // ── AISettingsAudit ──

  private _sanitizeAuditDetail(detail: any): any {
    const SENSITIVE_KEYS = ['apiKey', 'api_key', 'apikey', 'secret', 'password', 'token', 'credential', 'auth', 'key'];
    const isSensitiveKey = (key: string) => {
      const lowerKey = key.toLowerCase();
      return SENSITIVE_KEYS.some(sk => lowerKey === sk || lowerKey.startsWith(sk) || lowerKey.endsWith(sk));
    };
    if (Array.isArray(detail)) {
      return detail.map((item) => this._sanitizeAuditDetail(item));
    }
    if (typeof detail !== 'object' || detail === null) {
      return detail;
    }

    const sanitized: Record<string, any> = {};
    const sensitiveFieldName =
      (typeof detail.field === 'string' && isSensitiveKey(detail.field)) ||
      (typeof detail.name === 'string' && isSensitiveKey(detail.name));

    for (const [key, value] of Object.entries(detail)) {
      if (isSensitiveKey(key)) {
        sanitized[key] = '[REDACTED]';
      } else if (
        sensitiveFieldName &&
        ['value', 'oldValue', 'newValue', 'before', 'after', 'previous', 'next'].includes(key)
      ) {
        sanitized[key] = '[REDACTED]';
      } else if (typeof value === 'object' && value !== null) {
        sanitized[key] = this._sanitizeAuditDetail(value);
      } else {
        sanitized[key] = value;
      }
    }

    return sanitized;
  }

  getAuditLogs(limit = 100, offset = 0) {
    return this._repository.getAuditLogs(limit, offset);
  }

  createAuditLog(data: { userId?: string; action: string; detail?: string }) {
    let sanitizedDetail: any;
    if (data.detail) {
      try {
        sanitizedDetail = this._sanitizeAuditDetail(JSON.parse(data.detail));
      } catch {
        sanitizedDetail = {
          parseError: 'invalid_json',
          raw: '[UNPARSABLE_DETAIL_REDACTED]',
        };
      }
    }
    return this._repository.createAuditLog({
      ...data,
      detail: sanitizedDetail ? JSON.stringify(sanitizedDetail) : undefined,
    });
  }

  // ── AIOrgProviderConfig ──

  getOrgProviderConfigs(organizationId: string) {
    return this._repository.getOrgProviderConfigs(organizationId);
  }

  getAllOrgIds() {
    return this._repository.getAllOrgIds();
  }

  getOrgProviderConfig(organizationId: string, identifier: string) {
    return this._repository.getOrgProviderConfig(organizationId, identifier);
  }

  async upsertOrgProviderConfig(
    organizationId: string,
    identifier: string,
    data: {
      enabled?: boolean;
      credentials?: Record<string, string>;
      defaultModel?: string;
      reasoningModel?: string;
      extraConfig?: Record<string, any>;
    },
  ) {
    let extraConfig: string | undefined;
    if (data.extraConfig !== undefined) {
      if (typeof data.extraConfig === 'string') {
        try {
          JSON.parse(data.extraConfig);
          extraConfig = data.extraConfig;
        } catch {
          throw new Error('extraConfig must be a valid JSON string');
        }
      } else if (typeof data.extraConfig === 'object') {
        extraConfig = JSON.stringify(data.extraConfig);
      }
    }

    // 3.9: per-org AIOrgProviderConfig rows are read back at runtime by
    // OrgAiSettingsService / OrgMediaProviderSettingsService via EncryptionService,
    // so the admin write goes through the same service for symmetry. Note this is a
    // no-op in crypto terms: EncryptionService.encrypt delegates to
    // AuthService.fixedEncryption (encryption.service.ts) — both share one
    // getEncryptionKey(), so the two routes do NOT diverge even when a dedicated
    // ENCRYPTION_KEY is set. It is "same key behind two routes"; keeping this call
    // on EncryptionService is convention, not correctness.
    const encryptedCredentials = data.credentials
      ? this._encryption.encrypt(JSON.stringify(data.credentials))
      : undefined;

    return this._repository.upsertOrgProviderConfig(organizationId, identifier, {
      ...data,
      credentials: encryptedCredentials,
      extraConfig,
    });
  }

  deleteOrgProviderConfig(organizationId: string, identifier: string) {
    return this._repository.deleteOrgProviderConfig(organizationId, identifier);
  }

  // ── AIBrandProfile ──

  getBrandProfile(organizationId: string, brandId?: string) {
    return brandId
      ? this._brands.getBrand(organizationId, brandId)
      : this._brands.getDefaultBrand(organizationId);
  }

  async upsertBrandProfile(organizationId: string, data: unknown) {
    return this._brands.upsertDefaultBrand(
      organizationId,
      validateBrandProfileData(data),
    );
  }

  // ── AIPromptTemplate ──

  getPromptTemplates(organizationId?: string | null) {
    return this._repository.getPromptTemplates(organizationId);
  }

  upsertPromptTemplate(
    organizationId: string | null,
    key: string,
    content: string,
  ) {
    return this._repository.upsertPromptTemplate(organizationId, key, content);
  }

  deletePromptTemplate(organizationId: string | null, key: string) {
    return this._repository.deletePromptTemplate(organizationId, key);
  }

  // ── AIMediaJob ──

  createMediaJob(data: CreateMediaJobData) {
    return this._repository.createMediaJob(data);
  }

  createMediaJobIdempotently(data: CreateMediaJobData & { idempotencyKey: string }) {
    return this._repository.createMediaJobIdempotently(data);
  }

  getMediaJobByIdempotencyKey(organizationId: string, idempotencyKey: string) {
    return this._repository.getMediaJobByIdempotencyKey(organizationId, idempotencyKey);
  }

  createMediaJobWithinVideoExportLimit(data: {
    organizationId: string;
    userId?: string;
    provider: string;
    operation: string;
    status?: string;
    artifactUrl?: string;
    provenance?: string;
    costUsd?: number;
    creditType?: string;
    error?: string;
    folderId?: string | null;
    model?: string | null;
    version?: string | null;
    inputJson?: string | null;
    idempotencyKey?: string;
    designId?: string | null;
    designTarget?: string | null;
  }) {
    return this._repository.createMediaJobWithinVideoExportLimit(data);
  }

  updateMediaJob(
    organizationId: string,
    id: string,
    data: {
      status?: string;
      artifactUrl?: string | null;
      provenance?: string;
      costUsd?: number;
      error?: string | null;
      folderId?: string | null;
      model?: string | null;
      version?: string | null;
      inputJson?: string | null;
      extraArtifactsJson?: string | null;
      extraBatchPending?: boolean;
      postCompletionState?: string | null;
      creditType?: string | null;
      updatedAt?: Date;
    },
  ) {
    return this._repository.updateMediaJob(organizationId, id, data);
  }

  getMediaJobs(organizationId: string, limit = 50) {
    return this._repository.getMediaJobs(organizationId, limit);
  }

  async getMediaJobsWithCounts(
    organizationId: string,
    limit = 20,
    opts: {
      status?: string;
      provider?: string;
      cursor?: string;
      designId?: string;
    } = {}
  ) {
    const [jobs, counts] = await Promise.all([
      this._repository.getMediaJobs(organizationId, limit, opts),
      // Counts stay unfiltered on purpose: they're the queue's headline totals,
      // so they must not change as you filter the list beneath them.
      this._repository.getMediaJobStatusCounts(organizationId),
    ]);
    return { jobs, counts };
  }

  getMediaJobsByProvider(organizationId: string, provider: string, limit = 50) {
    return this._repository.getMediaJobsByProvider(organizationId, provider, limit);
  }

  getMediaJobById(organizationId: string, id: string) {
    return this._repository.getMediaJobById(organizationId, id);
  }

  // See AiSettingsRepository.getMediaJobByIdUnscoped — job-id-only entry points only.
  getMediaJobByIdUnscoped(id: string) {
    return this._repository.getMediaJobByIdUnscoped(id);
  }

  // §3.1: atomic status-transition claim — see AiSettingsRepository.claimMediaJobStatus.
  claimMediaJobStatus(
    organizationId: string,
    id: string,
    from: string[],
    to: string,
    patch?: {
      artifactUrl?: string | null;
      error?: string | null;
      inputJson?: string | null;
      folderId?: string | null;
      extraArtifactsJson?: string | null;
    },
  ) {
    return this._repository.claimMediaJobStatus(organizationId, id, from, to, patch);
  }

  getPendingMediaJobs(limit = 100) {
    return this._repository.getPendingMediaJobs(limit);
  }

  // Completed chargeable local renders still owing a usage credit.
  getUnmeteredCompletedRenderJobs(limit = 100) {
    return this._repository.getUnmeteredCompletedRenderJobs(limit);
  }

  // Flag a pending chargeable render as owing a usage credit (idempotent).
  markMediaJobCreditDue(id: string) {
    return this._repository.markMediaJobCreditDue(id);
  }

  // Clear the credit-due flag once the credit is durably recorded (idempotent).
  clearMediaJobCreditDue(organizationId: string, id: string) {
    return this._repository.clearMediaJobCreditDue(organizationId, id);
  }

  // §6.2 crash-recovery: completed primary jobs whose extra-artifact fan-out never finished.
  getPendingExtraArtifactBatches(limit = 20) {
    return this._repository.getPendingExtraArtifactBatches(limit);
  }

  // §6.2 crash-recovery: CAS on the durable batch plan — exactly one caller advances it.
  claimExtraArtifactBatchState(
    organizationId: string,
    id: string,
    expectedJson: string,
    nextJson: string,
  ) {
    return this._repository.claimExtraArtifactBatchState(
      organizationId,
      id,
      expectedJson,
      nextJson,
    );
  }

  clearExtraArtifactBatch(organizationId: string, id: string) {
    return this._repository.clearExtraArtifactBatch(organizationId, id);
  }

  getPendingPostCompletionJobs(limit = 20) {
    return this._repository.getPendingPostCompletionJobs(limit);
  }

  claimPostCompletionState(
    organizationId: string,
    id: string,
    expectedState: string,
    nextState: string,
  ) {
    return this._repository.claimPostCompletionState(
      organizationId,
      id,
      expectedState,
      nextState,
    );
  }

  clearPostCompletionState(organizationId: string, id: string) {
    return this._repository.clearPostCompletionState(organizationId, id);
  }

  // §3.1 crash-recovery: list rows stranded in the transient `landing` state the
  // lifecycle service resumes (reuse a stored artifact / re-drive a local render / poll).
  getStaleLandingJobs(cutoff: Date, limit = 100) {
    return this._repository.getStaleLandingJobs(cutoff, limit);
  }

  // §3.1 crash-recovery: atomically finalize a stale landing row from an artifact its
  // interrupted completion already wrote.
  completeMediaJobFromArtifact(
    organizationId: string,
    id: string,
    from: string[],
    artifactUrl: string,
    patch?: {
      extraArtifactsJson?: string;
      extraBatchPending?: boolean;
      postCompletionState?: string;
    },
  ) {
    return this._repository.completeMediaJobFromArtifact(
      organizationId,
      id,
      from,
      artifactUrl,
      patch,
    );
  }

  // §3.1 crash-recovery: atomically fail a stale landing row that cannot be resumed.
  failMediaJobFromStatuses(
    organizationId: string,
    id: string,
    from: string[],
    error: string,
  ) {
    return this._repository.failMediaJobFromStatuses(organizationId, id, from, error);
  }

  // ── AIPromptLibraryItem ──

  getPromptLibraryItems(organizationId: string) {
    return this._repository.getPromptLibraryItems(organizationId);
  }

  createPromptLibraryItem(data: {
    organizationId: string;
    title: string;
    content: string;
  }) {
    return this._repository.createPromptLibraryItem(data);
  }

  deletePromptLibraryItem(id: string, organizationId: string) {
    return this._repository.deletePromptLibraryItem(id, organizationId);
  }

  // ── AIContentIndex (Phase 5 RAG — wrappers will be added then) ──

  async upsertContentIndex(data: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    chunkIndex: number;
    contentHash: string;
    chunk?: string;
  }) {
    if (typeof data.contentHash !== 'string' || data.contentHash.length < 8) {
      throw new Error('contentHash must be at least 8 characters');
    }
    return this._repository.upsertContentIndex(data);
  }
}
