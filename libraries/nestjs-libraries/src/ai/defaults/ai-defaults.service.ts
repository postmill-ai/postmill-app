import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
} from '@nestjs/common';
import { DefaultsResolutionService } from './defaults-resolution.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import {
  AiMediaService,
  type VideoGenerationResult,
} from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import {
  DefaultNotConfiguredError,
  DefaultOperationNotImplementedError,
} from './defaults.errors';
import { OrgDefaultModelRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-default-model.repository';
import { DefaultsSettingsValidator } from './defaults-settings.validator';
import { AI_MODEL_CATEGORIES, filterModelsByCategory } from './default-categories';
import { SetDefaultModelDto } from '@postmill-ai/nestjs-libraries/dtos/ai-settings/default-model.dto';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';
import { bustDefaultsCatalogCache, getOrCacheModelList } from './defaults-cache';
import { AIProviderAdapter } from '@postmill-ai/nestjs-libraries/ai/ai-provider.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { RuntimeContextFactory } from '@postmill-ai/nestjs-libraries/providers/runtime-context.factory';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { ProviderKernel, DEFAULT_VERSION } from '@postmill-ai/provider-kernel';
import { ProviderConfigDto } from '@postmill-ai/nestjs-libraries/types/provider-config.types';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import type { TimelineMediaContext } from '@postmill-ai/nestjs-libraries/media/timeline-job-context';

export { DefaultNotConfiguredError, DefaultOperationNotImplementedError };

export type ProviderConfigSummary = Pick<
  ProviderConfigDto,
  'identifier' | 'name' | 'enabled' | 'isActive' | 'version'
>;

@Injectable()
export class AiDefaultsService {
  constructor(
    private _resolution: DefaultsResolutionService,
    private _aiModelProvider: AIModelProvider,
    private _aiMediaService: AiMediaService,
    private _defaultsRepository: OrgDefaultModelRepository,
    private _settingsValidator: DefaultsSettingsValidator,
    private _providerResolution: ProviderResolutionService,
    private _runtimeContextFactory: RuntimeContextFactory,
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
    @Inject(forwardRef(() => OrgAiSettingsService))
    private _orgAiSettings: OrgAiSettingsService,
  ) {}

  // ── Provider catalog ───────────────────────────────────────────────────────

  // Resolve a single AI adapter through the ProviderKernel; undefined for an
  // unknown/unregistered provider (mirrors the old registry.getAdapter).
  resolveAdapter(identifier: string, version?: string): AIProviderAdapter | undefined {
    try {
      return this._providerResolution.resolveAI(identifier, version ? { version } : {});
    } catch {
      return undefined;
    }
  }

  // Enumerate the registered AI adapters (one per provider id) — replaces the
  // legacy in-memory registry enumeration.
  private _listAdapters(): AIProviderAdapter[] {
    const seen = new Set<string>();
    const out: AIProviderAdapter[] = [];
    for (const manifest of this._kernel?.listManifests('ai') ?? []) {
      if (seen.has(manifest.providerId)) continue;
      seen.add(manifest.providerId);
      const adapter = this.resolveAdapter(manifest.providerId, manifest.version);
      if (adapter) out.push(adapter);
    }
    return out;
  }

  private _aiVersionMeta(identifier: string) {
    const manifests = this._kernel?.versions('ai', identifier) ?? [];
    const latestActive = this._kernel?.latestActive('ai', identifier)?.manifest;
    const version = latestActive?.version ?? manifests[0]?.version ?? DEFAULT_VERSION;
    const status = latestActive?.status ?? manifests[0]?.status ?? 'active';
    const availableVersions = manifests.map((m) => ({
      version: m.version,
      status: m.status,
      credentialFields: m.credentialFields,
    }));
    return {
      version,
      status,
      availableVersions,
      credentialFields: latestActive?.credentialFields ?? manifests[0]?.credentialFields,
    };
  }

  async listProviders() {
    const adapters = this._listAdapters();
    return adapters.map((adapter) => {
      const meta = this._aiVersionMeta(adapter.identifier);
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

  async getProviderConfigSummary(orgId: string): Promise<{
    active: ProviderConfigSummary | null;
    providers: ProviderConfigSummary[];
    agentReady: boolean;
  }> {
    const active = await this._orgAiSettings.getActiveProvider(orgId);
    const allConfigs = await this._orgAiSettings.getProviders(orgId);
    // "active" only means a provider row is marked active — its credentials may
    // still be incomplete, in which case the agent scope cannot resolve and the
    // CopilotKit runtime handshake would fail. The frontend gates mounting
    // CopilotKit on this flag, so it must reflect actual agent resolution
    // (returns null on failure), not just the presence of an active row.
    const agentReady = !!(await this._aiModelProvider.resolveConfigForScope('agent', orgId));
    // Never ship decrypted provider credentials to the client (#53). The active
    // provider's credentials stay server-side for model resolution only.
    const safeActive = active
      ? (({ credentials, ...rest }) => ({ ...rest, ...this._aiVersionMeta(rest.identifier) }))(active as any)
      : null;
    return {
      active: safeActive,
      providers: allConfigs.map((p: any) => ({ ...p, ...this._aiVersionMeta(p.identifier) })),
      agentReady,
    };
  }

  // ── Model Defaults (per-org AI model defaults) ─────────────────────────────

  async getModelDefaults(orgId: string) {
    const resolved = await this._resolution.resolveAll('ai', orgId);
    const stored = await this._defaultsRepository.getAll(orgId, 'ai');
    return {
      categories: AI_MODEL_CATEGORIES.map((category) => {
        const r = resolved[category];
        const s = stored.find((row) => row.category === category);
        return {
          category,
          ...(r || {}),
          // Trust the resolver's source when a resolution exists — a stored row
          // whose model/provider fell through to auto-pick must not read 'stored'.
          source: r ? r.source : s ? 'stored' : null,
        };
      }),
    };
  }

  async setModelDefault(orgId: string, category: string, body: SetDefaultModelDto) {
    const safeCategory = AI_MODEL_CATEGORIES.find((c) => c === category);
    if (!safeCategory) {
      throw new BadRequestException(`Invalid model category: ${category}`);
    }
    const cleaned = this._sanitizeSettings('ai', safeCategory, body);
    await this._assertModelSupportsCategory(orgId, safeCategory, body);
    await this._defaultsRepository.upsert(orgId, 'ai', safeCategory, cleaned);
    this.bustDefaultsCatalogCache(orgId);
    return { category: safeCategory, success: true };
  }

  /**
   * Reject a stored default the category catalog does not offer. This is the
   * write-side counterpart to filtering the catalog: a direct API call must not
   * be able to pin a transcription-only model (Whisper) as a text default.
   * When the provider's live catalog cannot be enumerated we keep the historical
   * permissive behavior rather than blocking a valid save on a transient error.
   */
  private async _assertModelSupportsCategory(
    orgId: string,
    category: string,
    body: SetDefaultModelDto,
  ): Promise<void> {
    if (!body.model) return;
    const candidates = (await this._resolution.candidates('ai', category, orgId)) ?? [];
    const candidate = candidates.find(
      (c) => c.providerId === body.providerId && (!body.version || c.version === body.version),
    );
    if (!candidate) return;
    const catalogModels = await this._listCatalogModelsForCandidate(candidate, orgId);
    if (catalogModels.length === 0) return;
    const models = this._filterModelsByCategory(catalogModels, category);
    if (!models.some((model) => model.id === body.model)) {
      throw new BadRequestException(
        `Model "${body.model}" is not available for the "${category}" category on provider "${body.providerId}".`,
      );
    }
  }

  async clearModelDefault(orgId: string, category: string) {
    const safeCategory = AI_MODEL_CATEGORIES.find((c) => c === category);
    if (!safeCategory) {
      throw new BadRequestException(`Invalid model category: ${category}`);
    }
    await this._defaultsRepository.remove(orgId, 'ai', safeCategory);
    return { category: safeCategory, success: true };
  }

  async getModelDefaultsCatalog(orgId: string, category: string) {
    const safeCategory = AI_MODEL_CATEGORIES.find((c) => c === category);
    if (!safeCategory) {
      throw new BadRequestException(`Invalid model category: ${category}`);
    }
    const cacheKey = `settings:ai:defaults:catalog:${orgId}:${safeCategory}`;
    const cached = await ioRedis.get(cacheKey);
    if (cached) {
      return JSON.parse(cached);
    }

    const candidates = await this._resolution.candidates('ai', safeCategory, orgId);
    const options: { providerId: string; version: string; model?: string; label: string }[] = [];
    for (const c of candidates) {
      const providerLabel = this._providerLabel(c);
      if (!c.metadata.hasModelList || c.metadata.kind === 'action') {
        options.push({
          providerId: c.providerId,
          version: c.version,
          label: providerLabel,
        });
      } else {
        const models = await this._listModelsForCandidate(c, safeCategory, orgId);
        if (models.length === 0) {
          // Configured model-list provider whose catalog couldn't be enumerated
          // (transient API failure / empty list). Still offer a provider-level option
          // (no model) so a working provider stays selectable — mirrors the resolver's
          // undefined-model auto-pick. Without this, removing free-text entry would make
          // the default un-settable. After this fix, "catalog empty" ⇔ "no candidate".
          options.push({
            providerId: c.providerId,
            version: c.version,
            label: providerLabel,
          });
        }
        for (const m of models) {
          options.push({
            providerId: c.providerId,
            version: c.version,
            model: m.id,
            label: `${providerLabel}: ${m.label || m.id}`,
          });
        }
      }
    }
    const result = { category: safeCategory, options };
    await ioRedis.set(cacheKey, JSON.stringify(result), 'EX', 60);
    return result;
  }

  private _sanitizeSettings(
    domain: 'ai' | 'media',
    category: string,
    body: SetDefaultModelDto,
  ): SetDefaultModelDto {
    if (!body.settings || typeof body.settings !== 'object') return body;
    const cleaned = this._settingsValidator.validate(domain, category, body.settings, {
      providerId: body.providerId,
      model: body.model,
    });
    return { ...body, settings: cleaned };
  }

  bustDefaultsCatalogCache(orgId: string): void {
    // Delegated to a standalone helper so OrgAiSettingsService can bust the
    // cache without creating a dependency-injection cycle with this service.
    bustDefaultsCatalogCache(orgId);
  }

  private _providerLabel(candidate: { providerId: string; metadata: { uiName?: string } }): string {
    return candidate.metadata.uiName
      ? `${candidate.providerId}-${candidate.metadata.uiName}`
      : candidate.providerId;
  }

  private async _listCatalogModelsForCandidate(
    candidate: { providerId: string; version: string; metadata: any },
    orgId: string,
  ) {
    try {
      const config = await this._orgAiSettings.getByIdentifier(orgId, candidate.providerId, candidate.version);
      const credentials = config?.credentials ?? {};
      const mod = this._kernel?.get('ai', candidate.providerId, candidate.version);
      // Real runtime context (SSRF-safe fetch included) so adapters with a live
      // `listModels` can actually enumerate their catalog — the previous `{} as any`
      // stubs made every live fetch throw and silently fall back to the static list.
      const ctx = this._runtimeContextFactory.build({ credentials, orgId });
      const capability: any = mod?.create(ctx);
      if (!capability?.listModels) return [];
      const models = await getOrCacheModelList(
        'ai',
        candidate.providerId,
        candidate.version,
        credentials,
        () => capability.listModels(credentials),
      );
      return models || [];
    } catch {
      return [];
    }
  }

  private async _listModelsForCandidate(
    candidate: { providerId: string; version: string; metadata: any },
    category: string,
    orgId: string,
  ) {
    const models = await this._listCatalogModelsForCandidate(candidate, orgId);
    return this._filterModelsByCategory(models, category);
  }

  private _filterModelsByCategory(models: any[], category: string): any[] {
    return filterModelsByCategory(models, category);
  }

  // ── Text utilities ─────────────────────────────────────────────────────────

  async lowReasoningText(orgId: string, prompt: string, opts?: { temperature?: number; maxTokens?: number }) {
    return this._textForCategory('low-reasoning', orgId, prompt, opts);
  }

  async highReasoningText(orgId: string, prompt: string, opts?: { temperature?: number; maxTokens?: number }) {
    return this._textForCategory('high-reasoning', orgId, prompt, opts);
  }

  async workflow(
    orgId: string,
    messages: Array<{ role: string; content: string }>,
    opts?: { temperature?: number; maxTokens?: number; [key: string]: unknown },
  ) {
    const resolved = await this._require('ai', 'workflow', orgId);
    return this._aiModelProvider.generateTextWithModel(
      orgId,
      resolved.providerId,
      resolved.version,
      resolved.model,
      { messages, ...opts },
    );
  }

  async vision(orgId: string, imageUrl: string | string[], prompt: string, opts?: { signal?: AbortSignal }) {
    const resolved = await this._require('ai', 'vision', orgId);
    return this._aiModelProvider.generateTextWithModel(
      orgId,
      resolved.providerId,
      resolved.version,
      resolved.model,
      { imageUrl, prompt, signal: opts?.signal },
    );
  }

  async altText(orgId: string, imageUrl: string): Promise<{ altText: string }> {
    const resolved = await this._require('ai', 'vision', orgId);
    const altText = await this._aiModelProvider.generateTextWithModel(
      orgId,
      resolved.providerId,
      resolved.version,
      resolved.model,
      {
        imageUrl,
        prompt:
          'Describe this image in one concise sentence suitable as alt text. Return only the description, no markdown or explanation.',
      },
    );
    return { altText };
  }

  private async _textForCategory(
    category: 'low-reasoning' | 'high-reasoning',
    orgId: string,
    prompt: string,
    opts?: { temperature?: number; maxTokens?: number },
  ) {
    const resolved = await this._require('ai', category, orgId);
    return this._aiModelProvider.generateTextWithModel(
      orgId,
      resolved.providerId,
      resolved.version,
      resolved.model,
      { prompt, ...opts },
    );
  }

  // ── Media utilities (implemented) ──────────────────────────────────────────
  //
  // F-3: every media utility first resolves the org's configured media default for
  // its category and throws the typed `DefaultNotConfiguredError` (→ 409) when none
  // exists, BEFORE delegating to `AiMediaService`. Without this guard the delegation
  // would silently fall back to ANY capability-matching provider and surface a generic
  // `CapabilityNotAvailable` instead of the plan's typed "no default configured" error.
  // The success path (a default IS configured) is unchanged — `AiMediaService` still
  // re-resolves internally for the actual provider/model.

  async textToImageResult(
    orgId: string,
    prompt: string,
    opts?: { aspect?: 'square' | 'wide' | 'tall'; signal?: AbortSignal; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ) {
    await this._requireMedia(orgId, 'text-to-image');
    return this._aiMediaService.generateImageResult(prompt, {
      orgId,
      aspect: opts?.aspect,
      signal: opts?.signal,
      storeArtifact: opts?.storeArtifact,
      persistJobArtifact: opts?.persistJobArtifact,
      ...(opts?.userId ? { userId: opts.userId } : {}),
    });
  }

  async textToImage(
    orgId: string,
    prompt: string,
    opts?: { aspect?: 'square' | 'wide' | 'tall'; signal?: AbortSignal; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ) {
    await this._requireMedia(orgId, 'text-to-image');
    return this._aiMediaService.generateImage(prompt, {
      orgId,
      aspect: opts?.aspect,
      signal: opts?.signal,
      ...(opts?.storeArtifact !== undefined ? { storeArtifact: opts.storeArtifact } : {}),
      ...(opts?.persistJobArtifact !== undefined ? { persistJobArtifact: opts.persistJobArtifact } : {}),
      ...(opts?.userId ? { userId: opts.userId } : {}),
    });
  }

  async textToVideoResult(
    orgId: string,
    prompt: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<VideoGenerationResult> {
    await this._requireMedia(orgId, 'text-to-video');
    return this._aiMediaService.generateVideoResult(prompt, {
      orgId,
      ...(opts?.userId ? { userId: opts.userId } : {}),
      ...(opts?.orientation ? { orientation: opts.orientation } : {}),
      ...(opts?.designId ? { designId: opts.designId } : {}),
      ...(opts?.designTarget ? { designTarget: opts.designTarget } : {}),
    });
  }

  async textToVideo(
    orgId: string,
    prompt: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<string> {
    return (await this.textToVideoResult(orgId, prompt, opts)).artifact;
  }

  async textToSpeech(orgId: string, text: string, opts?: { voice?: string; userId?: string }) {
    await this._requireMedia(orgId, 'text-to-speech');
    return this._aiMediaService.textToSpeech(text, {
      orgId,
      voice: opts?.voice,
      ...(opts?.userId ? { userId: opts.userId } : {}),
    });
  }

  async textToMusic(
    orgId: string,
    prompt: string,
    context?: TimelineMediaContext & { userId?: string },
  ) {
    await this._requireMedia(orgId, 'text-to-music');
    return this._aiMediaService.generateAudio(prompt, { orgId, ...context });
  }

  async imageUpscale(orgId: string, imageUrl: string, userId?: string) {
    await this._requireMedia(orgId, 'image-upscale');
    return this._aiMediaService.upscaleImage(imageUrl, {
      orgId,
      ...(userId ? { userId } : {}),
    });
  }

  async imageBgRemove(
    orgId: string,
    imageUrl: string,
    userId?: string,
    options?: { storeArtifact?: boolean; persistJobArtifact?: boolean },
  ) {
    await this._requireMedia(orgId, 'image-bg-remove');
    return this._aiMediaService.removeBackground(imageUrl, {
      orgId,
      ...(options?.storeArtifact !== undefined
        ? { storeArtifact: options.storeArtifact }
        : {}),
      ...(options?.persistJobArtifact !== undefined
        ? { persistJobArtifact: options.persistJobArtifact }
        : {}),
      ...(userId ? { userId } : {}),
    });
  }

  async imageInpaint(orgId: string, imageUrl: string, maskUrl: string, prompt: string, userId?: string) {
    await this._requireMedia(orgId, 'image-inpaint');
    return this._aiMediaService.inpaintImage(imageUrl, maskUrl, prompt, {
      orgId,
      ...(userId ? { userId } : {}),
    });
  }

  async imageFocalPoint(orgId: string, imageUrl: string, userId?: string) {
    // Focal-point detection uses the AI vision default, not a media default.
    await this._require('ai', 'vision', orgId);
    return this._aiMediaService.detectFocalPoint(imageUrl, {
      orgId,
      ...(userId ? { userId } : {}),
    });
  }

  // ── Media utilities (pending new pipelines) ─────────────────────────────────

  async imageToImageResult(
    orgId: string,
    prompt: string,
    imageUrl: string,
    opts?: { signal?: AbortSignal; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean } | string,
  ) {
    await this._requireMedia(orgId, 'image-to-image');
    const options = typeof opts === 'string' ? { userId: opts } : opts;
    return this._aiMediaService.generateImageResult(prompt, {
      orgId,
      sourceUrl: imageUrl,
      ...(options?.storeArtifact !== undefined ? { storeArtifact: options.storeArtifact } : {}),
      ...(options?.persistJobArtifact !== undefined ? { persistJobArtifact: options.persistJobArtifact } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.userId ? { userId: options.userId } : {}),
    });
  }

  async imageToImage(
    orgId: string,
    prompt: string,
    imageUrl: string,
    opts?: { signal?: AbortSignal; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean } | string,
  ) {
    return (await this.imageToImageResult(orgId, prompt, imageUrl, opts)).image || '';
  }

  async imageToVideoResult(
    orgId: string,
    prompt: string,
    imageUrl: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<VideoGenerationResult> {
    await this._requireMedia(orgId, 'image-to-video');
    return this._aiMediaService.generateVideoResult(prompt, {
      orgId,
      ...(opts?.userId ? { userId: opts.userId } : {}),
      sourceUrl: imageUrl,
      ...(opts?.orientation ? { orientation: opts.orientation } : {}),
      ...(opts?.designId ? { designId: opts.designId } : {}),
      ...(opts?.designTarget ? { designTarget: opts.designTarget } : {}),
    });
  }

  async imageToVideo(
    orgId: string,
    prompt: string,
    imageUrl: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<string> {
    return (await this.imageToVideoResult(orgId, prompt, imageUrl, opts)).artifact;
  }

  async videoToVideoResult(
    orgId: string,
    prompt: string,
    videoUrl: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<VideoGenerationResult> {
    await this._requireMedia(orgId, 'video-to-video');
    return this._aiMediaService.generateVideoResult(prompt, {
      orgId,
      ...(opts?.userId ? { userId: opts.userId } : {}),
      sourceUrl: videoUrl,
      category: 'video-to-video',
      ...(opts?.orientation ? { orientation: opts.orientation } : {}),
      ...(opts?.designId ? { designId: opts.designId } : {}),
      ...(opts?.designTarget ? { designTarget: opts.designTarget } : {}),
    });
  }

  async videoToVideo(
    orgId: string,
    prompt: string,
    videoUrl: string,
    opts?: { orientation?: 'vertical' | 'horizontal'; userId?: string } & TimelineMediaContext,
  ): Promise<string> {
    return (await this.videoToVideoResult(orgId, prompt, videoUrl, opts)).artifact;
  }

  async imageSlide(
    orgId: string,
    prompt: string,
    imageUrls?: string[],
    opts?: {
      userId?: string;
      fitMode?: 'contain' | 'cover';
      aspect?: 'square' | 'wide' | 'tall';
      width?: number;
      height?: number;
    } & TimelineMediaContext,
  ) {
    await this._requireMedia(orgId, 'image-slide');
    return this._aiMediaService.generateSlide(orgId, prompt, imageUrls, opts);
  }

  async videoAvatar(
    orgId: string,
    script: string,
    opts?: { imageUrl?: string; avatarId?: string; userId?: string } & TimelineMediaContext,
  ) {
    await this._requireMedia(orgId, 'video-avatar');
    return this._aiMediaService.generateAvatar(script, {
      orgId,
      ...(opts?.userId ? { userId: opts.userId } : {}),
      sourceUrl: opts?.imageUrl,
      ...(opts?.designId ? { designId: opts.designId } : {}),
      ...(opts?.designTarget ? { designTarget: opts.designTarget } : {}),
    });
  }

  async videoCaption(orgId: string, videoUrl: string, userId?: string) {
    await this._requireMedia(orgId, 'video-caption');
    return userId
      ? this._aiMediaService.captionVideo(orgId, videoUrl, { userId })
      : this._aiMediaService.captionVideo(orgId, videoUrl);
  }

  async videoBackground(
    orgId: string,
    videoUrl: string,
    opts?: { model?: string; userId?: string } & TimelineMediaContext,
  ) {
    await this._requireMedia(orgId, 'video-background');
    return this._aiMediaService.removeVideoBackground(videoUrl, {
      orgId,
      ...(opts?.userId ? { userId: opts.userId } : {}),
      model: opts?.model,
      ...(opts?.designId ? { designId: opts.designId } : {}),
      ...(opts?.designTarget ? { designTarget: opts.designTarget } : {}),
    });
  }

  async videoUpscale(
    orgId: string,
    videoUrl: string,
    context?: TimelineMediaContext & { userId?: string },
  ) {
    await this._requireMedia(orgId, 'video-upscale');
    return this._aiMediaService.upscaleVideo(videoUrl, { orgId, ...context });
  }

  // ── Shared helpers ─────────────────────────────────────────────────────────

  private async _requireMedia(orgId: string, category: string) {
    return this._require('media', category, orgId);
  }

  private async _require(domain: 'ai' | 'media', category: string, orgId: string) {
    const resolved = await this._resolution.resolve(domain, category, orgId);
    if (!resolved) {
      throw new DefaultNotConfiguredError(category);
    }
    return resolved;
  }
}
