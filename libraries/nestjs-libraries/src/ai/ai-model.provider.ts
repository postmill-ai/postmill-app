import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { OutputParserException } from '@langchain/core/output_parsers';
import { ensureConfig, mergeConfigs } from '@langchain/core/runnables';
import { ChatOpenAI } from '@langchain/openai';
import { interopSafeParse, isInteropZodSchema } from '@langchain/core/utils/types';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import {
  type AICapabilities,
  type AIScope,
} from './ai-provider.interface';
import { ProviderKernel, ProviderUpstreamError, upstreamErrorFromUnknown } from '@postmill-ai/provider-kernel';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from './ai-settings.manager';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import type { ImageModel, LanguageModel } from './ai-provider.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { DefaultsResolutionService } from './defaults/defaults-resolution.service';
import { SCOPE_TO_CATEGORY } from './defaults/default-categories';

import { CapabilityNotAvailable, BudgetExceeded, GuardrailViolation } from './governance/errors';
import { TelemetryService } from './governance/telemetry.service';
import { ProviderHealthService } from './governance/provider-health.service';
import { CircuitBreakerService, circuitBreakerKey } from './governance/circuit-breaker.service';
import { BudgetService } from './governance/budget.service';
import { GuardrailService } from './governance/guardrail.service';
import { SemanticCacheService } from './governance/semantic-cache.service';
import { ModelRouterService } from './governance/model-router.service';
import { PROMPT_CONSTANTS } from './prompt-constants.const';
import { truncateContent } from '@reaatech/context-window-planner';

interface SurfaceDefaults {
  textModel: string;
  imageModel?: string;
  temperature?: number;
}

const PROVIDER_PRICING: Record<string, { inputPer1K: number; outputPer1K: number }> = {
  openai: { inputPer1K: 0.00015, outputPer1K: 0.0006 },
  anthropic: { inputPer1K: 0.00025, outputPer1K: 0.00125 },
  google: { inputPer1K: 0.0001, outputPer1K: 0.0004 },
  groq: { inputPer1K: 0.00024, outputPer1K: 0.00072 },
  mistral: { inputPer1K: 0.0001, outputPer1K: 0.0003 },
  cohere: { inputPer1K: 0.00025, outputPer1K: 0.001 },
  deepseek: { inputPer1K: 0.00014, outputPer1K: 0.00028 },
  togetherai: { inputPer1K: 0.0002, outputPer1K: 0.0004 },
  fireworks: { inputPer1K: 0.0002, outputPer1K: 0.0006 },
  // Hubs pass through upstream provider pricing — approximate with the OpenAI
  // rates (already the generic fallback in _estimateCost).
  gateway: { inputPer1K: 0.00015, outputPer1K: 0.0006 },
  openrouter: { inputPer1K: 0.00015, outputPer1K: 0.0006 },
};

const SURFACE_DEFAULTS: Record<AIScope, SurfaceDefaults> = {
  utility: { textModel: 'gpt-4.1', imageModel: 'chatgpt-image-latest' },
  generator: { textModel: 'gpt-4.1', imageModel: 'chatgpt-image-latest', temperature: 0.7 },
  agent: { textModel: 'gpt-5.2' },
  mcp: { textModel: 'gpt-4.1' },
};

export interface ReasoningOptions {
  reasoning?: boolean;
}

export interface ResolvedConfig {
  adapter: any;
  modelId: string;
  creds: Record<string, string>;
  providerId: string;
  version?: string;
  defaultSurface?: SurfaceDefaults;
  settings?: any;
}

const MAX_RETRIES = 3;

// Upstream (the org's OpenAI / Gemini / … account) failures must reach the
// HTTP layer as a typed ProviderUpstreamError, never as the SDK's raw
// APICallError: that one carries `statusCode` + `message`, which Nest's
// default handler replays as OUR status — a provider 401 logged the user out,
// a provider 429 showed Postmill's own "too many requests" toast. Anything
// that is not an upstream failure (budget, guardrails, config) passes through.
function toProviderError(
  err: unknown,
  providerId: string,
  adapter: { name?: string } | undefined,
  version?: string,
): unknown {
  return (
    upstreamErrorFromUnknown(
      {
        domain: 'ai',
        providerId,
        providerName: adapter?.name || providerId,
        ...(version ? { version } : {}),
      },
      err,
    ) ?? err
  );
}

// Only a provider OUTAGE may open the circuit breaker. Account problems (the
// org's revoked key, exhausted quota, rate limiting), bad requests, and local
// failures (e.g. "AI returned invalid JSON") say nothing about provider health
// and must never pause that provider — least of all for other organizations.
function countsTowardBreaker(err: unknown): boolean {
  return (
    err instanceof ProviderUpstreamError &&
    (err.kind === 'unavailable' || err.kind === 'timeout')
  );
}

// #1621 makes `checkBudget` admit a lease and adds `releaseReservation`. Until
// that lands the release budget service has neither, so the deferred sites below
// settle whichever API is present without pulling that feature into this change.
type BudgetCheckWithReservation = {
  allowed: boolean;
  reason?: string;
  provider?: string;
  reservationId?: string;
};

const CONTEXT_WINDOW_LIMITS: Record<string, number> = {
  'gpt-4.1': 32000,
  'gpt-5.2': 32000,
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4': 8192,
  'gpt-3.5-turbo': 4096,
  'claude-3-5-sonnet': 200000,
  'claude-3-opus': 200000,
  'claude-3-haiku': 200000,
  'claude-3-sonnet': 200000,
  'gemini-2.0-flash': 32000,
  'gemini-1.5-pro': 128000,
  'gemini-1.5-flash': 128000,
  'grok-2': 32000,
  'grok-2-vision': 32000,
  'deepseek-chat': 32000,
  'deepseek-r1': 32000,
  'mixtral-8x7b': 32000,
  'mistral-large': 32000,
  'command-r': 128000,
  'command-r-plus': 128000,
};

const AI_NOT_CONFIGURED_MESSAGE =
  'AI is not configured for this organization. Go to Settings → AI to configure a provider.';

/**
 * Best-effort media type for a remote image URL, from its path extension.
 * Unrecognized (or extensionless) URLs keep the historical `image/png` —
 * adapters only use the type to label the payload, not to transcode it.
 */
const imageMediaTypeFromUrl = (imageUrl: string): string => {
  const ext = /\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.exec(imageUrl)?.[1]?.toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return 'image/png';
  }
};

@Injectable()
export class AIModelProvider {
  private readonly _logger = new Logger(AIModelProvider.name);

  constructor(
    private readonly _aiSettings: AiSettingsService,
    private readonly _orgAiSettings: OrgAiSettingsService,
    private readonly _aiSettingsManager: AiSettingsManager,
    private readonly _telemetry: TelemetryService,
    private readonly _health: ProviderHealthService,
    private readonly _budget: BudgetService,
    private readonly _guardrails: GuardrailService,
    private readonly _brands: BrandsService,
    private readonly _resolution: ProviderResolutionService,
    private readonly _defaultsResolution: DefaultsResolutionService,
    @Inject(PROVIDER_KERNEL) private readonly _kernel: ProviderKernel,
    private readonly _semanticCache?: SemanticCacheService,
    private readonly _modelRouter?: ModelRouterService,
    private readonly _circuitBreaker: CircuitBreakerService = new CircuitBreakerService(),
  ) {
    this._semanticCache?.setModelProvider(this);
  }

  private async _routeModel(scope: AIScope, orgId: string | undefined, configuredModel: string): Promise<string> {
    if (!this._modelRouter) return configuredModel;
    try {
      const result = await this._modelRouter.resolveModel(scope, orgId, configuredModel);
      return result.modelId || configuredModel;
    } catch {
      return configuredModel;
    }
  }

  private _ensureTelemetryConfigured(settings: any): void {
    if (settings?.observability) {
      this._telemetry.configure(settings.observability, settings.secretSettings);
    }
  }

  private _resolveAI(
    providerId: string,
    options: { version?: string; credentials?: Record<string, string>; orgId?: string } = {},
  ): any {
    try {
      return this._resolution.resolveAI(providerId, {
        version: options.version,
        credentials: options.credentials ?? {},
        orgId: options.orgId,
      });
    } catch {
      // Unknown/unregistered provider — preserve the legacy registry.getAdapter
      // semantics (undefined), letting callers surface a friendly message.
      return undefined;
    }
  }

  private async _credentialsForProvider(
    orgId: string,
    providerId: string,
    version?: string,
  ): Promise<Record<string, string> | null> {
    const config = await this._orgAiSettings.getByIdentifier(orgId, providerId, version);
    return config?.credentials ?? null;
  }

  private _parseProviderRef(ref: string): { providerId: string; version?: string } {
    const at = ref.lastIndexOf('@');
    if (at === -1) return { providerId: ref, version: 'v1' };
    return {
      providerId: ref.slice(0, at),
      version: ref.slice(at + 1) || 'v1',
    };
  }

  private _hasRequiredCredentials(config: ResolvedConfig): boolean {
    const requiredFields = config.adapter.credentialFields.filter((field: any) => field.required);
    return requiredFields.every((field: any) => {
      const value = config.creds[field.key];
      return typeof value === 'string' && value.trim().length > 0;
    });
  }

