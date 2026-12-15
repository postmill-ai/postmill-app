import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { OrgDefaultModelRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-default-model.repository';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { RuntimeContextFactory } from '@postmill-ai/nestjs-libraries/providers/runtime-context.factory';
import {
  ProviderKernel,
  ProviderMetadata,
  AiCapability,
  type ModelListSource,
} from '@postmill-ai/provider-kernel';
import { MediaProviderAdapter } from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import {
  AI_MODEL_CATEGORIES,
  AI_MEDIA_CATEGORIES,
  AiMediaCategory,
  AiModelCategory,
  filterModelsByCategory,
} from './default-categories';
import { getOrCacheModelListWithSource } from './defaults-cache';

export interface ResolvedDefault {
  providerId: string;
  version: string;
  model?: string;
  settings?: Record<string, unknown>;
  source: 'stored' | 'auto';
}

interface CandidateProvider {
  providerId: string;
  version: string;
  metadata: ProviderMetadata;
}

@Injectable()
export class DefaultsResolutionService {
  private readonly _logger = new Logger(DefaultsResolutionService.name);

  constructor(
    private _repository: OrgDefaultModelRepository,
    @Inject(forwardRef(() => OrgAiSettingsService))
    private _orgAiSettings: OrgAiSettingsService,
    private _orgMediaSettings: OrgMediaProviderSettingsService,
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
    private _runtimeContextFactory: RuntimeContextFactory,
  ) {}

  async resolve(
    domain: 'ai' | 'media',
    category: string,
    orgId: string,
  ): Promise<ResolvedDefault | null> {
    const row = await this._repository.get(orgId, domain, category);
    const candidates = await this._candidates(domain, category, orgId);

    // 1) Stored row wins if the provider is still enabled and the stored model
    // still exists in the provider's catalog. The stored version is honored (v4
    // provider-framework pinning); if it is retired/unknown we fall back to the
    // latest active version and mark the default source: 'auto' so the UI can
    // prompt for re-selection.
    if (row) {
      const candidate = candidates.find((c) => c.providerId === row.providerId);
      if (candidate) {
        const storedVersion = row.version ?? candidate.version;
        let resolvedVersion = storedVersion;
        let source: ResolvedDefault['source'] = 'stored';

        const storedMod = this._kernel.get(domain, row.providerId, storedVersion);
        if (!storedMod || storedMod.manifest?.status === 'retired') {
          resolvedVersion =
            this._kernel.latestActive(domain, row.providerId)?.manifest.version ??
            candidate.version;
          source = 'auto';
        }

        const resolvedCandidate = { ...candidate, version: resolvedVersion };
        if (await this._modelExists(resolvedCandidate, row.model, category, orgId)) {
          return {
            providerId: row.providerId,
            version: resolvedVersion,
            model: row.model ?? undefined,
            settings: row.settings ? this._parseJson(row.settings) : undefined,
            source,
          };
        }
        // The org explicitly stored this default but the provider's (live)
        // catalog no longer lists the model — falling through silently swaps
        // their pick for an auto-selection, so leave a trace. A NULL model
        // (legacy seed of a model-less category) is worded distinctly so SQL
        // NULL is not confused with a literal 'null' model id.
        if (row.model == null) {
          this._logger.warn(
            `Stored ${domain} default ${row.providerId}@${resolvedVersion} ` +
              `(org ${orgId}, category ${category}) names no model — auto-picking instead.`,
          );
        } else {
          this._logger.warn(
            `Stored ${domain} default ${row.providerId}@${resolvedVersion} model "${row.model}" ` +
              `(org ${orgId}, category ${category}) is not in the provider catalog — auto-picking instead.`,
          );
        }
      }
    }

    // 2) Lazy auto-pick from the first candidate.
    const first = candidates[0];
    if (!first) {
      return null;
    }

    const model = await this._autoPickModel(first, category, orgId);
    return {
      providerId: first.providerId,
      version: first.version,
      model,
      source: 'auto',
    };
  }

  async resolveAll(
    domain: 'ai' | 'media',
    orgId: string,
  ): Promise<Record<string, ResolvedDefault>> {
    const categories = domain === 'ai' ? AI_MODEL_CATEGORIES : AI_MEDIA_CATEGORIES;
    const result: Record<string, ResolvedDefault> = {};
    for (const category of categories) {
      const resolved = await this.resolve(domain, category, orgId);
      if (resolved) {
        result[category] = resolved;
      }
    }
    return result;
  }

  async candidates(
    domain: 'ai' | 'media',
    category: string,
    orgId: string,
  ): Promise<CandidateProvider[]> {
    return this._candidates(domain, category, orgId);
  }

  /**
   * The model a specific provider would use for a category, without making it
   * the org default. Source-driven media fallbacks need this: after the org
   * default fails, each fallback must run the model that belongs to the
   * requested category (e.g. image-to-video), not whatever its generic video
   * path would pick. Returns undefined when the provider is not a candidate for
   * the category (including action-only providers, which have no model).
   */
  async resolveCategoryModel(
    domain: 'ai' | 'media',
    category: string,
    providerId: string,
    version: string,
    orgId: string,
  ): Promise<string | undefined> {
    const candidates = await this._candidates(domain, category, orgId);
    const candidate = candidates.find((c) => c.providerId === providerId);
    if (!candidate) return undefined;
    return this._autoPickModel({ ...candidate, version }, category, orgId);
  }

  /**
   * The org's stored default row for a category, whether or not it still
   * resolves — a disabled/removed provider leaves the row behind. Lets a
   * caller distinguish "nothing was ever configured" (block-worthy) from
   * "configured but the provider is gone" (warn-and-degrade).
   */
  async storedDefault(
    domain: 'ai' | 'media',
    category: string,
    orgId: string,
  ) {
    return this._repository.get(orgId, domain, category);
  }

  private async _candidates(
    domain: 'ai' | 'media',
    category: string,
    orgId: string,
  ): Promise<CandidateProvider[]> {
    const candidateSet = new Map<string, CandidateProvider>();

    if (domain === 'ai') {
      const aiProviders = await this._orgAiSettings.getProviders(orgId);
      for (const p of aiProviders) {
        if (!p.enabled || !p.isConfigured) continue;
        const metadata = this._kernel.getMetadata('ai', p.identifier, p.version ?? 'v1');
        if (!metadata) continue;
        if (!metadata.domains.includes('ai')) continue;
        if (!metadata.modelCategories?.includes(category)) continue;
        candidateSet.set(p.identifier, {
          providerId: p.identifier,
          version: p.version ?? 'v1',
          metadata,
        });
      }
    } else {
      // Media candidates = union of enabled Media providers and enabled AI providers
      // whose metadata lists the media category. Primary media provider first.
      const mediaProviders = await this._orgMediaSettings.getProviders(orgId);
      const aiProviders = await this._orgAiSettings.getProviders(orgId);

      // Determine primary media provider (isActive + enabled + configured).
      // Row-backed providers (explicit media config) outrank providers that only
      // qualify via universal AI-credential inheritance — otherwise a hub saved
      // as LLM-first captures every media default purely by registration order.
      // The sort is stable, so registration order is preserved within each group.
      const enabledMedia = mediaProviders
        .filter((p) => p.enabled && p.isConfigured)
        .sort((a, b) => Number(b.hasExplicitRow) - Number(a.hasExplicitRow));
      const primaryMedia = enabledMedia.find((p) => p.isActive) || enabledMedia[0];

      const addCandidate = (providerId: string, version: string, metadata: ProviderMetadata) => {
        if (candidateSet.has(providerId)) return;
        candidateSet.set(providerId, { providerId, version, metadata });
      };

      if (primaryMedia) {
        const metadata = this._kernel.getMetadata('media', primaryMedia.identifier, primaryMedia.version ?? 'v1');
        if (metadata && metadata.mediaCategories?.includes(category)) {
          addCandidate(primaryMedia.identifier, primaryMedia.version ?? 'v1', metadata);
        }
      }

      for (const p of enabledMedia) {
        if (p.identifier === primaryMedia?.identifier) continue;
        const metadata = this._kernel.getMetadata('media', p.identifier, p.version ?? 'v1');
        if (!metadata) continue;
        if (!metadata.mediaCategories?.includes(category)) continue;
        addCandidate(p.identifier, p.version ?? 'v1', metadata);
      }

      for (const p of aiProviders) {
        if (!p.enabled || !p.isConfigured) continue;
        const metadata = this._kernel.getMetadata('ai', p.identifier, p.version ?? 'v1');
        if (!metadata) continue;
        if (!metadata.domains.includes('media')) continue;
        if (!metadata.mediaCategories?.includes(category)) continue;
        addCandidate(p.identifier, p.version ?? 'v1', metadata);
      }
    }

    return Array.from(candidateSet.values());
  }

  private async _autoPickModel(
    candidate: CandidateProvider,
    category: string,
    orgId: string,
  ): Promise<string | undefined> {
    if (candidate.metadata.kind === 'action') {
      return undefined;
    }

    const { models } = await this._listModels(candidate, category, orgId);
    if (!models || models.length === 0) {
      return undefined;
    }

    const hints = candidate.metadata.modelHints?.[category];
    if (hints && hints.length > 0) {
      for (const hint of hints) {
        const match = models.find((m: { id: string }) => m.id.includes(hint));
        if (match) return match.id;
      }
      // Every hint missed the live catalog — the hint list is stale against this
      // provider (catalogs churn; seen live with openrouter seeding the
      // openrouter/auto-beta router alias). Make the silent models[0] fallback
      // observable so the metadata can be re-pointed.
      this._logger.warn(
        `No modelHints matched for ${candidate.providerId}@${candidate.version} category "${category}" (org ${orgId}, hints: ${hints.join(', ')}) — falling back to first catalog entry "${models[0].id}".`
      );
    }

    return models[0].id;
  }

  private async _modelExists(
    candidate: CandidateProvider,
    model: string | null,
    category: string,
    orgId: string,
  ): Promise<boolean> {
    if (candidate.metadata.kind === 'action') {
      return true;
    }
    if (!model) {
      return false;
    }
    const { models, catalogModels, source } = await this._listModels(candidate, category, orgId);
    const catalog = catalogModels ?? models;
    if (!catalog || catalog.length === 0) {
      // Cannot verify against the current catalog; conservatively keep the stored default
      // rather than discarding a user choice due to a transient listModels failure.
      return true;
    }
    if (models?.some((m: { id: string }) => m.id === model)) {
      return true;
    }
    const presentInCatalog = catalog.some((m: { id: string }) => m.id === model);
    if (source === 'fallback' && !presentInCatalog) {
      // The live catalog could not be fetched, so this is the adapter's static
      // fallback — not evidence the stored model was retired. Never reject a
      // stored default because it is missing from a partial catalog; that is
      // exactly the silent-swap bug this guard prevents (KAN-1514).
      this._logger.warn(
        `Stored default model "${model}" for ${candidate.providerId}@${candidate.version} ` +
          `(org ${orgId}, category ${category}) is absent from the static fallback catalog; ` +
          `keeping it because the live catalog could not be fetched.`,
      );
      return true;
    }
    // In the AI catalog but not in the requested category (e.g. Whisper is
    // speech-only) is an explicit rejection even when the list came from the
    // static fallback: it is present there with text disabled, so keeping it
    // would dispatch a non-chat model as a text default.
    return false;
  }

  private _staticMediaModels(
    candidate: CandidateProvider,
    category: string,
  ): Array<{ id: string }> | undefined {
    const list = candidate.metadata.mediaModels?.[category];
    if (!Array.isArray(list) || list.length === 0) return undefined;
    return list.map((m) => ({ id: m.id }));
  }

  private async _listModels(
    candidate: CandidateProvider,
    category: string,
    orgId: string,
  ): Promise<{
    models: Array<{ id: string }> | undefined;
    catalogModels: Array<{ id: string }> | undefined;
    source: ModelListSource;
  }> {
    // Resolve the capability to call listModels. AI providers expose listModels on the AI adapter;
    // media providers expose it on the media adapter. Use the org's actual credentials where
    // available so dynamic provider catalogs can be fetched authentically.
    try {
      const metadata = candidate.metadata;
      const isMediaCandidate = metadata.domains.includes('media') && metadata.mediaCategories?.includes(category);
      const domain = isMediaCandidate ? 'media' : 'ai';
      const credentials = await this._credentialsForCandidate(domain, candidate, orgId);
      const mod = this._kernel.get(domain, candidate.providerId, candidate.version);
      const ctx = this._runtimeContextFactory.build({ credentials, orgId });
      const capability = mod?.create(ctx);

      // 1.5: the two domains' listModels contracts differ — media takes
      // (operation, MediaCredentialOptions), AI takes the plain creds map. Type
      // each branch so the compiler enforces the signature (the previous
      // `any` cast passed the runtime CONTEXT where AI expected creds → apiKey
      // was undefined → placeholder catalog → wrong/dropped stored default).
      if (isMediaCandidate) {
        const media = capability as MediaProviderAdapter | undefined;
        if (!media?.listModels) {
          // Provider exposes no live catalog: the committed static list IS its
          // catalog, so it is authoritative (not a failed-fetch fallback).
          const staticModels = this._staticMediaModels(candidate, category);
          return { models: staticModels, catalogModels: staticModels, source: 'live' };
        }
        const operation = this._categoryToOperation(category);
        const { models: live, source } = await getOrCacheModelListWithSource(
          'media',
          candidate.providerId,
          candidate.version,
          credentials,
          () => media.listModels!(operation, { credentials }),
          operation,
        );
        // A transient empty live catalog should not hide a static fallback.
        if (!live || live.length === 0) {
          const models = this._staticMediaModels(candidate, category) || live;
          return { models, catalogModels: models, source: 'fallback' };
        }
        return { models: live, catalogModels: live, source };
      }

      const ai = capability as Pick<AiCapability, 'listModels'> | undefined;
      if (!ai?.listModels) {
        return { models: undefined, catalogModels: undefined, source: 'fallback' };
      }
      const { models, source } = await getOrCacheModelListWithSource(
        'ai',
        candidate.providerId,
        candidate.version,
        credentials,
        () => ai.listModels!(credentials),
      );
      // Category membership is part of existence for AI defaults. Without this,
      // a stored Whisper (speech-only, kind: 'text') row still "exists" in the
      // provider catalog and is returned as a text/chat default, which then fails
      // at the chat-completions endpoint. Keep the raw catalog too so fallback
      // validation can tell "absent from a partial list" (keep, KAN-1514) apart
      // from "present but not a text model" (reject).
      return {
        models: models ? filterModelsByCategory(models, category) : undefined,
        catalogModels: models,
        source,
      };
    } catch (err) {
      this._logger.warn(
        `listModels failed for ${candidate.providerId}@${candidate.version} category ${category}: ${(err as Error).message}`,
      );
      const models = this._staticMediaModels(candidate, category);
      return { models, catalogModels: models, source: 'fallback' };
    }
  }

  private async _credentialsForCandidate(
    domain: 'ai' | 'media',
    candidate: CandidateProvider,
    orgId: string,
  ): Promise<Record<string, string>> {
    try {
      if (domain === 'ai') {
        const config = await this._orgAiSettings.getByIdentifier(orgId, candidate.providerId, candidate.version);
        return config?.credentials ?? {};
      }
      const config = await this._orgMediaSettings.getConfigForProvider(orgId, candidate.providerId, candidate.version);
      return config?.credentials ?? {};
    } catch {
      return {};
    }
  }

  private _categoryToOperation(category: string): 'image' | 'video' | 'audio' {
    // Simplified mapping for listModels calls. The full mapping lives in
    // default-categories.ts, but listModels only understands the kernel's
    // MediaOperation union ('image' | 'video' | 'audio').
    switch (category) {
      case 'text-to-image':
      case 'image-to-image':
      case 'image-upscale':
      case 'image-bg-remove':
      case 'image-inpaint':
      case 'image-outpaint':
      case 'image-slide':
      case 'image-focal-point':
        return 'image';
      case 'text-to-video':
      case 'image-to-video':
      case 'video-to-video':
      case 'video-background':
      case 'video-upscale':
      case 'video-avatar':
        return 'video';
      case 'text-to-music':
      case 'text-to-speech':
        return 'audio';
      // video-caption is speech-to-text (STT) → audio model catalog, not 'image'.
      case 'video-caption':
        return 'audio';
      default:
        return 'image';
    }
  }

  private _parseJson(value: string): Record<string, unknown> | undefined {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }
}