  private async _resolveConfig(scope: AIScope, _orgId?: string, options?: ReasoningOptions): Promise<ResolvedConfig> {
    const settings = await this._aiSettingsManager.getSettings();
    this._ensureTelemetryConfigured(settings);

    const orgId = _orgId;

    // The per-org category default is the primary resolution path (no kill switch —
    // v1.0.0 removed the legacy scopeModels chain).
    if (orgId) {
      const category = options?.reasoning ? 'high-reasoning' : SCOPE_TO_CATEGORY[scope];
      const defaultModel = await this._defaultsResolution.resolve('ai', category, orgId);
      if (defaultModel) {
        const adapter = this._resolveAI(defaultModel.providerId, {
          version: defaultModel.version,
          credentials: {},
          orgId,
        });
        if (adapter) {
          const aiSettings = await this._orgAiSettings.getActiveProvider(orgId);
          const creds =
            aiSettings?.identifier === defaultModel.providerId
              ? aiSettings.credentials
              : await this._credentialsForProvider(orgId, defaultModel.providerId, defaultModel.version);

          if (creds) {
            const resolvedConfig = {
              adapter,
              modelId: await this._routeModel(scope, orgId, defaultModel.model || SURFACE_DEFAULTS[scope].textModel),
              creds,
              providerId: defaultModel.providerId,
              version: defaultModel.version,
              defaultSurface: SURFACE_DEFAULTS[scope],
              settings,
            };
            if (this._hasRequiredCredentials(resolvedConfig)) {
              return resolvedConfig;
            }
          }
        }
      }
    }

    const orgActive = orgId
      ? await this._orgAiSettings.getActiveProvider(orgId)
      : null;

    // No per-org active AI provider ⟹ AI is OFF for this org. The pre-v3.6.0
    // env-OPENAI_API_KEY fallback was removed (v3.6.3): a deployment's env key
    // must NEVER be silently used as a tenant's AI. Callers
    // (resolveConfigForScope) get null and surface "AI not configured"; the UI
    // routes the user to Settings → AI to configure a provider.
    if (!orgActive) {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }

    const selectedProviderId = orgActive.identifier;
    const adapter = this._resolveAI(selectedProviderId, {
      version: orgActive.version,
      credentials: orgActive.credentials,
      orgId,
    });
    if (!adapter) {
      throw new Error(
        `AI provider adapter "${selectedProviderId}" is not registered. ` +
        `Available providers: ${this._kernel.listManifests('ai').map((m) => m.providerId).join(', ')}`,
      );
    }

    const baseModel = options?.reasoning
      ? (orgActive.reasoningModel || orgActive.defaultModel || SURFACE_DEFAULTS[scope].textModel)
      : (orgActive.defaultModel || SURFACE_DEFAULTS[scope].textModel);
    const selectedModel = await this._routeModel(scope, orgId, baseModel);

    const resolvedConfig = {
      adapter,
      modelId: selectedModel,
      creds: orgActive.credentials || {},
      providerId: selectedProviderId,
      version: orgActive.version ?? 'v1',
      defaultSurface: SURFACE_DEFAULTS[scope],
      settings,
    };

    if (!this._hasRequiredCredentials(resolvedConfig)) {
      throw new Error(
        `AI provider "${selectedProviderId}" is missing required credentials for this organization. ` +
        `Go to Settings → AI to configure it.`,
      );
    }

    return resolvedConfig;
  }

  private async _resolveWithRetry(scope: AIScope, orgId?: string, options?: ReasoningOptions): Promise<ResolvedConfig> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const config = await this._resolveConfig(scope, orgId, options);
        return config;
      } catch (err) {
        if (err instanceof BudgetExceeded || err instanceof GuardrailViolation) {
          throw err;
        }
        lastError = err as Error;
        if (attempt < MAX_RETRIES) {
          const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
    throw lastError || new Error('Failed to resolve AI config');
  }

  /**
   * Resolve the org config to use for a fallback provider. The active provider's
   * credentials/defaultModel only apply when the active provider IS the configured
   * fallback; otherwise fetch the fallback provider's own org config by
   * identifier+version — sending the active provider's key to a different
   * provider is a guaranteed 401, and its defaultModel may be a hub-prefixed ID
   * foreign to the fallback provider.
   */
  private async _fallbackProviderConfig(
    orgId: string | undefined,
    fallbackRef: { providerId: string; version?: string },
  ): Promise<{ isActiveProvider: boolean; config: any | null }> {
    const orgActive = orgId ? await this._orgAiSettings.getActiveProvider(orgId) : null;
    if (orgActive?.identifier === fallbackRef.providerId) {
      return { isActiveProvider: true, config: orgActive };
    }
    const own = orgId
      ? await this._orgAiSettings.getByIdentifier(orgId, fallbackRef.providerId, fallbackRef.version)
      : null;
    return { isActiveProvider: false, config: own };
  }

  private _isGovernanceError(err: unknown): boolean {
    return err instanceof BudgetExceeded || err instanceof GuardrailViolation;
  }

  /**
   * #1621 adds in-flight budget leases (`checkBudget` returns `reservationId`,
   * `releaseReservation` frees it). Until it lands neither exists on the release
   * budget service, so this no-ops there and settles the lease once the API is
   * present. A failed primary attempt must never keep its lease while the
   * fallback reserves another.
   */
  private async _releaseBudgetReservation(reservationId?: string): Promise<void> {
    if (!reservationId) return;
    const budget = this._budget as unknown as {
      releaseReservation?: (id?: string) => Promise<void>;
    };
    await budget.releaseReservation?.(reservationId);
  }

  private _circuitOpenError(config: ResolvedConfig): ProviderUpstreamError {
    // The breaker opened because the provider kept failing — still the
    // provider's problem (retryable), never a Postmill 500.
    return new ProviderUpstreamError(
      {
        domain: 'ai',
        providerId: config.providerId,
        providerName: config.adapter?.name || config.providerId,
        ...(config.version ? { version: config.version } : {}),
      },
      'unavailable',
      'paused after repeated failures (circuit breaker open) — retry in a moment',
    );
  }

  /**
   * Build the configured fallback provider for an operation that already
   * resolved its primary config. Returning null means there is no usable
   * fallback (unset, same provider, unregistered, missing org credentials, or
   * breaker open), so callers should surface the primary failure unchanged.
   *
   * Credentials must come from the fallback provider's OWN org config: the
   * active provider's key would 401, and `{}` would let an SDK read a
   * deployment env key (KAN-1230). Fail closed instead.
   */
  private async _fallbackConfigFor(
    config: ResolvedConfig,
    scope: AIScope,
    orgId?: string,
  ): Promise<ResolvedConfig | null> {
    const globalSettings = config.settings || await this._aiSettingsManager.getSettings();
    const fallbackProvider = globalSettings?.fallbackProvider;
    if (!fallbackProvider || fallbackProvider === config.providerId) return null;

    const fallbackRef = this._parseProviderRef(fallbackProvider);
    const { config: fallbackOrgConfig } = await this._fallbackProviderConfig(orgId, fallbackRef);
    const fallbackCreds = fallbackOrgConfig?.credentials || {};
    const fallbackAdapter = this._resolveAI(fallbackRef.providerId, {
      version: fallbackRef.version,
      credentials: fallbackCreds,
      orgId,
    });
    if (!fallbackAdapter) return null;

    const fallbackConfig: ResolvedConfig = {
      adapter: fallbackAdapter,
      modelId: fallbackOrgConfig?.defaultModel || SURFACE_DEFAULTS[scope].textModel,
      creds: fallbackCreds,
      providerId: fallbackProvider,
      version: fallbackRef.version,
      defaultSurface: SURFACE_DEFAULTS[scope],
      settings: globalSettings,
    };

    if (!this._hasRequiredCredentials(fallbackConfig)) {
      this._logger.warn(
        `Skipping AI fallback provider "${fallbackProvider}" for scope "${scope}": ` +
        `the organization has not configured its required credentials.`,
      );
      return null;
    }
    if (!this._circuitBreaker.canAttempt(circuitBreakerKey(orgId, fallbackRef.providerId))) {
      return null;
    }
    return fallbackConfig;
  }

  private _combineFallbackError(
    scope: AIScope,
    primaryErr: unknown,
    fallbackErr: unknown,
  ): Error {
    const combined =
      `AI provider call failed for scope "${scope}" ` +
      `(primary: ${(primaryErr as Error).message}; ` +
      `fallback: ${(fallbackErr as Error).message})`;
    // Keep the primary's classification so the response is still the
    // provider's failure (502 + kind), with both attempts in the text.
    if (primaryErr instanceof ProviderUpstreamError) {
      return ProviderUpstreamError.fromAttributedText(primaryErr.ctx, combined, primaryErr.kind);
    }
    return new Error(combined);
  }

  private async _withFallback<T>(
    fn: (config: ResolvedConfig) => Promise<T>,
    scope: AIScope,
    orgId?: string,
    options?: ReasoningOptions,
    deferSuccessAccounting = false,
  ): Promise<T> {
    let attemptedFallbackProvider: string | null = null;
    try {
      const config = await this._resolveWithRetry(scope, orgId, options);

      let primaryErr: unknown;
      const primaryKey = circuitBreakerKey(orgId, config.providerId);
      if (this._circuitBreaker.canAttempt(primaryKey)) {
        try {
          const result = await fn(config);
          // Model construction is not a provider request. Deferred callers
          // record success only when doGenerate/doStream/invoke/stream succeeds.
          if (!deferSuccessAccounting) {
            this._circuitBreaker.recordSuccess(primaryKey);
          }
          return result;
        } catch (err) {
          primaryErr = toProviderError(err, config.providerId, config.adapter, config.version);
          this._health.recordError(config.providerId);
          if (countsTowardBreaker(primaryErr)) {
            this._circuitBreaker.recordFailure(primaryKey);
          }
        }
      } else {
        primaryErr = this._circuitOpenError(config);
      }

      const fallbackConfig = await this._fallbackConfigFor(config, scope, orgId);
      if (fallbackConfig) {
        attemptedFallbackProvider = fallbackConfig.providerId;
        const fallbackKey = circuitBreakerKey(orgId, fallbackConfig.providerId);
        try {
          const result = await fn(fallbackConfig);
          if (!deferSuccessAccounting) {
            this._circuitBreaker.recordSuccess(fallbackKey);
          }
          return result;
        } catch (fallbackErrRaw) {
          const fallbackErr = toProviderError(
            fallbackErrRaw,
            fallbackConfig.providerId,
            fallbackConfig.adapter,
            fallbackConfig.version,
          );
          if (countsTowardBreaker(fallbackErr)) {
            this._circuitBreaker.recordFailure(fallbackKey);
          }
          if (this._isGovernanceError(primaryErr)) {
            throw primaryErr;
          }
          throw this._combineFallbackError(scope, primaryErr, fallbackErr);
        }
      }
      throw primaryErr;
    } catch (err) {
      if (attemptedFallbackProvider) {
        this._health.recordError(attemptedFallbackProvider);
      }
      throw err;
    }
  }

  /**
   * Run a deferred provider operation (LanguageModel doGenerate/doStream or
   * LangChain invoke/stream) with the same primary → fallback → accounting
   * contract as immediate generation. `execute` must perform its own budget
   * check and build the model for the config it is handed.
   */
  private async _withDeferredFallback<T>(
    primaryConfig: ResolvedConfig,
    execute: (config: ResolvedConfig) => Promise<T>,
    scope: AIScope,
    orgId?: string,
  ): Promise<T> {
    let primaryErr: unknown;

    // BYOK keys are per organization: org A's revoked key or outage must not
    // pause this provider for org B (KAN-974's contract).
    const primaryKey = circuitBreakerKey(orgId, primaryConfig.providerId);
    if (this._circuitBreaker.canAttempt(primaryKey)) {
      try {
        const result = await execute(primaryConfig);
        this._circuitBreaker.recordSuccess(primaryKey);
        this._health.recordSuccess(primaryConfig.providerId);
        return result;
      } catch (err) {
        primaryErr = toProviderError(err, primaryConfig.providerId, primaryConfig.adapter, primaryConfig.version);
        this._health.recordError(primaryConfig.providerId);
        if (countsTowardBreaker(primaryErr)) {
          this._circuitBreaker.recordFailure(primaryKey);
        }
      }
    } else {
      primaryErr = this._circuitOpenError(primaryConfig);
    }

    const fallbackConfig = await this._fallbackConfigFor(primaryConfig, scope, orgId);
    if (fallbackConfig) {
      const fallbackKey = circuitBreakerKey(orgId, fallbackConfig.providerId);
      try {
        const result = await execute(fallbackConfig);
        this._circuitBreaker.recordSuccess(fallbackKey);
        this._health.recordSuccess(fallbackConfig.providerId);
        return result;
      } catch (fallbackErrRaw) {
        const fallbackErr = toProviderError(
          fallbackErrRaw,
          fallbackConfig.providerId,
          fallbackConfig.adapter,
          fallbackConfig.version,
        );
        this._health.recordError(fallbackConfig.providerId);
        if (countsTowardBreaker(fallbackErr)) {
          this._circuitBreaker.recordFailure(fallbackKey);
        }
        if (this._isGovernanceError(primaryErr)) {
          throw primaryErr;
        }
        throw this._combineFallbackError(scope, primaryErr, fallbackErr);
      }
    }

    throw primaryErr;
  }

  // The scope image model: prefer the org's resolved `text-to-image` media
  // default when it belongs to the config's provider (a hub-only org pins its
  // image model through media defaults — the hardcoded surface default is an
  // OpenAI model ID). Only same-provider defaults apply: a media default owned
  // by another provider carries a model ID foreign to this adapter.
  private async _resolveImageModelId(config: ResolvedConfig, orgId?: string): Promise<string> {
    if (orgId) {
      try {
        const mediaDefault = await this._defaultsResolution.resolve('media', 'text-to-image', orgId);
        if (mediaDefault?.model && mediaDefault.providerId === config.providerId) {
          return mediaDefault.model;
        }
      } catch {
        // Resolution failure must not break image generation — fall through.
      }
    }
    if (config.defaultSurface?.imageModel) {
      return config.defaultSurface.imageModel;
    }
    return config.modelId;
  }

  async languageModel(scope: AIScope, orgId?: string, options?: ReasoningOptions): Promise<LanguageModel> {
    return this._withFallback(
      async (config) => {
        const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
        if (!budgetCheck.allowed) {
          throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
        }

        return this._telemetry.startSpan(
          'ai.languageModel',
          async (span) => {
            span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
            span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
            if (orgId) span.setAttribute('ai.organizationId', orgId);
            const model = config.adapter.createLanguageModel(config.creds, config.modelId, {
              temperature: config.defaultSurface?.temperature,
            });
            return this._wrapLanguageModelWithBudget(model, config, span, scope, orgId);
          },
          { 'ai.scope': scope },
        );
      },
      scope,
      orgId,
      options,
      true,
    );
  }

  async governedLanguageModel(
    scope: AIScope,
    orgId?: string,
    options?: ReasoningOptions,
  ): Promise<LanguageModel> {
    const raw = await this.languageModel(scope, orgId, options);
    const config = await this.resolveConfigForScope(scope, orgId, options);
    if (!config) {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }
    return this._wrapModelWithGovernance(raw, config, scope, orgId);
  }

  async langchainModel(scope: AIScope, orgId?: string, options?: ReasoningOptions): Promise<BaseChatModel> {
    return this._withFallback(
      async (config) => {
        const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
        if (!budgetCheck.allowed) {
          throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
        }

        return this._telemetry.startSpan(
          'ai.langchainModel',
          async (span) => {
            span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
            span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
            if (orgId) span.setAttribute('ai.organizationId', orgId);
            const model = config.adapter.createLangchainModel(config.creds, config.modelId, {
              temperature: config.defaultSurface?.temperature,
            });
            return this._wrapLangchainModelWithBudget(model, config, span, scope, orgId);
          },
          { 'ai.scope': scope },
        );
      },
      scope,
      orgId,
      options,
      true,
    );
  }

  async imageModel(scope: AIScope, orgId?: string): Promise<{ generate(prompt: string, opts?: { size?: string; isVertical?: boolean; signal?: AbortSignal }): Promise<string> }> {
    return this._withFallback(async (config) => {
      const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }

      return this._telemetry.startSpan('ai.imageModel', async (span) => {
        span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
        span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
        if (orgId) span.setAttribute('ai.organizationId', orgId);
        const imageModelId = await this._resolveImageModelId(config, orgId);
        let imageModel: ImageModel | undefined;
        if (config.adapter.createImageModel) {
          imageModel = config.adapter.createImageModel(config.creds, imageModelId);
        }
        if (!imageModel) {
          const globalSettings = config.settings || await this._aiSettingsManager.getSettings();
          const fallbackImageProvider = globalSettings?.fallbackImageProvider;
          if (fallbackImageProvider && fallbackImageProvider !== config.providerId) {
            const fallbackRef = this._parseProviderRef(fallbackImageProvider);
            const { isActiveProvider, config: fallbackOrgConfig } = await this._fallbackProviderConfig(orgId, fallbackRef);
            const fallbackCreds = fallbackOrgConfig?.credentials || {};
            const fallbackAdapter = this._resolveAI(fallbackRef.providerId, {
              version: fallbackRef.version,
              credentials: fallbackCreds,
              orgId,
            });
            if (fallbackAdapter?.createImageModel) {
              const fallbackModelId =
                (isActiveProvider ? fallbackOrgConfig?.defaultModel : undefined) ||
                SURFACE_DEFAULTS[scope].imageModel ||
                imageModelId;
              imageModel = fallbackAdapter.createImageModel(fallbackCreds, fallbackModelId);
              if (imageModel) {
                this._logger.log(`Falling back to provider "${fallbackImageProvider}" for image generation`);
                return {
                  generate: this._createImageGenerator(imageModel, span, scope, orgId, fallbackRef.providerId, fallbackModelId, fallbackAdapter.name),
                };
              }
            }
          }
          throw new CapabilityNotAvailable('Image generation is not available on the current AI provider', 'image');
        }
        this._health.recordSuccess(config.providerId);
        return {
          generate: this._createImageGenerator(imageModel, span, scope, orgId, config.providerId, imageModelId, config.adapter.name),
        };
      }, { 'ai.scope': scope });
    }, scope, orgId);
  }

  private _createImageGenerator(
    imageModel: ImageModel,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
    providerId: string,
    modelId: string,
    providerName?: string,
  ): (prompt: string, opts?: { size?: string; isVertical?: boolean; signal?: AbortSignal }) => Promise<string> {
    return async (prompt: string, _opts?: { size?: string; isVertical?: boolean; signal?: AbortSignal }) => {
      let result: any;
      try {
        result = await (imageModel as any).doGenerate({
          prompt,
          n: 1,
          size: _opts?.size || (_opts?.isVertical ? '1024x1536' : '1024x1024'),
          aspectRatio: undefined,
          abortSignal: _opts?.signal,
        });
      } catch (err) {
        throw toProviderError(err, providerId, { name: providerName });
      }
      const images = result.images as Array<string>;
      await this._recordUsage({
        usage: result.usage,
        span,
        orgId,
        providerId,
        modelId,
        scope,
      });
      return images?.[0] || '';
    };
  }

  async embeddingModel(scope: AIScope, orgId?: string): Promise<any> {
    return this._withFallback(async (config) => {
      const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }

      return this._telemetry.startSpan('ai.embeddingModel', async (span) => {
        span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
        span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
        if (orgId) span.setAttribute('ai.organizationId', orgId);
        if (!config.adapter.createEmbeddingModel) {
          throw new CapabilityNotAvailable('Embedding model is not available on the current AI provider', 'embedding');
        }
        const model = config.adapter.createEmbeddingModel(config.creds, config.modelId);
        this._health.recordSuccess(config.providerId);
        return this._wrapEmbeddingModelWithBudget(model, span, scope, orgId, config.providerId, config.modelId);
      }, { 'ai.scope': scope });
    }, scope, orgId);
  }

  private _wrapEmbeddingModelWithBudget(
    raw: any,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
    providerId: string,
    modelId: string,
  ): any {
    return new Proxy(raw as object, {
      get: (target, prop) => {
        if (prop === 'doEmbed') {
          return async (opts: any) => {
            const budgetCheck = await this._budget.checkBudget(scope, orgId, providerId);
            if (!budgetCheck.allowed) {
              throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
            }
            const result = await (target as any).doEmbed(opts);
            await this._recordUsage({
              usage: result?.usage,
              span,
              orgId,
              providerId,
              modelId,
              scope,
            });
            return result;
          };
        }
        return (target as any)[prop];
      },
    });
  }

  private _wrapLanguageModelWithBudget(
    raw: LanguageModel,
    config: ResolvedConfig,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
  ): LanguageModel {
    const modelFor = (attempt: ResolvedConfig): LanguageModel => {
      if (attempt === config) return raw;
      return attempt.adapter.createLanguageModel(attempt.creds, attempt.modelId, {
        temperature: attempt.defaultSurface?.temperature,
      }) as LanguageModel;
    };

    const generateWith = async (attempt: ResolvedConfig, opts: any) => {
      const budgetCheck = (await this._budget.checkBudget(
        scope,
        orgId,
        attempt.providerId,
      )) as BudgetCheckWithReservation;
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }
      try {
        const result: any = await (modelFor(attempt) as any).doGenerate({
          ...opts,
          prompt: this._sanitizePromptToolOutputs(opts?.prompt, attempt.providerId, attempt.modelId),
        });
        await this._recordUsage({
          usage: result?.usage,
          span,
          orgId,
          providerId: attempt.providerId,
          modelId: attempt.modelId,
          scope,
          reservationId: budgetCheck.reservationId,
        });
        return result;
      } finally {
        // No-op when recordSpend already settled the lease (#1621).
        await this._releaseBudgetReservation(budgetCheck.reservationId);
      }
    };

    const streamWith = async (attempt: ResolvedConfig, opts: any) => {
      const budgetCheck = (await this._budget.checkBudget(
        scope,
        orgId,
        attempt.providerId,
      )) as BudgetCheckWithReservation;
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }
      let response: any;
      try {
        response = await (modelFor(attempt) as any).doStream({
          ...opts,
          prompt: this._sanitizePromptToolOutputs(opts?.prompt, attempt.providerId, attempt.modelId),
        });
      } catch (err) {
        await this._releaseBudgetReservation(budgetCheck.reservationId);
        throw err;
      }
      // Record exactly once per stream, whichever way the consumer drains it:
      // Mastra calls `consumeStream()`; Vercel `streamText` (CopilotKit's
      // BuiltInAgent on /copilot/chat) reads `stream` directly and never calls
      // it, so watch the stream's own `finish` part as well.
      let recorded = false;
      const recordOnce = async (usage: any) => {
        if (recorded) return;
        recorded = true;
        await this._recordUsage({
          usage,
          span,
          orgId,
          providerId: attempt.providerId,
          modelId: attempt.modelId,
          scope,
          reservationId: budgetCheck.reservationId,
        });
      };
      // A stream that errors or is cancelled never reaches the finish part.
      // Free the lease in that case rather than holding the cap for its TTL.
      const releaseLease = async () => {
        if (recorded) return;
        recorded = true;
        await this._releaseBudgetReservation(budgetCheck.reservationId);
      };
      const originalConsume = response?.consumeStream?.bind(response);
      if (originalConsume) {
        response.consumeStream = async (...args: any[]) => {
          try {
            const consumed = await originalConsume(...args);
            await recordOnce(consumed?.usage);
            return consumed;
          } catch (err) {
            await releaseLease();
            throw err;
          }
        };
      }
      const sourceStream = response?.stream;
      if (sourceStream && typeof sourceStream.getReader === 'function') {
        const sourceReader = sourceStream.getReader();
        let finishUsage: any;
        // Hand the consumer a wrapper we control so cancellation (chat Stop,
        // client disconnect) and read errors both release the lease.
        response.stream = new ReadableStream({
          async pull(controller) {
            try {
              const { done, value } = await sourceReader.read();
              if (done) {
                await recordOnce(finishUsage);
                controller.close();
                return;
              }
              if (value?.type === 'finish') finishUsage = value.usage;
              controller.enqueue(value);
            } catch (err) {
              await releaseLease();
              controller.error(err);
            }
          },
          async cancel(reason) {
            // If the provider already reported usage, settle it; otherwise the
            // call produced no billable result and the lease is released.
            if (finishUsage) await recordOnce(finishUsage);
            else await releaseLease();
            try {
              await sourceReader.cancel(reason);
            } catch {
              // The source already errored/closed — nothing left to cancel.
            }
          },
        });
      } else if (!originalConsume) {
        // Nothing will ever drive this lease to settlement.
        await releaseLease();
      }
      return response;
    };

    const generate = (opts: any) =>
      this._withDeferredFallback(config, (attempt) => generateWith(attempt, opts), scope, orgId);
    const stream = (opts: any) =>
      this._withDeferredFallback(config, (attempt) => streamWith(attempt, opts), scope, orgId);

    return new Proxy(raw as object, {
      get(target, prop) {
        if (prop === 'doGenerate') return generate;
        if (prop === 'doStream') return stream;
        return (target as any)[prop];
      },
    }) as LanguageModel;
  }

  /**
   * Repair malformed `tool-result` parts in a prompt before it leaves for the
   * provider. Source of the corruption: Mastra's agent-delegation tools
   * (`agent-*`) store `toModelOutput(output) => ({ type: 'text', value:
   * output.text })` into `providerMetadata.mastra.modelOutput` — when the
   * sub-agent result has no `text` (e.g. a tool-input validation error result
   * `{error, message, validationErrors}`), `value` is undefined, JSONB
   * persistence drops the key, and Mastra's `MessageList.llmPrompt()` later
   * swaps the stored `{ type: 'text' }` (no value) into the tool-result output
   * verbatim. Lenient providers ignore the shape; strict ones (Vercel AI
   * Gateway) zod-reject the WHOLE request (`GatewayInvalidRequestError:
   * Invalid input` at `prompt[N].content[0]`), killing the agent stream and
   * bricking the thread for every subsequent turn. Mastra fixed the source in
   * @mastra/core 1.55 (`output.text ?? ''`), but already-poisoned memory rows
   * keep replaying the bad shape, so the repair belongs here at the egress
   * boundary. Only invalid shapes are touched; anything already spec-valid
   * passes through by reference.
   */
  private _sanitizePromptToolOutputs(prompt: any, providerId: string, modelId: string): any {
    if (!Array.isArray(prompt)) return prompt;
    let repaired = 0;
    const messages = prompt.map((message: any) => {
      if (!message || message.role !== 'tool' || !Array.isArray(message.content)) return message;
      let touched = false;
      const content = message.content.map((part: any) => {
        const fixed = this._repairToolResultPart(part);
        if (fixed !== part) {
          touched = true;
          repaired++;
        }
        return fixed;
      });
      return touched ? { ...message, content } : message;
    });
    if (repaired === 0) return prompt;
    // No part contents logged — tool results may carry user data.
    this._logger.warn(
      `Repaired ${repaired} malformed tool-result part(s) in the prompt for ${providerId}/${modelId}`,
    );
    return messages;
  }

  private _repairToolResultPart(part: any): any {
    if (!part || typeof part !== 'object' || part.type !== 'tool-result') return part;
    const output = part.output;

    // Output must be an object; a bare string is a text output.
    if (typeof output === 'string') {
      return { ...part, output: { type: 'text', value: output } };
    }
    if (!output || typeof output !== 'object' || Array.isArray(output)) {
      return { ...part, output: { type: 'json', value: output ?? null } };
    }

    const asText = (value: any): string =>
      typeof value === 'string'
        ? value
        : value == null
          ? ''
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value);

    switch (output.type) {
      case 'text':
      case 'error-text':
        if (typeof output.value === 'string') return part;
        return { ...part, output: { ...output, value: asText(output.value) } };
      case 'json':
      case 'error-json':
        if (output.value !== undefined) return part;
        return { ...part, output: { ...output, value: null } };
      case 'content':
        if (Array.isArray(output.value)) return part;
        return { ...part, output: { type: 'json', value: output.value ?? null } };
      case 'execution-denied':
        return part;
      default:
        // Unknown output type — re-home the payload as JSON.
        return {
          ...part,
          output: { type: 'json', value: 'value' in output ? output.value ?? null : output },
        };
    }
  }


  private async _recordLangchainUsage(
    result: any,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
    providerId: string,
    modelId: string,
    reservationId?: string,
  ): Promise<void> {
    const usage = result?.usage_metadata;
    // Still call through when usage is missing so a reserved lease is released
    // instead of held until its TTL.
    await this._recordUsage({
      usage: usage
        ? {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
          }
        : undefined,
      span,
      orgId,
      providerId,
      modelId,
      scope,
      reservationId,
    });
  }

  /**
   * `withStructuredOutput` on OpenAI-compatible models hands the Zod schema to
   * the OpenAI SDK's auto-parser. That parser runs inside the HTTP call, so a
   * reply that fails the schema throws before ChatOpenAI returns the message —
   * and with it the usage the provider already billed. Passing an equivalent
   * Standard Schema instead keeps the same JSON schema on the wire but moves
   * validation into LangChain's output parser, after the model call and its
   * usage are available. Non-Zod schemas (already JSON Schema) pass through.
   */
  private _toStructuredOutputSchema(schema: any): any {
    if (!isInteropZodSchema(schema)) return schema;
    const jsonSchema = toJsonSchema(schema);
    return {
      '~standard': {
        version: 1 as const,
        vendor: 'postmill',
        validate: (value: unknown) => {
          const parsed = interopSafeParse(schema, value);
          return parsed.success
            ? { value: parsed.data }
            : {
                issues:
                  (parsed.error as any)?.issues ?? [
                    { message: (parsed.error as any)?.message ?? 'Schema validation failed' },
                  ],
              };
        },
        jsonSchema: { input: () => jsonSchema },
      },
    };
  }

  private _createStructuredUsageTracker(args: {
    span: { setAttribute: (key: string, value: any) => void };
    scope: AIScope;
    orgId?: string;
    providerId: string;
    modelId: string;
    reservationId?: string;
  }) {
    let recorded = false;
    const asUsage = (metadata: any) =>
      metadata
        ? {
            inputTokens: metadata.input_tokens ?? metadata.inputTokens,
            outputTokens: metadata.output_tokens ?? metadata.outputTokens,
          }
        : undefined;
    const record = async (usage: any) => {
      if (recorded || !usage) return;
      recorded = true;
      await this._recordUsage({ usage, ...args });
    };

    return {
      // Callback handlers are awaited (`awaitHandlers`) so spend is written
      // before invoke resolves. This also covers a parser that throws after
      // the model call: usage was already recorded from handleLLMEnd.
      handler: {
        name: 'PostmillStructuredOutputUsage',
        awaitHandlers: true,
        handleLLMEnd: async (output: any) => {
          const tokenUsage = output?.llmOutput?.tokenUsage;
          if (tokenUsage) {
            await record({
              promptTokens: tokenUsage.promptTokens,
              completionTokens: tokenUsage.completionTokens,
            });
            return;
          }
          await record(asUsage(output?.generations?.[0]?.[0]?.message?.usage_metadata));
        },
        handleLLMError: async (error: any) => {
          await record(asUsage(error?.usage_metadata ?? error?.usage));
        },
      },
      recordFromResult: async (result: any) => {
        await record(asUsage(result?.usage_metadata ?? result?.usage));
      },
    };
  }

  private _withStructuredCallbacks(options: any, handler: any): any {
    // `mergeConfigs` copies a caller's `CallbackManager` (rather than nesting it
    // as a handler) and adds ours as inheritable, so traced/streaming callers keep
    // their full callback tree. `ensureConfig` keeps an implicit parent config.
    return mergeConfigs(ensureConfig(options), { callbacks: [handler] });
  }

  /** ChatOpenAI's default structured-output method is `jsonSchema` for every
   * model except the legacy `gpt-3*` / `gpt-4-*` / `gpt-4` ids. */
  private _usesOpenAiJsonSchema(model: any): boolean {
    if (!(model instanceof ChatOpenAI)) return false;
    const modelId = String((model as any).model ?? '');
    return !modelId.startsWith('gpt-3') && !modelId.startsWith('gpt-4-') && modelId !== 'gpt-4';
  }

  /**
   * Build the `withStructuredOutput` args for one attempt. The Standard Schema
   * adapter moves validation after the model call; `strict: true` keeps the
   * constrained-decoding `json_schema` request that the Zod schema produced
   * before the adapter. It is only added on OpenAI's `jsonSchema` path — a
   * function-calling/tool request (OpenAI legacy models, Anthropic) must not
   * receive it. Per-attempt so a cross-provider fallback gets its own args.
   */
  private _structuredBoundArgs(schema: any, config: any, model: any): any[] {
    const structuredConfig: any = { ...(config ?? {}), includeRaw: true };
    if (
      structuredConfig.strict === undefined &&
      isInteropZodSchema(schema) &&
      this._usesOpenAiJsonSchema(model) &&
      (structuredConfig.method === undefined || structuredConfig.method === 'jsonSchema')
    ) {
      structuredConfig.strict = true;
    }
    return [this._toStructuredOutputSchema(schema), structuredConfig];
  }

  private _wrapLangchainModelWithBudget(
    raw: BaseChatModel,
    config: ResolvedConfig,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
  ): BaseChatModel {
    const modelFor = (attempt: ResolvedConfig): BaseChatModel => {
      if (attempt === config) return raw;
      return attempt.adapter.createLangchainModel(attempt.creds, attempt.modelId, {
        temperature: attempt.defaultSurface?.temperature,
      });
    };

    const invokeWith = async (attempt: ResolvedConfig, input: any, options?: any) => {
      const budgetCheck = (await this._budget.checkBudget(
        scope,
        orgId,
        attempt.providerId,
      )) as BudgetCheckWithReservation;
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }
      try {
        const result = await (modelFor(attempt) as any).invoke(input, options);
        await this._recordLangchainUsage(
          result,
          span,
          scope,
          orgId,
          attempt.providerId,
          attempt.modelId,
          budgetCheck.reservationId,
        );
        return result;
      } finally {
        // No-op when recordSpend already settled the lease (#1621).
        await this._releaseBudgetReservation(budgetCheck.reservationId);
      }
    };

    const streamWith = async (attempt: ResolvedConfig, input: any, options?: any) => {
      const budgetCheck = (await this._budget.checkBudget(
        scope,
        orgId,
        attempt.providerId,
      )) as BudgetCheckWithReservation;
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }
      let streamResult: any;
      try {
        streamResult = await (modelFor(attempt) as any).stream(input, options);
      } catch (err) {
        await this._releaseBudgetReservation(budgetCheck.reservationId);
        throw err;
      }
      if (!streamResult || typeof streamResult[Symbol.asyncIterator] !== 'function') {
        await this._releaseBudgetReservation(budgetCheck.reservationId);
        return streamResult;
      }
      return this._wrapLangchainStream(
        streamResult,
        span,
        scope,
        orgId,
        attempt.providerId,
        attempt.modelId,
        budgetCheck.reservationId,
      );
    };

    const invoke = (input: any, options?: any) =>
      this._withDeferredFallback(config, (attempt) => invokeWith(attempt, input, options), scope, orgId);
    const stream = (input: any, options?: any) =>
      this._withDeferredFallback(config, (attempt) => streamWith(attempt, input, options), scope, orgId);

    return new Proxy(raw as object, {
      get: (target, prop) => {
        if (prop === 'invoke') return invoke;
        if (prop === 'stream') return stream;
        // These return a NEW Runnable bound to the raw model (withConfig/
        // bindTools clone the model), so the model-level proxy would otherwise
        // be bypassed by the AgentGraphService path (`bindTools` →
        // `withStructuredOutput` → `.invoke()`). Wrap the returned runnable so
        // its deferred calls keep fallback and failure accounting.
        // `withStructuredOutput()` normally drops `usage_metadata` with the
        // parsed result, so always ask for the `{ raw, parsed }` envelope and
        // restore the caller's expected shape after recording usage.
        if (prop === 'withStructuredOutput' && typeof (target as any)[prop] === 'function') {
          return (...args: any[]) => {
            const [schema, structuredConfig] = args;
            const structuredResult = structuredConfig?.includeRaw === true ? 'raw' : 'parsed';
            const boundArgs = this._structuredBoundArgs(schema, structuredConfig, target);
            return this._wrapLangchainRunnable(
              (target as any).withStructuredOutput(...boundArgs),
              config,
              prop,
              boundArgs,
              span,
              scope,
              orgId,
              structuredResult,
              { schema, config: structuredConfig },
            );
          };
        }
        if (
          (prop === 'bindTools' || prop === 'withConfig') &&
          typeof (target as any)[prop] === 'function'
        ) {
          return (...args: any[]) =>
            this._wrapLangchainRunnable(
              (target as any)[prop](...args),
              config,
              prop,
              args,
              span,
              scope,
              orgId,
            );
        }
        return (target as any)[prop];
      },
    }) as BaseChatModel;
  }

  private _wrapLangchainRunnable(
    runnable: any,
    config: ResolvedConfig,
    boundMethod: 'bindTools' | 'withStructuredOutput' | 'withConfig',
    boundArgs: any[],
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
    structuredResult?: 'raw' | 'parsed',
    structured?: { schema: any; config: any },
  ): any {
    const runnableFor = (attempt: ResolvedConfig): any => {
      if (attempt === config) return runnable;
      const model = attempt.adapter.createLangchainModel(attempt.creds, attempt.modelId, {
        temperature: attempt.defaultSurface?.temperature,
      });
      const args = structured
        ? this._structuredBoundArgs(structured.schema, structured.config, model)
        : boundArgs;
      return (model as any)[boundMethod](...args);
    };

    const invoke = async (input: any, options?: any) => {
      const result = await this._withDeferredFallback(
        config,
        async (attempt) => {
          const budgetCheck = (await this._budget.checkBudget(
            scope,
            orgId,
            attempt.providerId,
          )) as BudgetCheckWithReservation;
          if (!budgetCheck.allowed) {
            throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
          }
          try {
            if (!structuredResult) {
              const value = await runnableFor(attempt).invoke(input, options);
              await this._recordLangchainUsage(
                value,
                span,
                scope,
                orgId,
                attempt.providerId,
                attempt.modelId,
                budgetCheck.reservationId,
              );
              return value;
            }
            // Structured calls return `{ raw, parsed }`; only the raw message
            // carries usage. A schema failure is resolved by LangChain's
            // included-raw fallback, after the model call has completed, so the
            // usage is recorded here instead of being lost with the throw.
            const tracker = this._createStructuredUsageTracker({
              span,
              scope,
              orgId,
              providerId: attempt.providerId,
              modelId: attempt.modelId,
              reservationId: budgetCheck.reservationId,
            });
            const value = await runnableFor(attempt).invoke(
              input,
              this._withStructuredCallbacks(options, tracker.handler),
            );
            // Covers runnables that do not emit LangChain model callbacks.
            await tracker.recordFromResult(value?.raw ?? value);
            return value;
          } finally {
            // No-op when recordSpend already settled the lease (#1621).
            await this._releaseBudgetReservation(budgetCheck.reservationId);
          }
        },
        scope,
        orgId,
      );

      if (!structuredResult || structuredResult === 'raw') return result;

      // With `includeRaw: true` LangChain swallows a parser failure and
      // resolves `{ raw, parsed: null }`. Restore the contract callers depend
      // on when they did not ask for the envelope. Validation happens outside
      // `_withDeferredFallback`, so a bad schema is not retried as an outage.
      const parsed =
        result && typeof result === 'object' && 'raw' in result ? result.parsed : result;
      if (parsed === null || parsed === undefined) {
        const message =
          result && typeof result === 'object' && 'raw' in result ? result.raw : undefined;
        throw new OutputParserException(
          'Failed to parse structured output',
          typeof message?.content === 'string' ? message.content : undefined,
        );
      }
      return parsed;
    };

    const stream = (input: any, options?: any) =>
      this._withDeferredFallback(
        config,
        async (attempt) => {
          const budgetCheck = (await this._budget.checkBudget(
            scope,
            orgId,
            attempt.providerId,
          )) as BudgetCheckWithReservation;
          if (!budgetCheck.allowed) {
            throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
          }
          let streamResult: any;
          try {
            streamResult = await runnableFor(attempt).stream(input, options);
          } catch (err) {
            await this._releaseBudgetReservation(budgetCheck.reservationId);
            throw err;
          }
          if (!streamResult || typeof streamResult[Symbol.asyncIterator] !== 'function') {
            await this._releaseBudgetReservation(budgetCheck.reservationId);
            return streamResult;
          }
          return this._wrapLangchainStream(
            streamResult,
            span,
            scope,
            orgId,
            attempt.providerId,
            attempt.modelId,
            budgetCheck.reservationId,
          );
        },
        scope,
        orgId,
      );

    return new Proxy(runnable as object, {
      get(target, prop) {
        if (prop === 'invoke') return invoke;
        if (prop === 'stream') return stream;
        return (target as any)[prop];
      },
    });
  }

  private _wrapLangchainStream(
    streamResult: AsyncIterable<any>,
    span: { setAttribute: (key: string, value: any) => void },
    scope: AIScope,
    orgId: string | undefined,
    providerId: string,
    modelId: string,
    reservationId?: string,
  ): AsyncIterable<any> {
    return {
      [Symbol.asyncIterator]: async function* (this: AIModelProvider) {
        let lastChunk: any;
        try {
          for await (const chunk of streamResult) {
            lastChunk = chunk;
            yield chunk;
          }
          const usage = lastChunk?.usage_metadata ?? lastChunk?.usage;
          // Record through even when usage is missing so the lease is released.
          await this._recordUsage({
            usage: usage
              ? {
                  inputTokens: usage.input_tokens ?? usage.inputTokens,
                  outputTokens: usage.output_tokens ?? usage.outputTokens,
                }
              : undefined,
            span,
            orgId,
            providerId,
            modelId,
            scope,
            reservationId,
          });
        } finally {
          // Runs on normal completion, a provider error, and when the consumer
          // stops early (`break`/`return` closes the generator).
          await this._releaseBudgetReservation(reservationId);
        }
      }.bind(this),
    };
  }

  private async _loadBrandVoice(
    orgId?: string,
    platform?: string,
    brandId?: string,
  ): Promise<{ instructions: string; language: string }> {
    if (!orgId) return { instructions: '', language: '' };

    let brand;
    if (brandId) {
      brand = await this._brands.getBrand(orgId, brandId);
    } else {
      brand = await this._brands.getDefaultBrand(orgId);
    }

    if (!brand?.enabled) return { instructions: '', language: '' };

    // Prefer the active language's per-language profile; fall back to the legacy
    // top-level fields for brands that predate languageProfiles.
    const language = brand.language || '';
    const profiles =
      (brand.languageProfiles as Record<
        string,
        { instructions?: string; overrides?: Record<string, string> }
      >) || {};
    const profile = profiles[language];

    let instructions = (profile?.instructions ?? brand.instructions) || '';

    const overrides =
      (profile?.overrides ?? (brand.platformInstructions as Record<string, string>)) || {};
    if (platform && overrides[platform]) {
      instructions = overrides[platform];
    }

    return { instructions, language };
  }

  private async _resolvePromptTemplate(key?: string, orgId?: string): Promise<string | undefined> {
    if (!key) return undefined;

    if (orgId) {
      const orgTemplates = await this._aiSettings.getPromptTemplates(orgId);
      const matched = orgTemplates.find((t: any) => t.key === key);
      if (matched?.content) return matched.content;
    }

    const globalTemplates = await this._aiSettings.getPromptTemplates(null);
    const matched = globalTemplates.find((t: any) => t.key === key);
    if (matched?.content) return matched.content;

    const constantVal = (PROMPT_CONSTANTS as any)[key];
    if (typeof constantVal === 'string') return constantVal;

    return undefined;
  }

  // Hub model IDs carry a "provider/" prefix (e.g. "openai/gpt-4o") that never
  // matches the table — try the full ID first, then the unprefixed tail.
  private _contextWindowLimit(modelId: string): number {
    const direct = CONTEXT_WINDOW_LIMITS[modelId];
    if (direct) return direct;
    const slash = modelId.indexOf('/');
    if (slash !== -1) {
      const stripped = CONTEXT_WINDOW_LIMITS[modelId.slice(slash + 1)];
      if (stripped) return stripped;
    }
    return 8000;
  }

  private _enforceContextWindow(prompt: string, modelId: string): string {
    const maxTokens = this._contextWindowLimit(modelId);
    try {
      const estimatedTokens = Math.ceil(prompt.length / 4);
      if (estimatedTokens <= maxTokens) return prompt;
      const targetTokens = Math.floor(maxTokens * 0.9);
      return truncateContent(prompt, estimatedTokens, targetTokens);
    } catch {
      if (prompt.length > maxTokens * 4) {
        return prompt.slice(0, Math.floor(maxTokens * 4 * 0.9));
      }
      return prompt;
    }
  }

  private _estimateCost(inputTokens: number, outputTokens: number, providerId?: string): number {
    const pricing = PROVIDER_PRICING[providerId || ''] || PROVIDER_PRICING.openai;
    return (inputTokens * pricing.inputPer1K + outputTokens * pricing.outputPer1K) / 1000;
  }

  private _extractText(result: any): string {
    if (typeof result?.text === 'string') return result.text;
    const parts = Array.isArray(result?.content) ? result.content : [];
    return parts
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('');
  }

  private _extractInputText(args: { prompt?: string; messages?: any[] }): string {
    if (args.prompt) return args.prompt;
    if (!args.messages) return '';
    return args.messages
      .map((m: any) => {
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((c: any) => (typeof c.text === 'string' ? c.text : ''))
            .join('');
        }
        return '';
      })
      .join('\n');
  }

  // AI SDK v6 (via Mastra) reports usage as objects
  // ({ inputTokens: { total, noCache, cacheRead, cacheWrite }, … }), not plain
  // numbers — normalize before anything downstream assumes Int (Prisma) or a
  // finite multiplier (cost estimate).
  private _usageCount(value: number | { total?: number } | undefined): number {
    if (typeof value === 'number') return value;
    if (value && typeof value.total === 'number') return value.total;
    return 0;
  }

  private async _recordUsage(args: {
    usage?: {
      inputTokens?: number | { total?: number };
      outputTokens?: number | { total?: number };
      promptTokens?: number;
      completionTokens?: number;
    };
    span: { setAttribute: (key: string, value: any) => void };
    orgId?: string;
    userId?: string;
    providerId: string;
    modelId: string;
    scope: AIScope;
    reservationId?: string;
  }) {
    if (!args.usage) {
      // Nothing to record (providers may omit usage for embeddings/images);
      // release the lease now rather than leaving headroom held until its TTL.
      await this._releaseBudgetReservation(args.reservationId);
      return;
    }

    const promptTokens = this._usageCount(args.usage.inputTokens) || args.usage.promptTokens || 0;
    const completionTokens = this._usageCount(args.usage.outputTokens) || args.usage.completionTokens || 0;
    args.span.setAttribute(TelemetryService.ATTR_GEN_AI_USAGE_INPUT_TOKENS, promptTokens);
    args.span.setAttribute(TelemetryService.ATTR_GEN_AI_USAGE_OUTPUT_TOKENS, completionTokens);

    const estimated = this._estimateCost(promptTokens, completionTokens, args.providerId);
    try {
      await this._budget.recordSpend({
        organizationId: args.orgId,
        userId: args.userId,
        provider: args.providerId,
        model: args.modelId,
        scope: args.scope,
        inputTokens: promptTokens,
        outputTokens: completionTokens,
        costUsd: Number.isFinite(estimated) ? estimated : 0,
        // #1621 settles the lease in recordSpend; ignored until it lands.
        ...(args.reservationId ? { reservationId: args.reservationId } : {}),
      });
    } catch (err) {
      // Bookkeeping must never break a generation that already succeeded.
      console.warn(`[AIModelProvider] recordSpend failed for ${args.providerId}/${args.modelId}:`, (err as Error)?.message);
    }
  }

  private async _prepareGeneration(
    scope: AIScope,
    prompt: string,
    options?: { system?: string; promptKey?: string; orgId?: string; userId?: string; platform?: string; brandId?: string },
  ): Promise<{
    checkedPrompt: string;
    brand: { instructions: string; language: string };
    effectiveSystem: string | undefined;
  }> {
    const brand = await this._loadBrandVoice(options?.orgId, options?.platform, options?.brandId);
    const resolvedSystem = options?.promptKey
      ? await this._resolvePromptTemplate(options.promptKey, options?.orgId)
      : undefined;
    const effectiveSystem = resolvedSystem || options?.system;

    const checkedPrompt = await this._guardrails.checkInput(prompt, { orgId: options?.orgId });

    return { checkedPrompt, brand, effectiveSystem };
  }

  private _buildSystemPrompt(
    effectiveSystem: string | undefined,
    brand: { instructions: string; language: string },
  ): string {
    const parts: string[] = [];
    if (effectiveSystem) parts.push(effectiveSystem);
    if (brand.instructions) parts.push(brand.instructions);
    if (brand.language) parts.push(`Respond in ${brand.language}.`);
    return parts.join('\n\n');
  }

  private async _buildMessages(
    config: ResolvedConfig,
    checkedPrompt: string,
    systemPrompt: string,
  ): Promise<{ messages: any[]; truncatedPrompt: string; truncatedSystem: string }> {
    const truncatedPrompt = this._enforceContextWindow(checkedPrompt, config.modelId);
    const truncatedSystem = systemPrompt
      ? this._enforceContextWindow(systemPrompt, config.modelId)
      : '';

    // LanguageModelV2: a system message's content is a plain string (only
    // user/assistant/tool carry part arrays). OpenAI tolerates a parts array
    // here, Gemini does not — it 400s with `Unknown name "text" at
    // 'system_instruction.parts[0]'`.
    const messages: any[] = [];
    if (truncatedSystem) {
      messages.push({ role: 'system', content: truncatedSystem });
    }
    messages.push({ role: 'user', content: [{ type: 'text', text: truncatedPrompt }] });

    return { messages, truncatedPrompt, truncatedSystem };
  }

  async generateText(
    scope: AIScope,
    prompt: string,
    options?: { system?: string; promptKey?: string; orgId?: string; userId?: string; platform?: string; brandId?: string; signal?: AbortSignal },
  ): Promise<string> {
    const { checkedPrompt, brand, effectiveSystem } = await this._prepareGeneration(scope, prompt, options);

    const cacheKeyPrompt = this._buildCacheKeyPrompt(prompt, effectiveSystem, brand);
    if (this._semanticCache) {
      const cached = await this._semanticCache.get(options?.orgId, scope, cacheKeyPrompt);
      if (cached !== null) {
        return cached;
      }
    }

    const systemPrompt = this._buildSystemPrompt(effectiveSystem, brand);

    const generated = await this._withFallback(
      async (config) => {
        const budgetCheck = await this._budget.checkBudget(scope, options?.orgId, config.providerId);
        if (!budgetCheck.allowed) {
          throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, options?.orgId);
        }

        return this._telemetry.startSpan(
          'ai.generateText',
          async (span) => {
            span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
            span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);

            const { messages } = await this._buildMessages(config, checkedPrompt, systemPrompt);

            Sentry.addBreadcrumb({
              category: 'ai',
              message: `AI generateText (${config.providerId}/${config.modelId})`,
              level: 'info',
              data: { scope, providerId: config.providerId, modelId: config.modelId },
            });

            const model = config.adapter.createLanguageModel(config.creds, config.modelId, {
              temperature: config.defaultSurface?.temperature,
            });

            const result = await (model as any).doGenerate({ prompt: messages, abortSignal: options?.signal });

            const outputText = this._extractText(result);
            const checkedOutput = await this._guardrails.checkOutput(outputText, { orgId: options?.orgId });
            this._health.recordSuccess(config.providerId);

            await this._recordUsage({
              usage: result.usage,
              span,
              orgId: options?.orgId,
              userId: options?.userId,
              providerId: config.providerId,
              modelId: config.modelId,
              scope,
            });

            return checkedOutput;
          },
          { 'ai.scope': scope },
        );
      },
      scope,
      options?.orgId,
    );

    if (this._semanticCache && typeof generated === 'string' && generated.length > 0) {
      await this._semanticCache.set(options?.orgId, scope, cacheKeyPrompt, generated);
    }

    return generated;
  }

  private _buildCacheKeyPrompt(
    prompt: string,
    effectiveSystem: string | undefined,
    brand: { instructions: string; language: string },
  ): string {
    return [effectiveSystem || '', brand.instructions || '', brand.language || '', prompt]
      .join(' ');
  }

  async generateObject<T>(
    scope: AIScope,
    prompt: string,
    _schema: any,
    options?: { system?: string; promptKey?: string; orgId?: string; userId?: string; platform?: string; brandId?: string; signal?: AbortSignal },
  ): Promise<T> {
    const { checkedPrompt, brand, effectiveSystem } = await this._prepareGeneration(scope, prompt, options);
    const systemPrompt = this._buildSystemPrompt(effectiveSystem, brand);

    return this._withFallback(
      async (config) => {
        const budgetCheck = await this._budget.checkBudget(scope, options?.orgId, config.providerId);
        if (!budgetCheck.allowed) {
          throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, options?.orgId);
        }

        return this._telemetry.startSpan(
          'ai.generateObject',
          async (span) => {
            span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
            span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);

            const { messages } = await this._buildMessages(config, checkedPrompt, systemPrompt);

            const structuredSystem = [
              messages.find((m: any) => m.role === 'system')?.content || '',
              'Return only valid JSON that matches the requested schema. Do not include markdown, prose, or code fences.',
            ].filter(Boolean).join('\n\n');

            const finalMessages: any[] = [
              { role: 'system', content: structuredSystem },
              { role: 'user', content: messages.find((m: any) => m.role === 'user')?.content || [] },
            ];

            Sentry.addBreadcrumb({
              category: 'ai',
              message: `AI generateObject (${config.providerId}/${config.modelId})`,
              level: 'info',
              data: { scope, providerId: config.providerId, modelId: config.modelId },
            });

            const model = config.adapter.createLanguageModel(config.creds, config.modelId, {
              temperature: config.defaultSurface?.temperature,
            });

            const result = await (model as any).doGenerate({
              prompt: finalMessages,
              responseFormat: { type: 'json' },
              abortSignal: options?.signal,
            });

            const outputText = this._extractText(result);
            const checkedOutput = await this._guardrails.checkOutput(outputText, { orgId: options?.orgId });
            this._health.recordSuccess(config.providerId);

            await this._recordUsage({
              usage: result.usage,
              span,
              orgId: options?.orgId,
              userId: options?.userId,
              providerId: config.providerId,
              modelId: config.modelId,
              scope,
            });

            if (checkedOutput) {
              try {
                const parsed = JSON.parse(checkedOutput);
                if (_schema && typeof _schema.parse === 'function') {
                  return _schema.parse(parsed) as T;
                }
                if (typeof parsed === 'object' && parsed !== null) {
                  return parsed as T;
                }
                this._logger.warn(`generateObject parsed non-object output: ${typeof parsed}`);
                return parsed as T;
              } catch (parseErr) {
                this._logger.error(`generateObject: failed to parse output as JSON: ${checkedOutput.substring(0, 200)}`);
                throw new Error(`AI returned invalid JSON for structured output for scope "${scope}"`);
              }
            }

            throw new Error('AI returned empty response for structured output');
          },
          { 'ai.scope': scope },
        );
      },
      scope,
      options?.orgId,
    );
  }

  async generateTextWithModel(
    orgId: string | undefined,
    providerId: string,
    version: string,
    modelId: string | undefined,
    args: { prompt?: string; messages?: any[]; system?: string; temperature?: number; maxTokens?: number; imageUrl?: string | string[]; signal?: AbortSignal } = {},
  ): Promise<string> {
    const creds = orgId ? await this._credentialsForProvider(orgId, providerId, version) : null;
    if (!creds) {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }

    const adapter = this._resolveAI(providerId, { version, credentials: creds, orgId });
    if (!adapter) {
      throw new Error(`AI provider adapter "${providerId}" is not registered.`);
    }

    if (!modelId || modelId.trim().length === 0) {
      throw new BadRequestException('modelId is required');
    }

    const effectiveModel = modelId;

    return this._telemetry.startSpan(
      'ai.generateTextWithModel',
      async (span) => {
        span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, providerId);
        span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, effectiveModel);
        if (orgId) span.setAttribute('ai.organizationId', orgId);

        const check = await this._budget.checkBudget('utility', orgId, providerId);
        if (!check.allowed) {
          throw new BudgetExceeded(check.reason ?? 'AI budget exceeded', 'utility', orgId);
        }

        const rawInput = this._extractInputText(args);
        const checkedInput = await this._guardrails.checkInput(rawInput, { orgId });

        const model = adapter.createLanguageModel(creds, effectiveModel, {
          temperature: args.temperature,
        });

        let promptPayload = args.messages;
        if (!promptPayload) {
          const content: any[] = [{ type: 'text', text: checkedInput }];
          // LanguageModelV2 file parts — the legacy {type:'image'} shape from
          // SDK v1 serializes into an invalid provider message
          // ("Invalid type for 'messages[0].content[1]'"). Multi-image callers
          // rely on part order: prompts address "Image 1"/"Image 2" by the
          // order the URLs were passed.
          const imageUrls = Array.isArray(args.imageUrl)
            ? args.imageUrl
            : args.imageUrl
              ? [args.imageUrl]
              : [];
          for (const url of imageUrls) {
            content.push(this.imageFilePart(url));
          }
          promptPayload = [
            ...(args.system ? [{ role: 'system', content: args.system }] : []),
            { role: 'user', content },
          ];
        }
        let result: any;
        try {
          result = await (model as any).doGenerate({ prompt: promptPayload, abortSignal: args.signal });
        } catch (err) {
          this._health.recordError(providerId);
          throw toProviderError(err, providerId, adapter, version);
        }
        const outputText = this._extractText(result);
        const checkedOutput = await this._guardrails.checkOutput(outputText, { orgId });

        this._health.recordSuccess(providerId);
        await this._recordUsage({
          usage: result.usage,
          span,
          orgId,
          providerId,
          modelId: effectiveModel,
          scope: 'utility',
        });

        return checkedOutput;
      },
      { 'ai.provider': providerId, 'ai.model': effectiveModel },
    );
  }

  /**
   * Build a LanguageModelV2 file part for a vision image. Provider adapters
   * treat a string `data` as RAW base64 and prepend their own
   * `data:<mime>;base64,` prefix (@ai-sdk/provider-utils convertToBase64
   * passes strings through untouched), so a full data URI must be split into
   * mime + payload first — otherwise the prefix doubles and OpenAI rejects
   * the message ("Invalid base64 image_url"). Remote URLs go as URL
   * instances so the adapter forwards the link instead of base64-wrapping
   * the URL text.
   */
  imageFilePart(imageUrl: string): {
    type: 'file';
    mediaType: string;
    data: string | URL;
  } {
    const dataUri = /^data:([^;,]+);base64,([\s\S]*)$/.exec(imageUrl);
    if (dataUri) {
      return {
        type: 'file',
        mediaType: dataUri[1] || 'image/png',
        data: dataUri[2].replace(/\s+/g, ''),
      };
    }
    if (/^https?:\/\//i.test(imageUrl)) {
      return {
        type: 'file',
        mediaType: imageMediaTypeFromUrl(imageUrl),
        data: new URL(imageUrl),
      };
    }
    // Bare base64 payload (no scheme) — pass through as-is.
    return { type: 'file', mediaType: 'image/png', data: imageUrl };
  }

  async generateObjectWithModel<T>(
    orgId: string | undefined,
    providerId: string,
    version: string,
    modelId: string | undefined,
    args: { prompt?: string; messages?: any[]; system?: string; schema?: any; temperature?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const creds = orgId ? await this._credentialsForProvider(orgId, providerId, version) : null;
    if (!creds) {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }

    const adapter = this._resolveAI(providerId, { version, credentials: creds, orgId });
    if (!adapter) {
      throw new Error(`AI provider adapter "${providerId}" is not registered.`);
    }

    if (!modelId || modelId.trim().length === 0) {
      throw new BadRequestException('modelId is required');
    }

    const effectiveModel = modelId;

    return this._telemetry.startSpan(
      'ai.generateObjectWithModel',
      async (span) => {
        span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, providerId);
        span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, effectiveModel);
        if (orgId) span.setAttribute('ai.organizationId', orgId);

        const check = await this._budget.checkBudget('utility', orgId, providerId);
        if (!check.allowed) {
          throw new BudgetExceeded(check.reason ?? 'AI budget exceeded', 'utility', orgId);
        }

        const rawInput = this._extractInputText(args);
        const checkedInput = await this._guardrails.checkInput(rawInput, { orgId });

        const model = adapter.createLanguageModel(creds, effectiveModel, {
          temperature: args.temperature,
        });

        // Same LanguageModelV2 shapes as generateTextWithModel: system is a
        // string, user content is a parts array (a bare string used to be
        // iterated character-by-character by the providers).
        const promptPayload = args.messages || [
          ...(args.system ? [{ role: 'system', content: args.system }] : []),
          { role: 'user', content: [{ type: 'text', text: checkedInput }] },
        ];
        let result: any;
        try {
          result = await (model as any).doGenerate({
            prompt: promptPayload,
            responseFormat: { type: 'json' },
            abortSignal: args.signal,
          });
        } catch (err) {
          this._health.recordError(providerId);
          throw toProviderError(err, providerId, adapter, version);
        }
        const outputText = this._extractText(result);
        const checkedOutput = await this._guardrails.checkOutput(outputText, { orgId });

        this._health.recordSuccess(providerId);
        await this._recordUsage({
          usage: result.usage,
          span,
          orgId,
          providerId,
          modelId: effectiveModel,
          scope: 'utility',
        });

        if (!checkedOutput) {
          throw new Error('AI returned empty response for structured output');
        }
        const parsed = JSON.parse(checkedOutput);
        if (args.schema && typeof args.schema.parse === 'function') {
          return args.schema.parse(parsed) as T;
        }
        return parsed as T;
      },
      { 'ai.provider': providerId, 'ai.model': effectiveModel },
    );
  }

  async resolveProviderId(scope: AIScope, orgId?: string): Promise<string> {
    try {
      const config = await this._resolveConfig(scope, orgId);
      return config.providerId;
    } catch {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }
  }

  private _guardPrompt(prompt: any, orgId?: string): any {
    if (!prompt) return prompt;

    const guardText = (text: string) => this._guardrails.checkInput(text, { orgId });

    if (typeof prompt === 'string') {
      return guardText(prompt);
    }

    if (Array.isArray(prompt)) {
      return Promise.all(
        prompt.map(async (message: any) => {
          if (!message || typeof message !== 'object') return message;
          const cloned = { ...message };
          if (typeof cloned.content === 'string') {
            cloned.content = await guardText(cloned.content);
          } else if (Array.isArray(cloned.content)) {
            cloned.content = await Promise.all(
              cloned.content.map(async (part: any) => {
                if (part && typeof part === 'object' && typeof part.text === 'string') {
                  return { ...part, text: await guardText(part.text) };
                }
                return part;
              }),
            );
          }
          return cloned;
        }),
      );
    }

    return prompt;
  }

  private _applyOutputGuardrails(result: any, orgId?: string): any {
    if (!result) return result;
    const outputText = this._extractText(result);
    if (!outputText) return result;
    return this._guardrails.checkOutput(outputText, { orgId }).then((checkedOutput: string) => {
      if (checkedOutput === outputText) return result;
      const updated = { ...result };
      if (Array.isArray(updated.content)) {
        let applied = false;
        updated.content = updated.content.map((part: any) => {
          if (part && typeof part === 'object' && typeof part.text === 'string') {
            if (!applied) {
              applied = true;
              return { ...part, text: checkedOutput };
            }
            return { ...part, text: '' };
          }
          return part;
        });
      }
      if (typeof updated.text === 'string') {
        updated.text = checkedOutput;
      }
      return updated;
    });
  }

  private _wrapModelWithGovernance(
    raw: LanguageModel,
    config: ResolvedConfig,
    scope: AIScope,
    orgId?: string,
  ): LanguageModel {
    // NOTE: `raw` always comes from `languageModel()`, which already wrapped it in
    // `_wrapLanguageModelWithBudget` — usage and success/failure accounting are
    // recorded there exactly once with the provider that actually served the
    // request (including a fallback). This wrapper must NOT record again: doing
    // so would double-charge the budget ledger and mark the primary provider
    // healthy after a fallback succeeded. It only adds guardrails and telemetry.
    const guardAndGenerate = async (opts: any) => {
      const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }

      const guardedPrompt = await this._guardPrompt(opts?.prompt, orgId);

      return this._telemetry.startSpan(
        'ai.governed.doGenerate',
        async (span) => {
          span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
          span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
          if (orgId) span.setAttribute('ai.organizationId', orgId);

          const result = await (raw as any).doGenerate({ ...opts, prompt: guardedPrompt });
          return this._applyOutputGuardrails(result, orgId);
        },
        { 'ai.scope': scope },
      );
    };

    const guardAndStream = async (opts: any) => {
      const budgetCheck = await this._budget.checkBudget(scope, orgId, config.providerId);
      if (!budgetCheck.allowed) {
        throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', scope, orgId);
      }

      const guardedPrompt = await this._guardPrompt(opts?.prompt, orgId);

      return this._telemetry.startSpan(
        'ai.governed.doStream',
        async (span) => {
          span.setAttribute(TelemetryService.ATTR_GEN_AI_SYSTEM, config.providerId);
          span.setAttribute(TelemetryService.ATTR_GEN_AI_REQUEST_MODEL, config.modelId);
          if (orgId) span.setAttribute('ai.organizationId', orgId);

          return (raw as any).doStream({ ...opts, prompt: guardedPrompt });
        },
        { 'ai.scope': scope },
      );
    };

    return new Proxy(raw as object, {
      get(target, prop) {
        if (prop === 'doGenerate') return guardAndGenerate;
        if (prop === 'doStream') return guardAndStream;
        return (target as any)[prop];
      },
    }) as LanguageModel;
  }

  async resolveProviderRef(
    scope: AIScope,
    orgId?: string,
  ): Promise<{ providerId: string; version: string }> {
    try {
      const config = await this._resolveConfig(scope, orgId);
      return { providerId: config.providerId, version: config.version ?? 'v1' };
    } catch {
      throw new Error(AI_NOT_CONFIGURED_MESSAGE);
    }
  }

  async resolveConfigForScope(scope: AIScope, orgId?: string, options?: ReasoningOptions): Promise<ResolvedConfig | null> {
    try {
      return await this._resolveConfig(scope, orgId, options);
    } catch (err) {
      this._logger.warn(`Failed to resolve config for scope "${scope}": ${(err as Error).message}`);
      return null;
    }
  }

  hasCapability(
    adapterId: string,
    capability: keyof AICapabilities,
    version?: string,
  ): boolean {
    const adapter = this._resolveAI(adapterId, { version });
    return adapter?.capabilities?.[capability] === true;
  }

  async modelHasCapability(
    adapterId: string,
    modelId: string,
    capability: keyof AICapabilities,
    creds?: Record<string, string>,
    version?: string,
  ): Promise<boolean | null> {
    const adapter = this._resolveAI(adapterId, {
      credentials: creds,
      version,
    });
    if (!adapter) return null;
    const models = await adapter.listModels(creds || {});
    const model = models.find((m: { id: string }) => m.id === modelId);
    if (!model) return null;
    return model.capabilities?.[capability] ?? null;
  }

  getSurfaceDefaults(scope: AIScope): SurfaceDefaults {
    return SURFACE_DEFAULTS[scope];
  }

  getProviderHealth() {
    return this._health.getAllHealth();
  }
}
