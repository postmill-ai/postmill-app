import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { randomBytes, randomUUID } from 'crypto';
import sharp from 'sharp';
import type { AIMediaJob } from '@prisma/client';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { DefaultsResolutionService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service';
import { IMAGE_SETTINGS_KEYS } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-settings.validator';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { OrgAiSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { MediaJobLifecycleService, UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { BudgetService } from './budget.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { redactErrorForTelemetry } from '@postmill-ai/helpers/utils/url-redaction';
import { parseDataUrl } from '@postmill-ai/nestjs-libraries/upload/data.url';
import { readValidatedImageSource } from '@postmill-ai/nestjs-libraries/media/image-source';
import { compositeMagicGrabBackground } from '@postmill-ai/nestjs-libraries/media/magic-grab-composite';
import {
  GENERATED_IMAGE_SOURCE_MAX_BYTES,
  IMAGE_SOURCE_MAX_BYTES,
} from '@postmill-ai/nestjs-libraries/media/image-source.limits';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { resolveVisionImageUrl } from '@postmill-ai/nestjs-libraries/ai/vision-image-url';
import {
  MediaProviderAdapter,
  MediaProviderCapabilities,
  MediaGenerationResult,
  MediaJobSubmission,
} from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import type { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import type { MediaGenerateOptions, OutpaintMode } from '@postmill-ai/provider-kernel';
import { buildOutpaintPrompt } from '@postmill-ai/provider-kernel';
// Type-only imports: SlideService/CaptionService both inject back into this AI module
// (slide -> AiDefaultsService -> AiMediaService; caption -> AiMediaService), so a runtime
// value-import here closes a circular `require` that leaves AiMediaService `undefined` at
// decorator-metadata time (boot-time DI failure). They are only ever resolved lazily via
// `moduleRef.get(...)` at call-time, so the runtime class is `require`d inside the methods.
import type { SlideService } from '@postmill-ai/nestjs-libraries/media/slide/slide.service';
import type { CaptionService } from '@postmill-ai/nestjs-libraries/media/caption/caption.service';
import { BudgetExceeded, CapabilityNotAvailable } from './errors';
import { parseFontMetadata } from '@postmill-ai/nestjs-libraries/media/designer-doc/font-metadata';
import type {
  GenerationOperation,
  MediaOperation,
} from '@postmill-ai/nestjs-libraries/ai/governance/media-operation.types';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';
import {
  AI_MEDIA_CATEGORIES,
  MEDIA_CATEGORY_OPERATION,
  type AiMediaCategory,
} from '@postmill-ai/nestjs-libraries/ai/defaults/default-categories';
import { MODEL_ALLOWLIST } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-catalog.allowlist';
import {
  serializeTimelineDesignTarget,
  type TimelineMediaContext,
} from '@postmill-ai/nestjs-libraries/media/timeline-job-context';

// Bounded retry for transient spend-ledger failures. If every attempt fails,
// the admission lease is kept as a backstop instead of being released (KAN-2396).
const SPEND_RECORD_ATTEMPTS = 3;
const MEDIA_QUEUE_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Read-only, credential-free view of which media providers are active per operation.
// Surfaced to non-admin users (4F) so they can see what media capabilities the org
// has configured without exposing any provider secrets.
export interface MediaProviderSummaryEntry {
  operation: MediaOperation;
  available: boolean;
  providers: { id: string; enabled: boolean; c2paAvailable: boolean }[];
}

// Single, honest "can this media tool run?" signal — keyed off the SAME predicate the
// generation path uses (`_resolveForOperation`, incl. the image AI-fallback), so the
// Settings disable-state, the composer/Designer gating, and the actual generate endpoints
// can never disagree. `operations` is the authoritative availability (what consumers gate
// on); `tools` projects it onto the 17 user-facing categories with best-effort
// provider/model detail for display.
export interface MediaToolStatusEntry {
  available: boolean;
  provider?: string;
  version?: string;
  model?: string;
  reason?: string;
}
export interface MediaToolStatus {
  operations: Record<MediaOperation, { available: boolean; provider?: string }>;
  tools: Record<AiMediaCategory, MediaToolStatusEntry>;
}

export type VideoOrientation = 'vertical' | 'horizontal';

// Public API video requests speak in terms of the finished clip's orientation,
// while media adapters consume provider-neutral aspect hints (`aspect`) or an
// explicit ratio (`aspectRatio`). Map once here so every downstream path (the
// tracked and untracked async job submissions) receives the same setting.
export function videoOrientationToGenerationOptions(
  orientation?: VideoOrientation,
): { aspect?: 'tall' | 'wide'; aspectRatio?: string } {
  if (orientation === 'vertical') return { aspect: 'tall', aspectRatio: '9:16' };
  if (orientation === 'horizontal') return { aspect: 'wide', aspectRatio: '16:9' };
  return {};
}

export interface StoredImageFile {
  id: string;
  path: string;
  name: string;
}

interface SaveUrlToFileOptions {
  internal?: 'design-asset' | 'media-job-artifact';
  source?: string;
  jobId?: string;
  maxBytes?: number;
  queueArtifactExpiresAt?: Date;
  /** Run the paid storage write + File insert under the caller's fence/lease. */
  writeGuard?: <T>(write: () => Promise<T>) => Promise<T>;
}

export interface ImageGenerationResult extends MediaGenerationResult {
  storedFile?: StoredImageFile;
  storedFiles?: StoredImageFile[];
  storageUncertain?: boolean;
}

export interface ImageEditResult {
  url: string;
  storedFile?: StoredImageFile;
  storageUncertain?: boolean;
}

class ImageSaveOutcomeUnknownError extends Error {}

export interface ImageGenerationOptions {
  size?: string;
  aspect?: 'square' | 'wide' | 'tall';
  orgId?: string;
  userId?: string;
  isVertical?: boolean;
  sourceUrl?: string;
  signal?: AbortSignal;
  /** Create a visible library File for the primary result. */
  storeArtifact?: boolean;
  /** Keep a job-owned queue copy; false for caller-owned intermediates. */
  persistJobArtifact?: boolean;
}

export interface VideoGenerationResult {
  artifact: string;
  /**
   * Whether the selected provider can honour the requested orientation.
   * `null` when the caller did not request one (internal studio/agent calls).
   */
  orientationApplied: boolean | null;
}

export interface VideoOrientationInputJson {
  orientation: VideoOrientation;
  orientationApplied: boolean;
}

// Read back the orientation decision recorded on a tracked job so the public
// poll route can return the same flag as the submit response.
export function videoOrientationAppliedFromInputJson(
  inputJson?: string | null,
): boolean | null {
  if (!inputJson) return null;
  try {
    const parsed = JSON.parse(inputJson) as Partial<VideoOrientationInputJson>;
    return typeof parsed.orientationApplied === 'boolean'
      ? parsed.orientationApplied
      : null;
  } catch {
    return null;
  }
}

const ALL_MEDIA_OPERATIONS: MediaOperation[] = [
  'image',
  'video',
  'audio',
  'avatar',
  'tts',
  'stt',
  'upscale',
  'bg-remove',
  'inpaint',
  'outpaint',
  'focal-point',
  'slide',
  'caption',
  'video-bg',
  'video-upscale',
];

// Capability-driven resolution (§11.2): each media operation maps onto the adapter
// capability flag that declares support for it.
const OPERATION_CAPABILITY: Record<MediaOperation, keyof MediaProviderCapabilities> = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  avatar: 'avatar',
  tts: 'tts',
  stt: 'stt',
  upscale: 'upscale',
  'bg-remove': 'bgRemove',
  inpaint: 'inpaint',
  outpaint: 'outpaint',
  'focal-point': 'image',
  slide: 'image',
  caption: 'stt',
  'video-bg': 'videoBg',
  'video-upscale': 'videoUpscale',
};

// Postmill BYOK model: AI media generation is unlimited and no longer consumes
// legacy ai_images / ai_videos credits. creditType is kept as a nullable column
// for observability but is always undefined for new jobs.
const OPERATION_CREDIT_TYPE: Record<MediaOperation, undefined> = {
  image: undefined,
  upscale: undefined,
  'bg-remove': undefined,
  inpaint: undefined,
  outpaint: undefined,
  video: undefined,
  avatar: undefined,
  audio: undefined,
  tts: undefined,
  stt: undefined,
  'focal-point': undefined,
  slide: undefined,
  caption: undefined,
  'video-bg': undefined,
  'video-upscale': undefined,
};

// Operations whose output is freshly generated/edited visual media — eligible for
// C2PA provenance signing (§3.5.20). TTS/STT audio + transcription are excluded.
const PROVENANCE_OPERATIONS = new Set<MediaOperation>([
  'image',
  'video',
  'avatar',
  'upscale',
  'inpaint',
  'outpaint',
  'bg-remove',
  'slide',
  'caption',
  'video-bg',
  'video-upscale',
]);

const SYNCHRONOUS_IMAGE_OPERATIONS = new Set<MediaOperation>([
  'image',
  'upscale',
  'inpaint',
  'outpaint',
  'bg-remove',
]);

interface ProvenanceSettings {
  enabled?: boolean;
  signingKey?: unknown;
  signGenerativeOnly?: boolean;
  embedMode?: 'in-file' | 'sidecar' | 'both';
}

interface CostLedgerLike {
  charge(entry: {
    id: string;
    runId: string;
    tenantId?: string;
    stepId: string;
    provider: string;
    operation: string;
    modelId: string;
    inputUnits: number;
    outputUnits: number;
    inputUnitType: string;
    outputUnitType: string;
    usd: number;
    at: string;
  }): Promise<unknown>;
}

interface ProvenanceSignerLike {
  sign(
    artifactUrl: string,
    manifest: {
      title: string;
      format: string;
      claimGenerator: string;
      pipelineDefHash: string;
      runId: string;
      generatedAt: string;
      assertions: unknown[];
    },
  ): Promise<{ manifestUri?: string } | undefined>;
}

interface ResolvedMediaProvider {
  adapter: MediaProviderAdapter;
  credentials: Record<string, string>;
  version: string;
  // Present only for the org's configured default candidate: the stored/auto-picked
  // model and its saved tunables. Forwarded into adapter calls so the default the
  // org picked in Settings → Content → Media Defaults actually takes effect.
  model?: string;
  settings?: Record<string, unknown>;
}

type AsyncOperation = 'video' | 'audio' | 'avatar';

// Removes a temporary inline image-edit input (File row + stored object) after
// the provider call that needed it has finished.
type TransientInputCleanup = () => Promise<void>;

@Injectable()
export class AiMediaService {
  private _logger = new Logger(AiMediaService.name);

  constructor(
    private _aiSettings: AiSettingsService,
    private _aiModelProvider: AIModelProvider,
    private _aiSettingsManager: AiSettingsManager,
    private _resolution: ProviderResolutionService,
    @Optional() private _defaultsResolution?: DefaultsResolutionService,
    @Optional() private _orgMediaProviderSettings?: OrgMediaProviderSettingsService,
    @Optional() private _lifecycle?: MediaJobLifecycleService,
    // layering: sanctioned leaf-read of OrgAiSettingsRepository.
    // OrgAiSettingsService imports ProviderCredentialLinkService from the media-providers
    // package, so routing this universal-credential fallback "up" through the AI service
    // would create a Nest DI cycle. The read is credential-decryption only, behaviour-neutral.
    @Optional() private _orgAiSettingsRepository?: OrgAiSettingsRepository,
    @Optional() private _encryptionService?: EncryptionService,
    @Optional() private _moduleRef?: ModuleRef,
    @Optional() private _budget?: BudgetService,
    @Optional() private _storageService?: StorageService,
    @Optional() private _fileService?: FileService,
    @Optional() private _brandsService?: BrandsService,
    @Optional() private _notificationService?: NotificationService,
  ) {}

  async getJob(id: string, orgId: string) {
    return this._lifecycle?.getJob(id, orgId) ?? null;
  }

  // Resolve a media adapter through the ProviderKernel; returns null for an
  // unknown/unregistered provider (mirrors the old registry.get semantics).
  private _resolveMediaAdapter(
    identifier: string,
    options: { version?: string; credentials?: Record<string, string>; orgId?: string } = {},
  ): MediaProviderAdapter | null {
    try {
      return this._resolution.resolveMedia(identifier, options);
    } catch {
      return null;
    }
  }

  // Map a runtime media operation onto the default-model categories that can
  // satisfy it. `sourceUrl` hints at image-to-image / image-to-video variants.
  private _defaultCategoriesForOperation(
    operation: MediaOperation,
    sourceUrl?: string,
  ): string[] {
    switch (operation) {
      case 'image':
        return sourceUrl ? ['image-to-image'] : ['text-to-image'];
      case 'video':
        return sourceUrl ? ['image-to-video', 'video-to-video'] : ['text-to-video'];
      case 'audio':
        return ['text-to-music'];
      case 'tts':
        return ['text-to-speech'];
      case 'stt':
        return ['video-caption'];
      case 'upscale':
        return ['image-upscale'];
      case 'bg-remove':
        return ['image-bg-remove'];
      case 'inpaint':
        return ['image-inpaint'];
      case 'outpaint':
        return ['image-outpaint'];
      case 'avatar':
        return ['video-avatar'];
      case 'video-bg':
        return ['video-background'];
      case 'video-upscale':
        return ['video-upscale'];
      default:
        return [];
    }
  }

  // Capability check for an operation. The 'audio' operation is MUSIC
  // generation, but openai/elevenlabs (and the other speech hubs) declare
  // `audio: true` for speech TTS — routing a music prompt there speaks the
  // prompt instead of composing. A TTS-flagged adapter is therefore never an
  // audio-generation candidate (replicate/fal/suno/stability/minimax — the
  // real music providers — all declare `tts: false`).
  private _supportsOperation(
    adapter: MediaProviderAdapter,
    operation: MediaOperation,
  ): boolean {
    if (!adapter.capabilities[OPERATION_CAPABILITY[operation]]) return false;
    if (operation === 'audio' && adapter.capabilities.tts) return false;
    return true;
  }

  // Resolve the org's configured default for a media operation, if any.
  // Falls back to the org's AI provider credentials when the default is an
  // AI-registered media adapter without a dedicated MediaProviderConfig row.
  // When the caller passes an explicit `category` (e.g. 'video-to-video'),
  // resolve that category directly instead of falling through the operation-based
  // category list. This prevents a configured video-to-video default from being
  // shadowed by an image-to-video default when the source is a video.
  private async _resolveDefaultForOperation(
    operation: MediaOperation,
    orgId?: string,
    sourceUrl?: string,
    category?: string,
  ): Promise<ResolvedMediaProvider | null> {
    if (!orgId || !this._defaultsResolution || !this._orgMediaProviderSettings) {
      return null;
    }

    const categories = category
      ? [category]
      : this._defaultCategoriesForOperation(operation, sourceUrl);

    for (const category of categories) {
      const resolved = await this._defaultsResolution.resolve('media', category, orgId);
      if (!resolved) continue;

      const credentials = await this._credentialsForMediaProvider(
        orgId,
        resolved.providerId,
        resolved.version,
      );
      if (!credentials || Object.keys(credentials).length === 0) continue;

      const adapter = this._resolveMediaAdapter(resolved.providerId, {
        version: resolved.version,
        credentials,
        orgId,
      });
      if (!adapter || !this._supportsOperation(adapter, operation)) continue;

      return {
        adapter,
        credentials,
        version: resolved.version,
        model: resolved.model,
        settings: resolved.settings,
      };
    }

    return null;
  }

  private async _credentialsForMediaProvider(
    orgId: string,
    providerId: string,
    version = 'v1',
  ): Promise<Record<string, string> | null> {
    // 1) Dedicated media provider config (also handles OpenAI/MiniMax mirror and
    // universal AI-credential providers such as Qwen).
    const mediaConfig = await this._orgMediaProviderSettings
      ?.getConfigForProvider(orgId, providerId, version)
      .catch(() => null);
    if (mediaConfig && Object.keys(mediaConfig.credentials).length > 0) {
      return mediaConfig.credentials;
    }

    // 1.1 (review): a null step-1 result is ambiguous — "no media row" vs "media
    // row explicitly DISABLED". When the org deliberately switched the media
    // provider off (e.g. openai media off to stop image spend, LLM kept on),
    // falling through to the raw AI row below would route around that disable
    // and keep billing the key on this surface. Stop here instead.
    if (
      typeof this._orgMediaProviderSettings?.isProviderExplicitlyDisabled ===
        'function' &&
      (await this._orgMediaProviderSettings
        .isProviderExplicitlyDisabled(orgId, providerId)
        .catch(() => false))
    ) {
      return null;
    }

    // 2) Fall back to a plain AIOrgProviderConfig for AI providers that expose a
    // media adapter but have no media-side row. Version-agnostic read (1.2 — a
    // v2-pinned AI row must still be found) and the AI row's own `enabled:false`
    // is honored (1.1b).
    // layering: sanctioned leaf-read (see constructor comment for DI-cycle rationale).
    if (!this._orgAiSettingsRepository || !this._encryptionService) return null;
    const aiConfig = await this._orgAiSettingsRepository
      .findAnyByIdentifier(orgId, providerId)
      .catch(() => null);
    if (!aiConfig?.credentials || aiConfig.enabled === false) return null;
    try {
      const decrypted = this._encryptionService.decrypt(aiConfig.credentials);
      return JSON.parse(decrypted) as Record<string, string>;
    } catch {
      return null;
    }
  }

  private async _assertMediaBudget(
    orgId: string | undefined,
    providerId: string,
    operation: MediaOperation,
  ): Promise<string | undefined> {
    if (!this._budget) return undefined;
    const check = await this._budget.checkBudget('media', orgId, providerId, {
      // Lease the operation's known flat cost, not the 1 USD default: with a
      // small remaining headroom the default lets the first in-flight call take
      // all of it and rejects every concurrent call that is collectively under
      // the cap (KAN-2724).
      reservationUsd: OPERATION_COST_USD[operation],
    });
    if (!check.allowed) {
      throw new BudgetExceeded(check.reason || 'Budget exceeded', 'media', orgId);
    }
    return check.reservationId;
  }

  // Lazy, guarded singletons for the @reaatech media-pipeline infra packages.
  // `null` = not yet resolved; `false` = resolved-and-unavailable (don't retry).
  private _costLedger: CostLedgerLike | null | false = null;
  private _provenanceSigner: ProvenanceSignerLike | null | false = null;

  invalidateProviderCache(): void {
    this._costLedger = null;
    this._provenanceSigner = null;
  }

  // Detect a normalized focal point for an image using the org's vision-capable AI
  // provider when available. Falls back to center (0.5, 0.5) non-fatally when AI is
  // off, the model lacks vision, or the call fails.
  async listVoices(
    orgId: string,
    options?: { provider?: string },
  ): Promise<Array<{ id: string; label: string; previewUrl?: string }>> {
    if (!options?.provider) {
      const [candidate] = await this._resolveForOperation(orgId, 'tts');
      if (candidate && typeof candidate.adapter.listVoices === 'function') {
        return candidate.adapter.listVoices({ credentials: candidate.credentials });
      }
    } else {
      const enabled = await this._safeGetEnabledProviders(orgId);
      for (const cfg of enabled.filter((cfg) => cfg.identifier === options.provider)) {
        const adapter = this._resolveMediaAdapter(cfg.identifier);
        if (!adapter?.listVoices) continue;
        try {
          const full = await this._orgMediaProviderSettings!.getConfigForProvider(orgId, cfg.identifier);
          if (!full || Object.keys(full.credentials).length === 0) continue;
          return await adapter.listVoices({ credentials: full.credentials });
        } catch (err) {
          this._logger.warn(
            `Media provider ${cfg.identifier} voice list failed: ${(err as Error).message} — trying next`,
          );
        }
      }
    }

    throw new CapabilityNotAvailable(
      'Voice list is not available. Configure a TTS-capable media provider (ElevenLabs or OpenAI) in Settings > Media.',
      'speech',
    );
  }

  async detectFocalPoint(
    imageUrl: string,
    options?: { orgId?: string; userId?: string },
  ): Promise<{ x: number; y: number; source: 'provider' | 'fallback' }> {
    const fallback = { x: 0.5, y: 0.5, source: 'fallback' as const };
    if (!options?.orgId || !this._defaultsResolution) {
      return fallback;
    }

    // The vision provider downloads the image from ITS infrastructure, so a URL
    // served off this instance's own storage host is unreachable — every
    // lookup on a self-hosted/dev deployment failed with "Error while
    // downloading http://localhost:4200/uploads/…". Local uploads are inlined
    // as a data URI by the same helper the vision critic uses; a remote URL is
    // passed straight through (nothing here fetches it, and the provider is the
    // better judge of whether it can reach a third-party host).
    const resolvedUrl = await resolveVisionImageUrl(imageUrl, {
      warn: (message) => this._logger.warn(message),
      label: 'detectFocalPoint',
      allowUnverifiedRemote: true,
    });
    if (!resolvedUrl) {
      return fallback;
    }

    try {
      const visionDefault = await this._defaultsResolution.resolve(
        'ai',
        'vision',
        options.orgId,
      );
      if (!visionDefault) {
        return fallback;
      }

      const text = await this._aiModelProvider.generateTextWithModel(
        options.orgId,
        visionDefault.providerId,
        visionDefault.version,
        visionDefault.model,
        {
          imageUrl: resolvedUrl,
          prompt:
            'You are an image-composition assistant. Given an image, identify the main subject or area of interest and return its normalized center coordinates as JSON: {"x": number, "y": number} where each value is between 0 and 1. Return only the JSON object, no markdown or explanation.',
        },
      );

      const cleaned = text.replace(/^```json\s*|\s*```$/g, '').trim();
      const parsed = JSON.parse(cleaned);

      if (
        typeof parsed?.x === 'number' &&
        typeof parsed?.y === 'number' &&
        !Number.isNaN(parsed.x) &&
        !Number.isNaN(parsed.y)
      ) {
        return {
          x: Math.min(1, Math.max(0, parsed.x)),
          y: Math.min(1, Math.max(0, parsed.y)),
          source: 'provider',
        };
      }
    } catch (err) {
      this._logger.warn(
        `detectFocalPoint failed: ${(err as Error).message}`,
      );
    }

    return fallback;
  }

  // 4F — read-only summary of configured media providers for the user-facing Brand & AI
  // settings panel. Returns one entry per media operation listing the org-enabled
  // providers (by id) whose adapter declares the capability. Never returns credentials.
  async getMediaProviderSummary(orgId?: string): Promise<MediaProviderSummaryEntry[]> {
    const enabled =
      orgId && this._orgMediaProviderSettings
        ? await this._safeGetEnabledProviders(orgId)
        : [];

    return ALL_MEDIA_OPERATIONS.map((operation) => {
      const capability = OPERATION_CAPABILITY[operation];
      const providers = enabled
        .filter((cfg) => {
          const adapter = this._resolveMediaAdapter(cfg.identifier);
          if (!adapter?.capabilities[capability]) return false;
          const ops = cfg.extraConfig.operations;
          return !ops || ops.length === 0 || ops.includes(operation);
        })
        .map((cfg) => ({
          id: cfg.identifier,
          enabled: true,
          c2paAvailable: !!cfg.extraConfig.c2paAvailable,
        }));
      return { operation, available: providers.length > 0, providers };
    });
  }

  // The single source of truth for media-tool availability. Availability is computed with
  // the EXACT predicate the generate path uses (`_resolveForOperation` + the image
  // AI-fallback), so `/media/tools/status` cannot say "available" while a generate call
  // 409s (or vice-versa). provider/model on the per-category `tools` map are best-effort
  // display detail (the resolved default); they never affect the `available` decision.
  async getToolStatus(orgId?: string): Promise<MediaToolStatus> {
    const operations = {} as MediaToolStatus['operations'];

    for (const op of ALL_MEDIA_OPERATIONS) {
      let candidates: ResolvedMediaProvider[] = [];
      try {
        candidates = await this._resolveForOperation(orgId, op);
      } catch {
        candidates = [];
      }
      let available = candidates.length > 0;
      let provider = candidates[0]?.adapter.identifier;

      // Image generation has a behaviour-preserving fallback onto the AI facade's
      // imageModel() (see generateImageResult), so image is "available" even with no
      // image-capable media provider when the org has an AI image model.
      if (!available && op === 'image' && orgId) {
        try {
          const model = await this._aiModelProvider.imageModel('utility', orgId);
          if (model) {
            available = true;
            provider = 'ai-media';
          }
        } catch {
          // no AI image model → stays unavailable
        }
      }

      operations[op] = { available, provider };
    }

    const tools = {} as MediaToolStatus['tools'];
    for (const category of AI_MEDIA_CATEGORIES) {
      const op = MEDIA_CATEGORY_OPERATION[category];
      const opStatus = operations[op];
      const entry: MediaToolStatusEntry = {
        available: opStatus.available,
        provider: opStatus.provider,
      };
      if (!opStatus.available) {
        entry.reason = 'No provider configured — enable one in Settings → Media.';
      } else if (orgId && this._defaultsResolution) {
        // Best-effort: surface the resolved default provider/version/model for display
        // and so Settings can offer a provider-level option. Never gates availability.
        try {
          const resolved = await this._defaultsResolution.resolve('media', category, orgId);
          if (resolved) {
            entry.provider = resolved.providerId;
            entry.version = resolved.version;
            entry.model = resolved.model;
          }
        } catch {
          // keep the operation-level provider
        }
      }

      // The slide pipeline needs frames (image-slide op), TTS narration and a
      // high-reasoning script pass (slide.service.generateSlide throws
      // DefaultNotConfiguredError for each). The TTS leg is gated on the tts
      // OPERATION availability — the same capability-driven resolution the
      // generate path and POST /media/text-to-speech use — never on the
      // stricter defaults-catalog read. Gate the tool on all three so the UI
      // never offers Slideshow when the backend would 409 — and name the
      // missing piece in the reason.
      if (category === 'image-slide' && entry.available && orgId) {
        const missing: string[] = [];
        if (!operations.tts?.available) missing.push('text-to-speech');
        if (this._defaultsResolution) {
          try {
            const reasoningDefault = await this._defaultsResolution.resolve('ai', 'high-reasoning', orgId);
            if (!reasoningDefault) missing.push('high-reasoning');
          } catch {
            // Resolution hiccup — leave the op-level availability; the generate
            // path reports the real error.
          }
        }
        if (missing.length > 0) {
          entry.available = false;
          entry.reason = `Slideshow also needs a ${missing.join(' and ')} default — configure it in Settings → Content.`;
        }
      }
      tools[category] = entry;
    }

    return { operations, tools };
  }

  // Read-level view backing the Designer genAI modals' provider picker: which
  // enabled + credentialed providers could serve a generation type, plus the org's
  // resolved default for it. `providers` comes from the SAME candidate machinery
  // the generate paths use (`_resolveForOperation`, called exactly as
  // generateImageResult/generateVideo/generateAudio/generateAvatar/textToSpeech
  // call it — no sourceUrl/category), so the picker can never offer a provider the
  // generate call would skip. Identifier + display name only, never credentials.
  async listGenerationProviders(
    orgId: string,
    operation: GenerationOperation,
  ): Promise<{
    providers: { identifier: string; name: string }[];
    default: { providerId: string; model: string | null } | null;
  }> {
    const candidates = await this._resolveForOperation(orgId, operation);
    const providers = candidates.map((candidate) => ({
      identifier: candidate.adapter.identifier,
      name: candidate.adapter.name,
    }));

    // Best-effort display detail (same source as getToolStatus' per-category
    // read): the org's resolved default for the operation's category. Never
    // gates the provider list.
    let resolvedDefault: { providerId: string; model: string | null } | null = null;
    if (this._defaultsResolution) {
      const [category] = this._defaultCategoriesForOperation(operation);
      try {
        const resolved = category
          ? await this._defaultsResolution.resolve('media', category, orgId)
          : null;
        if (resolved) {
          resolvedDefault = {
            providerId: resolved.providerId,
            model: resolved.model ?? null,
          };
        }
      } catch {
        // Resolution hiccup — leave default null; the list still renders.
      }
    }

    return { providers, default: resolvedDefault };
  }

  // ── Controller-delegated media utilities (A-20) ──

  async getVideoOptions(orgId: string): Promise<Record<string, { available: boolean }>> {
    const categories = [
      'text-to-video',
      'image-to-video',
      'video-to-video',
      'video-upscale',
      'video-background',
      'video-avatar',
    ];
    const options: Record<string, { available: boolean }> = {};
    for (const category of categories) {
      try {
        const resolved = await this._defaultsResolution?.resolve('media', category, orgId);
        options[category] = { available: !!resolved };
      } catch {
        options[category] = { available: false };
      }
    }
    return options;
  }

  async readStoredImage(
    url: string,
    orgId: string,
    maxBytes = IMAGE_SOURCE_MAX_BYTES,
  ): Promise<Buffer | null> {
    if (!this._storageService || !this._fileService || url.startsWith('data:')) return null;
    const file = await this._fileService.getFileByPath(orgId, url).catch(() => null);
    if (!file || Number(file.fileSize || 0) > maxBytes) return null;
    try {
      const { adapter } = await this._storageService.resolveAdapterForFile(file, orgId);
      const bytes = await adapter.readFile(file.path);
      return bytes.length > maxBytes ? null : bytes;
    } catch {
      return null;
    }
  }

  async hasHostedStorageHeadroom(orgId: string): Promise<boolean> {
    if (!this._storageService) return false;
    try {
      return await this._storageService.hasHostedStorageHeadroom(orgId, 1);
    } catch {
      return false;
    }
  }

  async urlToBase64Image(url: string, orgId?: string): Promise<string> {
    if (url.startsWith('data:image/')) return url;
    const stored = orgId ? await this.readStoredImage(url, orgId) : null;
    if (stored) {
      if (stored.length > IMAGE_SOURCE_MAX_BYTES) {
        throw new BadRequestException('Image exceeds the size limit');
      }
      const detected = await fromBuffer(stored).catch(() => undefined);
      return `data:${detected?.mime || 'image/png'};base64,${stored.toString('base64')}`;
    }
    const res = await safeFetch(url);
    if (!res.ok) throw new Error(`Image download failed (${res.status})`);
    // Provider results have no declared length we can trust, so stream with a
    // running cap instead of buffering an arbitrarily large body first.
    const buffer = await readResponseCapped(
      res,
      IMAGE_SOURCE_MAX_BYTES,
      'Image exceeds the size limit'
    );
    const mime = res.headers.get('content-type')?.split(';')[0] || 'image/png';
    return `data:${mime};base64,${buffer.toString('base64')}`;
  }

  async saveUrlToFile(
    orgId: string,
    url: string,
    namePrefix: string,
    options: SaveUrlToFileOptions = {},
  ): Promise<StoredImageFile> {
    if (!this._storageService || !this._fileService) {
      throw new Error('Storage/file services are not available');
    }
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    const source = await readValidatedImageSource(url, options.maxBytes);
    // Check the hosted quota against the real byte count BEFORE writing. The
    // file save below checks again with the same bytes; passing them also lets
    // the row carry a size for cloud URLs, which cannot be stat()-ed.
    await this._storageService.assertWithinQuota(orgId, source.bytes.length);
    return this._writeImageSourceToFile(
      orgId,
      adapter,
      source,
      `${namePrefix}-${Date.now()}.${source.ext}`,
      options,
    );
  }

  private async _writeImageSourceToFile(
    orgId: string,
    adapter: IStorageAdapter,
    source: Awaited<ReturnType<typeof readValidatedImageSource>>,
    fileName: string,
    options: SaveUrlToFileOptions,
  ): Promise<StoredImageFile> {
    const saveAttemptKey = randomUUID();
    let path: string | undefined;
    const writeObject = async () => {
      if (!path) path = await adapter.writeBuffer(source.bytes, source.mime);
      return path;
    };
    const persist = async (tx?: Parameters<FileService['saveFile']>[7]) => {
      const objectPath = await writeObject();
      const saved = await this._fileService!.saveFile(
        orgId,
        fileName,
        objectPath,
        fileName,
        undefined,
        source.bytes.length,
        {
          internal: options.internal,
          ...(options.source ? { source: options.source } : {}),
          ...(options.jobId ? { jobId: options.jobId } : {}),
          ...(options.queueArtifactExpiresAt
            ? { queueArtifactExpiresAt: options.queueArtifactExpiresAt }
            : {}),
          saveAttemptKey,
        },
        tx,
      );
      return { id: saved.id, path: saved.path, name: saved.name };
    };
    const reconcilePersistFailure = async (err: unknown, objectPath: string) => {
      let committed: StoredImageFile | null | undefined;
      try {
        committed = await this._fileService!.findBySaveAttemptKey(orgId, saveAttemptKey);
      } catch {
        committed = undefined;
      }
      if (committed) {
        return { id: committed.id, path: committed.path, name: committed.name };
      }
      // Only a successful miss proves the object is orphaned. If the lookup
      // failed, preserve the bytes because the insert may have committed.
      if (committed === null) {
        await this._discardOrphanedObject(adapter, objectPath);
        throw err;
      }
      throw new ImageSaveOutcomeUnknownError('Stored image save outcome could not be reconciled');
    };
    const persistWithReconciliation = async (tx?: Parameters<FileService['saveFile']>[7]) => {
      const objectPath = await writeObject();
      try {
        return await persist(tx);
      } catch (err) {
        return reconcilePersistFailure(err, objectPath);
      }
    };
    if (options.queueArtifactExpiresAt) {
      const objectPath = await writeObject();
      let persistStarted = false;
      try {
        return await this._storageService!.withMediaQueueArtifactCapacity(
          orgId,
          source.bytes.length,
          (tx) => {
            persistStarted = true;
            return persist(tx);
          },
        );
      } catch (err) {
        if (!persistStarted) {
          await this._discardOrphanedObject(adapter, objectPath);
          throw err;
        }
        return reconcilePersistFailure(err, objectPath);
      }
    }
    return options.writeGuard
      ? options.writeGuard(() => persistWithReconciliation())
      : persistWithReconciliation();
  }

  private async _saveImageBatchToFiles(
    orgId: string,
    artifacts: Array<{ url?: string; namePrefix: string }>,
    options: SaveUrlToFileOptions,
  ): Promise<Array<StoredImageFile | 'unknown' | null>> {
    if (!this._storageService || !this._fileService) return artifacts.map(() => null);
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    const sources: Array<Awaited<ReturnType<typeof readValidatedImageSource>> | null> = [];
    for (const artifact of artifacts) {
      if (!artifact.url) {
        sources.push(null);
        continue;
      }
      try {
        sources.push(await readValidatedImageSource(artifact.url, options.maxBytes));
      } catch (err) {
        this._logger.warn(`Generated artifact validation failed: ${redactErrorForTelemetry(err, 500)}`);
        sources.push(null);
      }
    }
    const totalBytes = sources.reduce((total, source) => total + (source?.bytes.length || 0), 0);
    if (totalBytes > 0 && !options.queueArtifactExpiresAt) {
      try {
        await this._storageService.assertWithinQuota(orgId, totalBytes);
      } catch (err) {
        this._logger.warn(`Generated artifact batch exceeded storage admission: ${redactErrorForTelemetry(err, 500)}`);
        return artifacts.map(() => null);
      }
    }

    const stored: Array<StoredImageFile | 'unknown' | null> = [];
    for (const [index, source] of sources.entries()) {
      if (!source) {
        stored.push(null);
        continue;
      }
      try {
        stored.push(await this._writeImageSourceToFile(
          orgId,
          adapter,
          source,
          `${artifacts[index].namePrefix}-${Date.now()}.${source.ext}`,
          options,
        ));
      } catch (err) {
        this._logger.warn(`Generated artifact save failed: ${redactErrorForTelemetry(err, 500)}`);
        stored.push(err instanceof ImageSaveOutcomeUnknownError ? 'unknown' : null);
      }
    }
    return stored;
  }

  private async _discardOrphanedObject(adapter: IStorageAdapter, path: string): Promise<void> {
    try {
      await adapter.removeFile(path);
    } catch (cleanupErr) {
      this._logger.warn(
        `Could not remove orphaned object ${path}: ${(cleanupErr as Error)?.message}`,
      );
    }
  }

  async listVoicesCached(
    orgId: string,
    provider?: string,
  ): Promise<Array<{ id: string; label: string; previewUrl?: string }>> {
    const cacheKey = `media:voices:${orgId}:${provider || '_default'}`;
    const cached = await ioRedis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // Fall through to fresh fetch if cache value is corrupt.
      }
    }

    const voices = await this.listVoices(orgId, { provider });
    await ioRedis.set(cacheKey, JSON.stringify(voices), 'EX', 60);
    return voices;
  }

  async uploadFont(
    orgId: string,
    file: Express.Multer.File,
    brandId?: string,
  ): Promise<{ fonts: any[]; uploaded: { family: string; fileId: string; path: string; weights: number[]; italic?: boolean; serverRender: boolean } }> {
    if (!this._storageService || !this._brandsService) {
      throw new Error('Storage/brands services are not available');
    }
    if (brandId) await this._brandsService.getBrandStrict(orgId, brandId);

    const ext = file.originalname.split('.').pop()?.toLowerCase();
    const allowedExts = new Set(['ttf', 'otf', 'woff2']);
    if (!ext || !allowedExts.has(ext)) {
      throw new BadRequestException('Invalid font file. Accepted: .ttf, .otf, .woff2');
    }

    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    const uploaded = await adapter.uploadFile(file);

    // The file names its own family and weight; the filename only stands in
    // when it doesn't. Deriving both from the filename made every upload a
    // separate 400-weight family, so two weights of one typeface could never
    // be used as one family — see `parseFontMetadata`.
    const meta = file.buffer ? parseFontMetadata(file.buffer) : {};
    const fontEntry = {
      family: meta.family || file.originalname.replace(/\.[^./\\]*$/, ''),
      fileId: uploaded.filename || uploaded.originalname,
      path: uploaded.path,
      weights: [meta.weight ?? 400],
      ...(meta.italic ? { italic: true } : {}),
      // WOFF2 loads in the browser (Designer canvas, Chromium frame page) but
      // not in node-canvas / the outline parser — flag it so the UI can warn
      // that server-rendered exports fall back to another face. The flag is
      // stored with the entry, so `GET /media/fonts` carries it too.
      serverRender: ext !== 'woff2',
    };

    const fonts = await this._brandsService.addCustomFont(orgId, fontEntry, brandId);
    return { fonts, uploaded: fontEntry };
  }

  async textToSpeechAndSave(
    text: string,
    options: { orgId: string; userId?: string; voice?: string; instructions?: string; provider?: string },
  ): Promise<{ id: string; path: string; name: string }> {
    if (!this._storageService || !this._fileService) {
      throw new Error('Storage/file services are not available');
    }
    const buffer = await this.textToSpeech(text, options);
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer, 'base64');
    const adapter = await this._storageService.getLocalAdapterForOrg(options.orgId, true);
    // Check the hosted quota against the real byte count BEFORE writing. The
    // file save below checks again with the same bytes; passing them also lets
    // the row carry a size for cloud URLs, which cannot be stat()-ed.
    await this._storageService.assertWithinQuota(options.orgId, bytes.length);
    const fileName = `voiceover-${Date.now()}.mp3`;
    const path = await adapter.writeBuffer(bytes, 'audio/mpeg');
    let saved: { id: string; path: string; name: string };
    try {
      saved = await this._fileService.saveFile(
        options.orgId,
        fileName,
        path,
        fileName,
        undefined,
        bytes.length,
      );
    } catch (err) {
      // The object is already written; a failed row save must not leave it orphaned.
      await adapter.removeFile(path).catch(() => undefined);
      throw err;
    }
    // TTS is synchronous: the artifact is saved before this response returns, so
    // unlike an async media job there is no later lifecycle completion to notify
    // the user. The Designer can be unmounted (or switched away) by then, which
    // suppresses its toast, so record a persistent in-app notice here — the one
    // point where the file is known to be in Files. Address it to the requesting
    // member only; never create an org-wide row when no initiator is known.
    if (options.userId) {
      try {
        await this._notificationService?.notify({
          orgId: options.orgId,
          category: 'media',
          title: 'Voiceover ready',
          message: 'Your generated voiceover is ready in Files.',
          link: '/files',
          metadata: { fileId: saved.id, path: saved.path, operation: 'tts' },
          targetUserIds: [options.userId],
          inAppTargetUserId: options.userId,
          channels: { email: false, push: false, inApp: true },
        });
      } catch (err) {
        this._logger.warn(`Voiceover notification failed: ${(err as Error).message}`);
      }
    }
    return { id: saved.id, path: saved.path, name: saved.name };
  }

  private async _safeGetEnabledProviders(orgId: string) {
    try {
      return (await this._orgMediaProviderSettings?.getEnabledProviders(orgId)) || [];
    } catch (err) {
      this._logger.warn(`Could not load media provider configs: ${(err as Error).message}`);
      return [];
    }
  }

  // Capability-driven resolution over the org's enabled + credentialed
  // `MediaProviderConfig` rows. The org's explicit media default (if set) is tried
  // first; otherwise we fall back to the previous alphabetical candidate list.
  private async _resolveForOperation(
    orgId: string | undefined,
    operation: MediaOperation,
    sourceUrl?: string,
    category?: string,
  ): Promise<ResolvedMediaProvider[]> {
    if (!orgId || !this._orgMediaProviderSettings) return [];

    const enabled = await this._safeGetEnabledProviders(orgId);
    const resolved: ResolvedMediaProvider[] = [];

    const defaultProvider = await this._resolveDefaultForOperation(
      operation,
      orgId,
      sourceUrl,
      category,
    );
    if (defaultProvider) {
      resolved.push(defaultProvider);
    }
    if (operation === 'image' && sourceUrl) return resolved;

    // A source-driven video request must never fall through to a text-to-video
    // provider: those ignore `sourceUrl`, so the fallback silently drops the
    // source and (per KAN-1440) still bills the submit. Filter fallbacks to the
    // category actually requested — the explicit `category` when the caller
    // pinned one (video-to-video), otherwise the image-to-video/video-to-video
    // pair that `_defaultCategoriesForOperation` uses for a source video.
    // Image-to-image already stops after the default; a source-driven video with
    // no eligible fallback does the same.
    const sourceCategories =
      category !== undefined
        ? [category]
        : operation === 'video' && sourceUrl
          ? ['image-to-video', 'video-to-video']
          : null;
    const categoryForProvider = sourceCategories
      ? await this._sourceCategoryCandidates(orgId, sourceCategories)
      : null;

    for (const cfg of [...enabled].sort((a, b) => a.identifier.localeCompare(b.identifier))) {
      if (defaultProvider && cfg.identifier === defaultProvider.adapter.identifier) continue;

      const matchedCategory = categoryForProvider?.get(cfg.identifier);
      if (categoryForProvider && !matchedCategory) continue;

      const adapter = this._resolveMediaAdapter(cfg.identifier);
      if (!adapter || !this._supportsOperation(adapter, operation)) continue;

      const ops = cfg.extraConfig.operations;
      if (ops && ops.length > 0 && !ops.includes(operation)) continue;

      const full = await this._orgMediaProviderSettings.getConfigForProvider(orgId, cfg.identifier);
      if (!full || Object.keys(full.credentials).length === 0) continue;

      // Re-resolve with the config-pinned version + credentials so the kernel runs
      // the adapter version recorded at write time.
      const pinned =
        this._resolveMediaAdapter(cfg.identifier, {
          version: full.version,
          credentials: full.credentials,
          orgId,
        }) ?? adapter;

      // A source-driven fallback runs the model that belongs to the matched
      // category, not the provider's generic video default.
      const model = matchedCategory
        ? await this._defaultsResolution
            ?.resolveCategoryModel(
              'media',
              matchedCategory,
              cfg.identifier,
              full.version ?? 'v1',
              orgId,
            )
            .catch((err) => {
              this._logger.warn(
                `Could not resolve ${matchedCategory} model for ${cfg.identifier}: ${(err as Error).message}`,
              );
              return undefined;
            })
        : undefined;

      resolved.push({
        adapter: pinned,
        credentials: full.credentials,
        version: full.version,
        ...(model ? { model } : {}),
      });
    }
    return resolved;
  }

  // Providers eligible as source-driven video fallbacks, keyed by provider id and
  // mapped to the first requested category they advertise. Uses the same
  // metadata/category + enabled/credential filtering as the defaults resolver, so
  // text-to-video-only providers (Google AI Studio, Vertex) cannot be selected
  // for an image-to-video/video-to-video request. An empty map means "no eligible
  // fallback": keep the default's failure instead of degrading to text-only.
  private async _sourceCategoryCandidates(
    orgId: string,
    categories: string[],
  ): Promise<Map<string, string>> {
    const byProvider = new Map<string, string>();
    if (!this._defaultsResolution) return byProvider;

    for (const category of categories) {
      try {
        const candidates = await this._defaultsResolution.candidates('media', category, orgId);
        for (const candidate of candidates) {
          if (!byProvider.has(candidate.providerId)) {
            byProvider.set(candidate.providerId, category);
          }
        }
      } catch (err) {
        this._logger.warn(
          `Could not resolve ${category} media candidates: ${(err as Error).message}`,
        );
      }
    }
    return byProvider;
  }

  // Resolve a caller-pinned provider to a single candidate, validating it the way
  // the candidate machinery would: known adapter, capability for the operation,
  // org-enabled (`isProviderEnabledForOperation` — the same enforcement point the
  // studio generate path uses, incl. the extraConfig.operations allowlist), and
  // credentialed (own media row or the AI-row fallback). Anything less is a 400:
  // the pin is explicit user intent, so silently substituting another provider
  // would bill a key the user didn't pick.
  private async _resolvePinnedForOperation(
    orgId: string | undefined,
    operation: MediaOperation,
    provider: string,
  ): Promise<ResolvedMediaProvider> {
    const adapter = this._resolveMediaAdapter(provider);
    if (!adapter) {
      throw new BadRequestException(`Unknown media provider "${provider}".`);
    }
    if (!this._supportsOperation(adapter, operation)) {
      throw new BadRequestException(
        `Media provider "${provider}" does not support ${operation}.`,
      );
    }
    const enabled =
      orgId && this._orgMediaProviderSettings
        ? await this._orgMediaProviderSettings
            .isProviderEnabledForOperation(orgId, provider, operation)
            .catch(() => false)
        : false;
    if (!enabled) {
      throw new BadRequestException(
        `Media provider "${provider}" is not enabled for this organization.`,
      );
    }
    // Version-pinned credential resolution, mirroring _resolveForOperation's loop.
    const full = await this._orgMediaProviderSettings!
      .getConfigForProvider(orgId!, provider)
      .catch(() => null);
    const credentials = await this._credentialsForMediaProvider(orgId!, provider, full?.version);
    if (!credentials || Object.keys(credentials).length === 0) {
      throw new BadRequestException(
        `Media provider "${provider}" is not configured for this organization.`,
      );
    }
    const pinned =
      this._resolveMediaAdapter(provider, {
        version: full?.version ?? 'v1',
        credentials,
        orgId,
      }) ?? adapter;
    return { adapter: pinned, credentials, version: full?.version ?? 'v1' };
  }

  // ── @reaatech/media-pipeline-mcp-cost — per-call cost ledger (§2.4/§6.4) ──
  private async _getCostLedger(): Promise<CostLedgerLike | null> {
    if (this._costLedger !== null) return this._costLedger || null;
    try {
      const { InMemoryCostLedger } = await import('@reaatech/media-pipeline-mcp-cost');
      this._costLedger = new InMemoryCostLedger() as CostLedgerLike;
    } catch (err) {
      this._logger.warn(`media-pipeline-mcp-cost unavailable: ${(err as Error)?.message}`);
      this._costLedger = false;
    }
    return this._costLedger || null;
  }

  // ── @reaatech/media-pipeline-mcp-provenance — C2PA signing (§3.5.20) ──
  // Off unless settings.ragSettings.provenance.enabled with a signing key. Degrades
  // to unsigned output silently when disabled or unavailable (risk register).
  private async _getProvenanceSigner(): Promise<ProvenanceSignerLike | null> {
    if (this._provenanceSigner !== null) return this._provenanceSigner || null;
    try {
      const settings = await this._aiSettingsManager.getSettings();
      const prov: ProvenanceSettings | undefined = settings?.ragSettings?.provenance;
      if (!prov?.enabled || !prov?.signingKey) {
        this._provenanceSigner = false;
        return null;
      }
      const { ProvenanceSigner } = await import('@reaatech/media-pipeline-mcp-provenance');
      this._provenanceSigner = new ProvenanceSigner({
        enabled: true,
        signingKey: prov.signingKey,
        signGenerativeOnly: prov.signGenerativeOnly ?? true,
        embedMode: prov.embedMode ?? 'sidecar',
      } as ConstructorParameters<typeof ProvenanceSigner>[0]) as ProvenanceSignerLike;
    } catch (err) {
      this._logger.warn(`media-pipeline-mcp-provenance unavailable: ${(err as Error)?.message}`);
      this._provenanceSigner = false;
    }
    return this._provenanceSigner || null;
  }

  private async _signProvenance(
    operation: MediaOperation,
    provider: string,
    model: string,
    artifactUrl?: string,
  ): Promise<string | undefined> {
    if (!PROVENANCE_OPERATIONS.has(operation) || !artifactUrl) return undefined;
    const signer = await this._getProvenanceSigner();
    if (!signer) return undefined;
    try {
      const runId = `media-${Date.now()}-${randomBytes(3).toString('hex')}`;
      // The default signer signs the canonical manifest only; the artifact URL
      // is an identifier and is not replaced in the signed payload after storage.
      const result = await signer.sign(artifactUrl, {
        title: `AI ${operation}`,
        format: 'application/octet-stream',
        claimGenerator: 'postmill/ai-media',
        pipelineDefHash: 'na',
        runId,
        generatedAt: new Date().toISOString(),
        assertions: [
          {
            kind: 'c2pa.actions',
            actions: [{ action: 'c2pa.created', when: new Date().toISOString(), softwareAgent: provider }],
          },
          { kind: 'c2pa.model', providerId: provider, modelId: model },
        ],
      });
      return result?.manifestUri;
    } catch (err) {
      this._logger.warn(`Provenance signing failed (continuing unsigned): ${(err as Error)?.message}`);
      return undefined;
    }
  }

  private async _chargeCost(
    operation: MediaOperation,
    provider: string,
    model: string,
    orgId?: string,
    reservationId?: string,
    chargeId?: string,
  ): Promise<{ costUsd: number; spendRecorded: boolean }> {
    const usd = OPERATION_COST_USD[operation] ?? 0;
    const ledger = await this._getCostLedger();
    if (ledger) {
      try {
        await ledger.charge({
          id: `media-${Date.now()}-${randomBytes(3).toString('hex')}`,
          runId: orgId ?? 'system',
          tenantId: orgId,
          stepId: operation,
          provider,
          operation,
          modelId: model,
          inputUnits: 1,
          outputUnits: 1,
          inputUnitType: 'requests',
          outputUnitType: 'requests',
          usd,
          at: new Date().toISOString(),
        });
      } catch (err) {
        this._logger.warn(`Cost ledger charge failed: ${(err as Error)?.message}`);
      }
    }

    // Mirror media generation spend into the AI budget ledger so org caps
    // cover image/video/audio/etc. Retry transient failures, but report
    // whether the row landed so callers can keep the reservation lease as a
    // backstop when it did not (KAN-2396).
    let spendRecorded = true;
    if (this._budget) {
      spendRecorded = false;
      // Every retry of one spend write must reuse the same charge id: a
      // post-commit failure (e.g. accumulator/alert update) retries the write,
      // and the duplicate-key path reconciles it as the same charge instead of
      // inserting a second row. A tracked async job gets its deterministic
      // `media-charge-<jobId>` (so the lifecycle can reverse exactly this
      // charge), while classic synchronous runs have no job row yet and get a
      // stable per-run id (KAN-2396).
      const stableChargeId = chargeId ?? `media-charge-${randomUUID()}`;
      for (let attempt = 1; attempt <= SPEND_RECORD_ATTEMPTS; attempt++) {
        try {
          await this._budget.recordSpend({
            id: stableChargeId,
            scope: 'media',
            organizationId: orgId,
            provider,
            model,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: usd,
            reservationId,
          });
          spendRecorded = true;
          break;
        } catch (err) {
          // The explicit charge id already exists (e.g. an earlier attempt
          // committed before returning an error): the spend is recorded. A
          // missing id could never produce a duplicate-key reconciliation.
          if (stableChargeId && (err as { code?: string })?.code === 'P2002') {
            spendRecorded = true;
            break;
          }
          this._logger.warn(
            `Media spend recording failed (attempt ${attempt}/${SPEND_RECORD_ATTEMPTS}): ${(err as Error)?.message}`,
          );
        }
      }
    }

    return { costUsd: usd, spendRecorded };
  }

  // Record the job's cost for display/accounting after the provider has already
  // accepted (and often billed) the submission. A failed cost-row write must not
  // escape and strand the accepted job: the spend ledger charge is already
  // best-effort above, so this mirror is too. Keep the warning URL/credential-safe.
  private async _recordMediaJobCost(
    orgId: string,
    jobId: string,
    costUsd: number,
    operation: string,
    provider: string,
  ): Promise<void> {
    try {
      await this._aiSettings.updateMediaJob(orgId, jobId, { costUsd });
    } catch (err) {
      this._logger.warn(
        `Media job cost write failed (non-fatal) job=${jobId} provider=${provider} operation=${operation}: ${redactErrorForTelemetry(err, 500)}`,
      );
    }
  }

  private async _storeSynchronousImageArtifacts(params: {
    operation: MediaOperation;
    orgId?: string;
    jobId?: string;
    artifactUrls: Array<string | undefined>;
    internal?: 'design-asset';
    storeArtifact?: boolean;
    persistJobArtifact?: boolean;
  }): Promise<Array<{
    artifactUrl?: string;
    jobArtifactUrl?: string;
    storedFile?: StoredImageFile;
    storageUncertain?: boolean;
  }>> {
    const results: Array<{
      artifactUrl?: string;
      jobArtifactUrl?: string;
      storedFile?: StoredImageFile;
      storageUncertain?: boolean;
    }> = params.artifactUrls.map((artifactUrl) => ({
      artifactUrl,
      jobArtifactUrl: artifactUrl,
    }));
    if (
      !params.orgId ||
      !this._storageService ||
      !this._fileService ||
      !SYNCHRONOUS_IMAGE_OPERATIONS.has(params.operation)
    ) {
      return results;
    }

    let primaryVisible: StoredImageFile | 'unknown' | null | undefined;
    if (params.storeArtifact === true) {
      try {
        [primaryVisible] = await this._saveImageBatchToFiles(
          params.orgId,
          params.artifactUrls.slice(0, 1).map((url) => ({
            url,
            namePrefix: `ai-${params.operation}`,
          })),
          {
            source: 'ai-media',
            maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES,
            ...(params.internal ? { internal: params.internal } : {}),
            ...(params.jobId ? { jobId: params.jobId } : {}),
          },
        );
        if (primaryVisible && primaryVisible !== 'unknown') {
          results[0].artifactUrl = primaryVisible.path;
          results[0].jobArtifactUrl = primaryVisible.path;
          results[0].storedFile = primaryVisible;
        } else if (primaryVisible === 'unknown') {
          results[0].storageUncertain = true;
        }
      } catch (err) {
        this._logger.warn(
          `Synchronous ${params.operation} visible artifact storage failed; keeping the provider result: ${redactErrorForTelemetry(err, 500)}`,
        );
      }
    }

    const queueIndexes = params.artifactUrls
      .map((url, index) => ({ url, index }))
      .filter(({ url, index }) =>
        !!url &&
        (index > 0 || !primaryVisible || primaryVisible === null) &&
        !(index === 0 && primaryVisible === 'unknown')
      )
      .map(({ index }) => index);
    if (params.persistJobArtifact !== false && params.jobId && queueIndexes.length) {
      try {
        const queueFiles = await this._saveImageBatchToFiles(
          params.orgId,
          queueIndexes.map((index) => ({
            url: params.artifactUrls[index],
            namePrefix: `ai-${params.operation}-queue-${index}`,
          })),
          {
            source: 'ai-media-queue',
            internal: 'media-job-artifact',
            jobId: params.jobId,
            maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES,
            queueArtifactExpiresAt: new Date(Date.now() + MEDIA_QUEUE_ARTIFACT_RETENTION_MS),
          },
        );
        queueFiles.forEach((file, queueIndex) => {
          if (file && file !== 'unknown') {
            results[queueIndexes[queueIndex]].jobArtifactUrl = file.path;
          }
        });
      } catch (err) {
        this._logger.warn(
          `Synchronous ${params.operation} queue artifact storage failed; keeping the provider result: ${redactErrorForTelemetry(err, 500)}`,
        );
      }
    }

    return results;
  }

  // Single funnel for persisting a finished (synchronous) media job with the §2.4/§6.4
  // metadata: real $ cost (-cost), legacy creditType mapping and optional C2PA
  // provenance (-provenance). Async jobs go through MediaJobLifecycleService instead.
  private async _persistJob(params: {
    operation: MediaOperation;
    provider: string;
    model?: string;
    orgId?: string;
    userId?: string;
    artifactUrl?: string;
    artifactUrls?: string[];
    internal?: 'design-asset';
    /** Create a visible library File for the primary result. */
    storeArtifact?: boolean;
    persistJobArtifact?: boolean;
    status?: string;
    error?: string;
    reservationId?: string;
    designId?: string;
    designTarget?: TimelineMediaContext['designTarget'];
    // The caller's cancellation/timeout signal. When it is already aborted at
    // persistence time, the artifact was paid for but the caller has discarded
    // (or is about to discard) the result — announce it instead of leaving only
    // a passive media-queue row.
    signal?: AbortSignal;
  }): Promise<{
    artifactUrl?: string;
    artifactUrls?: string[];
    storedFile?: StoredImageFile;
    storedFiles?: StoredImageFile[];
    storageUncertain?: boolean;
    provenance?: string;
    costUsd: number;
    jobId?: string;
    spendRecorded: boolean;
  }> {
    const model = params.model || params.provider;
    const { costUsd, spendRecorded } = await this._chargeCost(
      params.operation,
      params.provider,
      model,
      params.orgId,
      params.reservationId,
    );
    const sourceArtifacts = params.artifactUrls?.length
      ? params.artifactUrls
      : [params.artifactUrl];
    const provenance = await this._signProvenance(
      params.operation,
      params.provider,
      model,
      params.artifactUrl,
    );

    let jobId: string | undefined;
    if (params.orgId) {
      // Create the queue row before copying so the paid provider result remains
      // recorded even when storage fails, and the File rows can name their job.
      try {
        const job = await this._aiSettings.createMediaJob({
          organizationId: params.orgId,
          userId: params.userId,
          provider: params.provider,
          operation: params.operation,
          status: params.status ?? 'done',
          artifactUrl: params.artifactUrl || undefined,
          provenance,
          // Mirror the charge on the job only if the spend row landed
          // (KAN-1549); a failed spend write stays uncharged on the job.
          costUsd: spendRecorded ? costUsd : undefined,
          creditType: OPERATION_CREDIT_TYPE[params.operation],
          error: params.error,
          ...(params.designId ? { designId: params.designId } : {}),
          ...(params.designTarget
            ? { designTarget: serializeTimelineDesignTarget(params.designTarget) }
            : {}),
        });
        jobId = job?.id;
      } catch (err) {
        this._logger.warn(
          `Media job history write failed (non-fatal) provider=${params.provider} operation=${params.operation}: ${(err as Error).message}`,
        );
      }
    }

    const storedArtifacts = await this._storeSynchronousImageArtifacts({
      ...params,
      jobId,
      artifactUrls: sourceArtifacts,
    });
    const [{ artifactUrl } = {}] = storedArtifacts;
    const artifactUrls = storedArtifacts.map((artifact) => artifact.artifactUrl);
    const jobArtifactUrls = storedArtifacts.map(
      (artifact) => artifact.jobArtifactUrl ?? artifact.artifactUrl
    );
    const storedFiles = storedArtifacts
      .map((artifact) => artifact.storedFile)
      .filter((file): file is StoredImageFile => !!file);

    if (jobId && params.orgId && (jobArtifactUrls[0] !== params.artifactUrl || jobArtifactUrls.length > 1)) {
      try {
        await this._aiSettings.updateMediaJob(params.orgId, jobId, {
          artifactUrl: jobArtifactUrls[0] || null,
          ...(jobArtifactUrls.length > 1
            ? {
                extraArtifactsJson: JSON.stringify({
                  urls: jobArtifactUrls.slice(1).filter((url): url is string => !!url),
                  total: jobArtifactUrls.length - 1,
                }),
              }
            : {}),
        });
      } catch (err) {
        this._logger.warn(
          `Media job artifact update failed (non-fatal) job=${jobId}: ${redactErrorForTelemetry(err, 500)}`,
        );
      }
    }

    if (params.orgId && params.signal?.aborted) {
      await this._notifyAbandonedGeneration({
        jobId,
        orgId: params.orgId,
        userId: params.userId,
        operation: params.operation,
      });
    }

    return {
      artifactUrl,
      artifactUrls,
      storedFile: storedFiles[0],
      storedFiles,
      storageUncertain: storedArtifacts.some((artifact) => artifact.storageUncertain),
      provenance,
      costUsd,
      jobId,
      spendRecorded,
    };
  }

  /**
   * The provider call cannot be interrupted (media adapters take no
   * AbortSignal), so a cancelled Designer run or its per-asset timeout can
   * finish AFTER the caller stopped listening — the cost ledger was charged
   * and an AIMediaJob row was written, but the caller discards the URL. Record
   * a requester-targeted notice that points at the completed job so the paid
   * artifact is not undisclosed. Best-effort: a notification failure must never
   * turn a completed generation into an error.
   *
   * The artifact URL is deliberately NOT copied into the notice metadata:
   * image adapters may return an inline `data:...;base64,` artifact that
   * would put a multi-megabyte payload into the stored notification row and
   * any legacy reader that still treats rows as org-shared. The
   * `/media/queue?job=<id>` link and the job row already disclose it.
   */
  private async _notifyAbandonedGeneration(params: {
    jobId?: string;
    orgId: string;
    userId?: string;
    operation: MediaOperation;
  }): Promise<void> {
    if (!this._notificationService || !params.userId) return;
    try {
      const noun = params.operation === 'image' ? 'image' : params.operation;
      await this._notificationService.notify({
        orgId: params.orgId,
        category: 'media',
        title: `AI ${noun} ready`,
        message: `Your AI ${noun} finished after the request was cancelled or timed out. The generated result is available in the media queue.`,
        link: params.jobId ? `/media/queue?job=${params.jobId}` : '/media/queue',
        metadata: {
          mediaJobId: params.jobId,
          operation: params.operation,
          reason: 'abandoned',
        },
        targetUserIds: [params.userId],
        inAppTargetUserId: params.userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Abandoned media notification failed: ${(err as Error)?.message}`,
      );
    }
  }

  // The job-history row is internal bookkeeping. Once a provider has produced output,
  // a failed write must never discard that output or fail over to another provider —
  // the next provider is a second paid call for work already done. Log and continue.
  private async _persistJobNonFatal(
    params: Parameters<AiMediaService['_persistJob']>[0],
  ): Promise<boolean> {
    try {
      const persisted = await this._persistJob(params);
      return persisted.spendRecorded;
    } catch (err) {
      this._logger.warn(`Media job history write failed (non-fatal): ${(err as Error)?.message}`);
      return false;
    }
  }

  // ── Image (synchronous, §10.3/§11.2) ──

  // Aspect hint → gpt-image size token, used only on the AI-facade fallback
  // path (the facade's image model takes a size, not an aspect). The media
  // adapter path receives `aspect` directly and maps it per-provider.
  private static readonly FACADE_ASPECT_SIZE: Record<string, string> = {
    square: '1024x1024',
    wide: '1536x1024',
    tall: '1024x1536',
  };

  private async _facadeImageArtifact(image: string | Uint8Array): Promise<string> {
    if (image instanceof Uint8Array) {
      if (!image.byteLength) throw new Error('Image provider returned an empty image');
      image = Buffer.from(image).toString('base64');
    }
    if (!image?.trim()) throw new Error('Image provider returned an empty image');
    if (/^(?:data:|https?:\/\/|\/uploads\/)/i.test(image)) return image;
    const detected = await fromBuffer(Buffer.from(image, 'base64')).catch(() => undefined);
    const mime = detected?.mime === 'image/jpeg' || detected?.mime === 'image/webp'
      ? detected.mime
      : 'image/png';
    return `data:${mime};base64,${image}`;
  }

  // Filter stored org default settings to the image-bucket keys before they are
  // spread into an image adapter input (image path only — other operations pass
  // their settings through unchanged).
  private _imageSettings(
    settings: Record<string, unknown> | undefined,
  ): MediaGenerateOptions['input'] {
    if (!settings) return settings as MediaGenerateOptions['input'];
    return Object.fromEntries(
      Object.entries(settings).filter(([key]) => IMAGE_SETTINGS_KEYS.has(key)),
    ) as MediaGenerateOptions['input'];
  }

  // All image generation routes through the media surface: org-configured image-capable
  // media providers first (standardized result), then the AI facade's imageModel() as a
  // behaviour-preserving fallback for orgs with no image-capable media provider.
  async generateImageResult(
    prompt: string,
    options?: ImageGenerationOptions,
  ): Promise<ImageGenerationResult> {
    const size = options?.size || (options?.isVertical ? '1024x1536' : undefined);
    // A data: URI source (image-to-image from a pasted/unsaved image) is
    // persisted to org storage first — adapters hand sourceUrl to providers
    // that reject inline data. Falls back to the raw value on any failure.
    const transientInputs: TransientInputCleanup[] = [];
    let sourceUrl = options?.sourceUrl;
    if (sourceUrl && options?.orgId && this._storageService && /^data:image\//i.test(sourceUrl)) {
      const persisted = await this._persistInlineEditInput(
        options.orgId,
        sourceUrl,
        'generateImage sourceUrl',
      );
      if (persisted) {
        sourceUrl = persisted.url;
        transientInputs.push(persisted.cleanup);
      }
    }
    try {
      return await this._generateImageResultWithSource(prompt, options, size, sourceUrl);
    } finally {
      await this._cleanupTransientInputs(transientInputs);
    }
  }

  private async _generateImageResultWithSource(
    prompt: string,
    options: ImageGenerationOptions | undefined,
    size: string | undefined,
    sourceUrl: string | undefined,
  ): Promise<ImageGenerationResult> {
    const candidates = await this._resolveForOperation(options?.orgId, 'image', sourceUrl);

    for (const candidate of candidates) {
      const reservationId = await this._assertMediaBudget(
        options?.orgId,
        candidate.adapter.identifier,
        'image',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        // MediaGenerateOptions carries no AbortSignal, so a cancel cannot
        // interrupt an in-flight adapter HTTP call here. Callers check the
        // signal around this await; `_persistJob` announces the artifact when
        // the caller has already abandoned it. The facade fallback below can
        // abort its own call.
        const result = await candidate.adapter.generateImage(prompt, {
          credentials: candidate.credentials,
          model: candidate.model,
          // A stale org default row can carry another modality's keys (live
          // 400s from an audio-only 'response_format') — strip to the image
          // bucket here; the stored row is untouched.
          input: this._imageSettings(candidate.settings),
          size,
          aspect: options?.aspect,
          sourceUrl,
        });
        providerAccepted = true;
        const first = result.image || result.images?.[0];
        if (!first) throw new Error('adapter returned no image');
        const sourceArtifacts = [first, ...(result.images?.slice(1) || [])];
        const persisted = await this._persistJob({
          operation: 'image',
          provider: candidate.adapter.identifier,
          model: result.metadata?.model,
          orgId: options?.orgId,
          userId: options?.userId,
          artifactUrl: first,
          artifactUrls: sourceArtifacts,
          storeArtifact: options?.storeArtifact === true,
          persistJobArtifact: options?.persistJobArtifact,
          reservationId,
          signal: options?.signal,
        });
        spendRecorded = persisted.spendRecorded;
        const storedImages = persisted.artifactUrls?.length
          ? persisted.artifactUrls.filter((artifact): artifact is string => !!artifact)
          : [persisted.artifactUrl || sourceArtifacts[0]];
        return {
          multi: !!result.multi && (result.images?.length || 0) > 1,
          image: storedImages[0],
          images: storedImages,
          metadata: result.metadata,
          ...(persisted.storedFile ? { storedFile: persisted.storedFile } : {}),
          ...(persisted.storedFiles?.length ? { storedFiles: persisted.storedFiles } : {}),
          ...(persisted.storageUncertain ? { storageUncertain: true } : {}),
        };
      } catch (err) {
        this._logger.warn(
          `Media provider ${candidate.adapter.identifier} image generation failed: ${(err as Error).message} — trying next`,
        );
      } finally {
        // Keep the admission lease when an accepted run could not record spend.
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    if (sourceUrl) {
      throw new CapabilityNotAvailable(
        'Image-to-image generation is not available on the current media provider',
        'image'
      );
    }
    // Fallback: the AI provider facade (today's behaviour when no media provider is set).
    const model = await this._aiModelProvider.imageModel('utility', options?.orgId);
    if (!model) {
      throw new CapabilityNotAvailable('Image generation is not available on the current AI provider', 'image');
    }
    const generated = await model.generateWithMetadata(prompt, {
      size: size || (options?.aspect ? AiMediaService.FACADE_ASPECT_SIZE[options.aspect] : undefined),
      signal: options?.signal,
    });

    // Attribute the job (and the cost-ledger/provenance built from it) to the
    // provider/model that actually generated the image — the facade may have
    // served it from the configured image fallback rather than the org's
    // active provider, so re-resolving the active config here would mislabel it.
    const generatedArtifact = await this._facadeImageArtifact(generated.image);
    const persisted = await this._persistJob({
      operation: 'image',
      provider: generated.providerId,
      model: generated.modelId,
      orgId: options?.orgId,
      userId: options?.userId,
      artifactUrl: generatedArtifact,
      storeArtifact: options?.storeArtifact === true,
      persistJobArtifact: options?.persistJobArtifact,
      signal: options?.signal,
    });

    const artifactUrl = persisted.artifactUrl || generatedArtifact;
    return {
      multi: false,
      image: artifactUrl,
      images: [artifactUrl],
      ...(persisted.storedFile ? { storedFile: persisted.storedFile } : {}),
      ...(persisted.storedFiles?.length ? { storedFiles: persisted.storedFiles } : {}),
      ...(persisted.storageUncertain ? { storageUncertain: true } : {}),
    };
  }

  async generateImage(
    prompt: string,
    options?: ImageGenerationOptions,
  ): Promise<string> {
    const result = await this.generateImageResult(prompt, options);
    return result.image || '';
  }

  // ── Async generation (video / audio / avatar, §11.2) ──

  // Starts a tracked async job. Returns the AIMediaJob id (poll `/ai/media-jobs`), or —
  // for providers that complete synchronously — the stored artifact URL.
  private async _startAsyncJob(
    operation: AsyncOperation,
    prompt: string,
    options?: {
      orgId?: string;
      userId?: string;
      sourceUrl?: string;
      voice?: string;
      category?: string;
      orientation?: VideoOrientation;
    } & TimelineMediaContext,
  ): Promise<VideoGenerationResult> {
    const orientation = videoOrientationToGenerationOptions(options?.orientation);
    const candidates = await this._resolveForOperation(
      options?.orgId,
      operation,
      options?.sourceUrl,
      options?.category,
    );
    if (candidates.length === 0) {
      throw new CapabilityNotAvailable(
        `No media provider with ${operation} capability is configured. Configure one in Settings > Media.`,
        operation === 'audio' ? 'speech' : 'video',
      );
    }

    let lastError: Error | undefined;
    let orientationApplied: boolean | null = options?.orientation ? false : null;
    for (const candidate of candidates) {
      const reservationId = await this._assertMediaBudget(
        options?.orgId,
        candidate.adapter.identifier,
        operation,
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        // Provider-wide support is not enough: the selected model/operation may
        // have no aspect parameter (e.g. image-to-video on Kling/fal/Wan/Qwen).
        // Ask the adapter about this request so the response can report the
        // truth instead of silently ignoring the orientation.
        const appliedForCandidate =
          options?.orientation && operation === 'video'
            ? candidate.adapter.capabilities.videoOrientation !== false &&
              (candidate.adapter.videoOrientationApplies?.({
                model: candidate.model,
                input: candidate.settings as MediaGenerateOptions['input'],
                sourceUrl: options?.sourceUrl,
              }) ??
                true)
            : null;
        if (appliedForCandidate !== null) orientationApplied = appliedForCandidate;
        // An adapter that cannot set the frame must receive exactly the same
        // options as before the public API started sending an orientation.
        const generationOptions = appliedForCandidate === false ? {} : orientation;

        const method =
          operation === 'video'
            ? candidate.adapter.generateVideo.bind(candidate.adapter)
            : operation === 'audio'
              ? candidate.adapter.generateAudio.bind(candidate.adapter)
              : candidate.adapter.generateAvatar.bind(candidate.adapter);

        // Tracked path — requires an org (the job ledger is org-scoped) and the lifecycle service.
        if (options?.orgId && this._lifecycle) {
          // Completion-time work reads the resolved provider settings from
          // inputJson.input (e.g. Reel.Farm's local aspect/duration conversion).
          // The studio path already records them; the defaults path must too,
          // otherwise a job resolved from the org's saved default silently falls
          // back to the adapter's built-in values. Keep the studio-shaped envelope
          // and merge the public-API orientation decision when present.
          const jobInput: Record<string, unknown> = {
            operation,
            model: candidate.model,
            prompt,
            input: candidate.settings ?? {},
          };
          if (appliedForCandidate !== null) {
            jobInput.orientation = options!.orientation as VideoOrientation;
            jobInput.orientationApplied = appliedForCandidate;
          }
          const job = await this._lifecycle.createPendingJob({
            organizationId: options.orgId,
            userId: options.userId,
            provider: candidate.adapter.identifier,
            operation,
            creditType: OPERATION_CREDIT_TYPE[operation],
            version: candidate.version ?? 'v1',
            inputJson: JSON.stringify(jobInput),
            designId: options?.designId,
            designTarget: options?.designTarget,
          });

          let submission: MediaJobSubmission;
          try {
            submission = await method(prompt, {
              credentials: candidate.credentials,
              model: candidate.model,
              input: candidate.settings as MediaGenerateOptions['input'],
              sourceUrl: options?.sourceUrl,
              voice: options?.voice,
              webhookUrl: this._lifecycle.webhookUrlFor(job.id, options.orgId),
              ...generationOptions,
            });
          } catch (err) {
            lastError = err as Error;
            this._logger.warn(
              `Media provider ${candidate.adapter.identifier} ${operation} failed: ${lastError.message} — trying next`,
            );
            await this._lifecycle.failJob(job, lastError.message, { notify: false });
            continue;
          }
          providerAccepted = true;

          const chargeAcceptedJob = async () => {
            // The provider has accepted the submission — only now charge. Charging before
            // the call debited every failed fallback candidate, and all-failed runs left the
            // org paying for a job that produced nothing.
            const { costUsd, spendRecorded: recorded } = await this._chargeCost(
              operation,
              candidate.adapter.identifier,
              candidate.adapter.identifier,
              options.orgId,
              reservationId,
              `media-charge-${job.id}`,
            );
            spendRecorded = recorded;
            if (recorded) {
              await this._recordMediaJobCost(
                options.orgId!,
                job.id,
                costUsd,
                operation,
                candidate.adapter.identifier,
              );
            }
          };

          if (submission.artifactUrl) {
            // Synchronous provider — complete immediately (download + store + notify).
            await chargeAcceptedJob();
            try {
              await this._lifecycle.completeJob(job, submission.artifactUrl, submission.metadata);
            } catch (err) {
              if (err instanceof UnknownCompletionError) {
                // The terminal state is ambiguous: do not fail/refund or fall back to a
                // second provider. The row is parked for stale-landing reconciliation.
                this._logger.warn(
                  `Media job ${job.id} completion state unknown; leaving it for reconciliation: ${err.message}`,
                );
                return { artifact: job.id, orientationApplied };
              }
              throw err;
            }
            const finished = await this._lifecycle.getJob(job.id, options.orgId!);
            return { artifact: finished?.artifactUrl || job.id, orientationApplied };
          }

          // Persist the provider reference BEFORE the charge/cost writes: a cost-write
          // failure afterwards is non-fatal, and the accepted job must remain pollable.
          await this._lifecycle.attachProviderJob(job.id, submission.jobId, options.orgId!);
          await chargeAcceptedJob();
          return { artifact: job.id, orientationApplied };
        }

        // Untracked path (no org context) — submit and return the provider's raw job id.
        try {
          const submission = await method(prompt, {
            credentials: candidate.credentials,
            model: candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
            sourceUrl: options?.sourceUrl,
            voice: options?.voice,
            ...generationOptions,
          });
          providerAccepted = true;
          const persisted = await this._persistJob({
            operation,
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            userId: options?.userId,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
          return {
            artifact: submission.artifactUrl || submission.jobId,
            orientationApplied,
          };
        } catch (err) {
          lastError = err as Error;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} ${operation} failed: ${lastError.message} — trying next`,
          );
        }
      } finally {
        // Keep the admission lease when an accepted run could not record spend.
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    if (lastError) {
      throw lastError;
    }
    throw new CapabilityNotAvailable(
      `No media provider with ${operation} capability is configured. Configure one in Settings > Media.`,
      operation === 'audio' ? 'speech' : 'video',
    );
  }

  async generateVideoResult(
    prompt: string,
    options?: {
      orgId?: string;
      userId?: string;
      sourceUrl?: string;
      category?: string;
      orientation?: VideoOrientation;
    } & TimelineMediaContext,
  ): Promise<VideoGenerationResult> {
    return this._startAsyncJob('video', prompt, options);
  }

  async generateVideo(
    prompt: string,
    options?: {
      orgId?: string;
      userId?: string;
      sourceUrl?: string;
      category?: string;
      orientation?: VideoOrientation;
    } & TimelineMediaContext,
  ): Promise<string> {
    return (await this.generateVideoResult(prompt, options)).artifact;
  }

  async generateAudio(
    prompt: string,
    options?: { orgId?: string; userId?: string; voice?: string } & TimelineMediaContext,
  ): Promise<string> {
    return (await this._startAsyncJob('audio', prompt, options)).artifact;
  }

  async generateAvatar(
    prompt: string,
    options?: { orgId?: string; userId?: string; sourceUrl?: string } & TimelineMediaContext,
  ): Promise<string> {
    return (await this._startAsyncJob('avatar', prompt, options)).artifact;
  }

  // ── Speech (synchronous) ──

  async textToSpeech(
    text: string,
    options?: { voice?: string; instructions?: string; orgId?: string; userId?: string; provider?: string },
  ): Promise<Buffer> {
    // An explicit provider pin narrows the candidate list to that one provider:
    // exactly one attempt, no fallback — the user chose it, and silently
    // substituting another provider would bill a key they didn't pick.
    const pinned = !!options?.provider;
    const candidates = pinned
      ? [await this._resolvePinnedForOperation(options?.orgId, 'tts', options!.provider!)]
      : await this._resolveForOperation(options?.orgId, 'tts');

    let lastError: Error | undefined;
    for (const candidate of candidates) {
      if (!candidate.adapter.textToSpeech) continue;
      const reservationId = await this._assertMediaBudget(
        options?.orgId,
        candidate.adapter.identifier,
        'tts',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        const result = await candidate.adapter.textToSpeech(text, {
          credentials: candidate.credentials,
          model: candidate.model,
          input: candidate.settings as MediaGenerateOptions['input'],
          voice: options?.voice,
          instructions: options?.instructions,
        });
        providerAccepted = true;
        const persisted = await this._persistJob({
          operation: 'tts',
          provider: candidate.adapter.identifier,
          orgId: options?.orgId,
          userId: options?.userId,
          reservationId,
        });
        spendRecorded = persisted.spendRecorded;
        if (Buffer.isBuffer(result)) return result;
        if (typeof result === 'string') return Buffer.from(result, 'base64');
      } catch (err) {
        if (pinned) throw err;
        lastError = err as Error;
        this._logger.warn(
          `Media provider ${candidate.adapter.identifier} TTS failed: ${lastError.message} — trying next`,
        );
      } finally {
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    // Candidates resolved but every CALL failed (e.g. an upstream timeout): the
    // provider IS configured — rethrow the real error (mirrors _startAsyncJob)
    // instead of misreporting it as "not available" (a 409 telling the user to
    // configure a provider they already have).
    if (lastError) {
      throw lastError;
    }
    throw new CapabilityNotAvailable(
      'Text-to-speech is not available. Configure a TTS-capable media provider (ElevenLabs or OpenAI) in Settings > Media.',
      'speech',
    );
  }

  async speechToText(
    audio: Buffer,
    options?: { orgId?: string; userId?: string; persistTranscript?: boolean },
  ): Promise<string> {
    const candidates = await this._resolveForOperation(options?.orgId, 'stt');

    let lastError: Error | undefined;
    for (const candidate of candidates) {
      if (!candidate.adapter.speechToText) continue;
      const reservationId = await this._assertMediaBudget(
        options?.orgId,
        candidate.adapter.identifier,
        'stt',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        const text = await candidate.adapter.speechToText(audio, {
          credentials: candidate.credentials,
          model: candidate.model,
          input: candidate.settings as MediaGenerateOptions['input'],
        });
        providerAccepted = true;
        // §11.1: persist the transcript as a document under documents/ only when the
        // caller explicitly asks for it (best-effort) BEFORE writing the job row, so
        // the completed row references its stored transcript. The media queue's Copy /
        // To composer actions fetch `artifactUrl`; a row written without it renders
        // actions that always fail ("Could not load transcript"). Sync STT is also the
        // auto-caption fallback when no word-capable adapter resolves; storing a
        // transcript file on that path litters Files with a document the user never
        // requested. A failed store leaves the row artifact-less and the queue hides
        // those actions for it.
        let transcriptPath: string | undefined;
        if (options?.persistTranscript && options.orgId && this._lifecycle) {
          try {
            const stored = await this._lifecycle.storeTranscript({
              organizationId: options.orgId,
              provider: candidate.adapter.identifier,
              text,
              ...(options.userId ? { userId: options.userId } : {}),
            });
            transcriptPath = stored.path;
          } catch (err) {
            this._logger.warn(`Transcript storage failed (non-fatal): ${(err as Error).message}`);
          }
        }

        // A job-history write failure must not look like a provider failure: the
        // shared catch below would call the next STT candidate (another charge)
        // and store a second transcript. Once the provider has produced the
        // text, log the failed row write and return it — the transcript is still
        // in Files; only the queue card is missing.
        try {
          const persisted = await this._persistJob({
            operation: 'stt',
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            userId: options?.userId,
            artifactUrl: transcriptPath,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
        } catch (err) {
          spendRecorded = false;
          this._logger.warn(
            `Media job history write failed for ${candidate.adapter.identifier} STT (non-fatal): ${(err as Error).message}`,
          );
        }

        return text;
      } catch (err) {
        lastError = err as Error;
        this._logger.warn(
          `Media provider ${candidate.adapter.identifier} STT failed: ${lastError.message} — trying next`,
        );
      } finally {
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    // Candidates resolved but every CALL failed (e.g. an upstream timeout): the
    // provider IS configured — rethrow the real error (mirrors textToSpeech)
    // instead of misreporting it as "not available" (a 409 telling the user to
    // configure a provider they already have).
    if (lastError) {
      throw lastError;
    }
    throw new CapabilityNotAvailable(
      'Speech-to-text is not available. Configure an STT-capable media provider (Deepgram or OpenAI) in Settings > Media.',
      'speech',
    );
  }

  async speechToTextWords(
    audio: Buffer,
    options?: { orgId?: string; userId?: string },
  ): Promise<{ text: string; words: { word: string; start: number; end: number }[] }> {
    const candidates = await this._resolveForOperation(options?.orgId, 'stt');

    for (const candidate of candidates) {
      if (!candidate.adapter.speechToTextWords) continue;
      const reservationId = await this._assertMediaBudget(
        options?.orgId,
        candidate.adapter.identifier,
        'stt',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        const result = await candidate.adapter.speechToTextWords(audio, {
          credentials: candidate.credentials,
          model: candidate.model,
          input: candidate.settings as MediaGenerateOptions['input'],
        });
        providerAccepted = true;
        spendRecorded = await this._persistJobNonFatal({
          operation: 'stt',
          provider: candidate.adapter.identifier,
          orgId: options?.orgId,
          userId: options?.userId,
          reservationId,
        });
        return result;
      } catch (err) {
        this._logger.warn(
          `Media provider ${candidate.adapter.identifier} word-level STT failed: ${(err as Error).message} — trying next`,
        );
      } finally {
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    // Fallback: use plain STT and split heuristically by duration if word timestamps
    // unavailable. This path is caption generation, not a request for a transcript
    // file, so it must never persist the result into Files.
    const text = await this.speechToText(audio, { ...options, persistTranscript: false });
    const words = text.split(/\s+/).filter(Boolean).map((word, i, arr) => ({
      word,
      start: i / arr.length,
      end: (i + 1) / arr.length,
    }));
    return { text, words };
  }

  // ── Image edits (synchronous) ──

  // Inline cap for an image-edit input handed to an external provider as a
  // data URI. This independent bound leaves room for base64 inflation (~4/3)
  // under the upstream 50 MB prediction-body limit — much larger than the
  // vision critic's 2 MB prompt bound.
  private static readonly MEDIA_EDIT_MAX_INLINE_BYTES = IMAGE_SOURCE_MAX_BYTES;

  // The provider downloads image/mask URLs from ITS infrastructure, so a
  // relative /uploads/... path or a private host is unfetchable — route every
  // image-edit input through the same resolution the vision paths use (inline
  // local uploads as data URIs, pass verified/reachable remotes through).
  private async _resolveEditImageUrl(
    url: string,
    label: string,
    orgId?: string,
    transient?: TransientInputCleanup[],
  ): Promise<string | null> {
    // A data: URI input (pasted image, canvas-drawn inpaint mask) is persisted
    // to the org's storage first: strict edit models reject data: URIs outright
    // (bria: "image_url must be a valid HTTP or HTTPS URL"), and the write
    // yields a plain /uploads URL the normal resolution below can publicize or
    // re-inline. The stored object is temporary: callers collect its cleanup
    // and remove it once the provider call finishes (see _cleanupTransientInputs).
    // Any persist failure falls through to the previous pass-through.
    if (orgId && this._storageService && /^data:image\//i.test(url)) {
      const persisted = await this._persistInlineEditInput(orgId, url, label);
      if (persisted) {
        url = persisted.url;
        transient?.push(persisted.cleanup);
      }
    }
    return resolveVisionImageUrl(url, {
      warn: (message) => this._logger.warn(message),
      label,
      allowUnverifiedRemote: true,
      // bria/flux edit models reject data: URIs ("image_url must be a valid
      // HTTP or HTTPS URL") — a publicly reachable upload URL must pass
      // through; only private/relative sources get inlined.
      preferPublicUrl: true,
      maxInlineBytes: AiMediaService.MEDIA_EDIT_MAX_INLINE_BYTES,
    });
  }

  // Persist a data-URI edit input as a real, quota-metered File row so the
  // bytes are accounted for while the provider call is in flight, and return a
  // cleanup that removes both the row and the stored object. Without a file
  // service we still write the object, but the cleanup removes it directly.
  private async _persistInlineEditInput(
    orgId: string,
    dataUri: string,
    label: string,
  ): Promise<{ url: string; cleanup: TransientInputCleanup } | null> {
    const match = dataUri.match(/^data:(image\/(?:png|jpe?g|webp));base64,(.+)$/i);
    if (!match) return null;
    // base64 inflates ~4/3, so a payload longer than this cannot decode under
    // the cap — reject before allocating the buffer.
    if (match[2].length > Math.floor((AiMediaService.MEDIA_EDIT_MAX_INLINE_BYTES / 3) * 4)) {
      this._logger.warn(`${label}: inline image exceeds the edit-input size cap`);
      return null;
    }
    try {
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > AiMediaService.MEDIA_EDIT_MAX_INLINE_BYTES) return null;
      const storage = this._storageService;
      if (!storage) return null;
      const adapter = await storage.getLocalAdapterForOrg(orgId, true);
      const url = await adapter.writeBuffer(buffer, match[1]);
      if (!this._fileService) {
        return { url, cleanup: () => adapter.removeFile(url) };
      }
      const mime = match[1].toLowerCase();
      const ext = mime === 'image/jpeg' || mime === 'image/jpg' ? 'jpg' : mime.split('/')[1];
      const fileName = `inline-edit-input-${Date.now()}.${ext}`;
      try {
        const saved = await this._fileService.saveFile(
          orgId,
          fileName,
          url,
          fileName,
          undefined,
          buffer.length,
          // `internal` hides the row from every user-facing library, search,
          // folder, and media-picker query (same marker Designer working
          // files use). `source` keeps its provenance queryable. Storage
          // usage still counts it because getStorageBytes sums every
          // non-deleted row, internal or not.
          { internal: 'design-asset', source: 'media-inline-edit-input' },
        );
        return {
          url: saved.path,
          cleanup: async () => {
            await this._fileService!.deleteFile(orgId, saved.id);
          },
        };
      } catch (err) {
        // The content is on disk but could not be metered — never leave it orphaned.
        await adapter.removeFile(url).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      this._logger.warn(`${label}: failed to persist inline image: ${(err as Error).message}`);
      return null;
    }
  }

  private async _cleanupTransientInputs(cleanups: TransientInputCleanup[]): Promise<void> {
    if (cleanups.length === 0) return;
    await Promise.all(
      cleanups.map(async (cleanup) => {
        try {
          await cleanup();
        } catch (err) {
          this._logger.warn(`Failed to remove a transient inline image: ${(err as Error).message}`);
        }
      }),
    );
  }

  async upscaleImage(
    imageUrl: string,
    options?: { orgId?: string; userId?: string; scale?: number; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<string> {
    return (await this.upscaleImageResult(imageUrl, options)).url;
  }

  async upscaleImageResult(
    imageUrl: string,
    options?: { orgId?: string; userId?: string; scale?: number; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<ImageEditResult> {
    const transientInputs: TransientInputCleanup[] = [];
    try {
      const resolvedUrl = await this._resolveEditImageUrl(
        imageUrl,
        'upscaleImage',
        options?.orgId,
        transientInputs,
      );
      if (!resolvedUrl) {
        this._logger.warn('Upscale image URL unreadable — returning original');
        return { url: imageUrl };
      }
      const candidates = await this._resolveForOperation(options?.orgId, 'upscale');

      for (const candidate of candidates) {
        if (!candidate.adapter.upscaleImage) continue;
        const reservationId = await this._assertMediaBudget(
          options?.orgId,
          candidate.adapter.identifier,
          'upscale',
        );
        let providerAccepted = false;
        let spendRecorded = true;
        try {
          const result = await candidate.adapter.upscaleImage(resolvedUrl, {
            credentials: candidate.credentials,
            model: candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
            scale: options?.scale,
          });
          if (!result) continue;
          providerAccepted = true;
          const persisted = await this._persistJob({
            operation: 'upscale',
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            userId: options?.userId,
            artifactUrl: result,
            storeArtifact: options?.storeArtifact,
            persistJobArtifact: options?.persistJobArtifact,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
          return {
            url: persisted.artifactUrl || result,
            ...(persisted.storedFile ? { storedFile: persisted.storedFile } : {}),
            ...(persisted.storageUncertain ? { storageUncertain: true } : {}),
          };
        } catch (err) {
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} upscale failed: ${(err as Error).message} — trying next`,
          );
        } finally {
          if (!providerAccepted || spendRecorded) {
            await this._budget?.releaseReservation(reservationId);
          }
        }
      }

      this._logger.warn('Upscale not available — returning original');
      return { url: imageUrl };
    } finally {
      await this._cleanupTransientInputs(transientInputs);
    }
  }

  async removeBackground(
    imageUrl: string,
    options?: { orgId?: string; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<string> {
    return (await this.removeBackgroundResult(imageUrl, options)).url;
  }

  async removeBackgroundResult(
    imageUrl: string,
    options?: { orgId?: string; userId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<ImageEditResult> {
    const transientInputs: TransientInputCleanup[] = [];
    try {
      const resolvedUrl = await this._resolveEditImageUrl(
        imageUrl,
        'removeBackground',
        options?.orgId,
        transientInputs,
      );
      if (!resolvedUrl) {
        throw new BadRequestException('The image could not be read for background removal.');
      }
      const candidates = await this._resolveForOperation(options?.orgId, 'bg-remove');

      // A candidate that resolved (configured + credentialed) but failed upstream must
      // surface its real error — falling through to CapabilityNotAvailable would tell
      // the client 409 "not configured" when the org's provider actually said no (the
      // typed ProviderUpstreamError reaches the 502 envelope via ProviderExceptionFilter).
      let lastError: unknown;
      for (const candidate of candidates) {
        if (!candidate.adapter.removeBackground) continue;
        const reservationId = await this._assertMediaBudget(
          options?.orgId,
          candidate.adapter.identifier,
          'bg-remove',
        );
        let providerAccepted = false;
        let spendRecorded = true;
        try {
          const result = await candidate.adapter.removeBackground(resolvedUrl, {
            credentials: candidate.credentials,
            model: candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
          });
          if (!result) continue;
          providerAccepted = true;
          const persisted = await this._persistJob({
            operation: 'bg-remove',
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            userId: options?.userId,
            artifactUrl: result,
            storeArtifact: options?.storeArtifact,
            persistJobArtifact: options?.persistJobArtifact,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
          return {
            url: persisted.artifactUrl || result,
            ...(persisted.storedFile ? { storedFile: persisted.storedFile } : {}),
            ...(persisted.storageUncertain ? { storageUncertain: true } : {}),
          };
        } catch (err) {
          lastError = err;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} bg-remove failed: ${(err as Error).message} — trying next`,
          );
        } finally {
          if (!providerAccepted || spendRecorded) {
            await this._budget?.releaseReservation(reservationId);
          }
        }
      }

      if (lastError) throw lastError;
      throw new CapabilityNotAvailable(
        'Background removal is not available. Configure a media provider with image-edit support (Replicate) in Settings > Media.',
        'image_edit',
      );
    } finally {
      await this._cleanupTransientInputs(transientInputs);
    }
  }

  async inpaintImage(
    imageUrl: string,
    maskUrl: string,
    prompt: string,
    options?: {
      orgId?: string;
      userId?: string;
      input?: MediaGenerateOptions['input'];
      modelByProvider?: Record<string, string>;
      internal?: 'design-asset';
      storeArtifact?: boolean;
    persistJobArtifact?: boolean;
    },
  ): Promise<string> {
    return (await this.inpaintImageResult(imageUrl, maskUrl, prompt, options)).url;
  }

  async inpaintImageResult(
    imageUrl: string,
    maskUrl: string,
    prompt: string,
    options?: {
      orgId?: string;
      userId?: string;
      input?: MediaGenerateOptions['input'];
      modelByProvider?: Record<string, string>;
      internal?: 'design-asset';
      storeArtifact?: boolean;
    persistJobArtifact?: boolean;
    },
  ): Promise<ImageEditResult> {
    const transientInputs: TransientInputCleanup[] = [];
    try {
      const resolvedUrl = await this._resolveEditImageUrl(
        imageUrl,
        'inpaintImage',
        options?.orgId,
        transientInputs,
      );
      const resolvedMaskUrl = await this._resolveEditImageUrl(
        maskUrl,
        'inpaintImage mask',
        options?.orgId,
        transientInputs,
      );
      if (!resolvedUrl || !resolvedMaskUrl) {
        throw new BadRequestException('The image or mask could not be read for inpainting.');
      }
      const candidates = await this._resolveForOperation(options?.orgId, 'inpaint');

      // Same taxonomy as removeBackground: a resolved candidate that failed upstream
      // rethrows its real error (502 envelope), 409 is only for genuinely unconfigured.
      let lastError: unknown;
      for (const candidate of candidates) {
        if (!candidate.adapter.inpaintImage) continue;
        const reservationId = await this._assertMediaBudget(
          options?.orgId,
          candidate.adapter.identifier,
          'inpaint',
        );
        let providerAccepted = false;
        let spendRecorded = true;
        try {
          const result = await candidate.adapter.inpaintImage(resolvedUrl, resolvedMaskUrl, prompt, {
            credentials: candidate.credentials,
            model: options?.modelByProvider?.[candidate.adapter.identifier] || candidate.model,
            input: options?.input
              ? { ...candidate.settings, ...options.input } as MediaGenerateOptions['input']
              : candidate.settings as MediaGenerateOptions['input'],
          });
          if (!result) continue;
          providerAccepted = true;
          const persisted = await this._persistJob({
            operation: 'inpaint',
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            userId: options?.userId,
            artifactUrl: result,
            internal: options?.internal,
            storeArtifact: options?.storeArtifact,
            persistJobArtifact: options?.persistJobArtifact,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
          return {
            url: persisted.artifactUrl || result,
            ...(persisted.storedFile ? { storedFile: persisted.storedFile } : {}),
            ...(persisted.storageUncertain ? { storageUncertain: true } : {}),
          };
        } catch (err) {
          lastError = err;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} inpaint failed: ${(err as Error).message} — trying next`,
          );
        } finally {
          if (!providerAccepted || spendRecorded) {
            await this._budget?.releaseReservation(reservationId);
          }
        }
      }

      if (lastError) throw lastError;
      throw new CapabilityNotAvailable(
        'Inpainting is not available. Configure a media provider with image-edit support (Replicate) in Settings > Media.',
        'image_edit',
      );
    } finally {
      await this._cleanupTransientInputs(transientInputs);
    }
  }

  private async _readMagicGrabBuffer(url: string, orgId: string): Promise<Buffer> {
    const cap = 25 * 1024 * 1024;
    if (url.startsWith('data:')) {
      const parsed = parseDataUrl(url);
      if (!parsed || parsed.buffer.length > cap) {
        throw new BadRequestException('A Magic Grab image is invalid or too large.');
      }
      return parsed.buffer;
    }
    const file = await this._fileService?.getFileByPath(orgId, url).catch(() => null);
    if (file && this._storageService) {
      const { adapter } = await this._storageService.resolveAdapterForFile(file, orgId);
      const buffer = await adapter.readFile(file.path);
      if (buffer.length > cap) throw new BadRequestException('A Magic Grab image is too large.');
      return buffer;
    }
    const resolvedUrl = await this._resolveEditImageUrl(url, 'Magic Grab image', orgId);
    if (resolvedUrl?.startsWith('data:')) {
      const parsed = parseDataUrl(resolvedUrl);
      if (!parsed || parsed.buffer.length > cap) {
        throw new BadRequestException('A Magic Grab image is invalid or too large.');
      }
      return parsed.buffer;
    }
    const response = await safeFetch(resolvedUrl || url);
    if (!response.ok) throw new BadRequestException('A Magic Grab image could not be downloaded.');
    const declared = Number(response.headers.get('content-length'));
    if (declared > cap) throw new BadRequestException('A Magic Grab image is too large.');
    try {
      // Stream with a running cap: content-length is advisory and absent on
      // chunked bodies, so never buffer the whole response before rejecting.
      return await readResponseCapped(
        response,
        cap,
        'A Magic Grab image is too large.'
      );
    } catch (err) {
      if ((err as Error)?.message === 'A Magic Grab image is too large.') {
        throw new BadRequestException('A Magic Grab image is too large.');
      }
      throw err;
    }
  }

  private async _prepareMagicGrabMask(maskUrl: string, orgId: string): Promise<string> {
    const mask = await this._readMagicGrabBuffer(maskUrl, orgId);
    const source = sharp(mask).ensureAlpha();
    const { width, height } = await source.metadata();
    if (!width || !height) throw new BadRequestException('The Magic Grab mask dimensions could not be read.');
    const radius = Math.max(2, Math.min(24, Math.round(Math.min(width, height) * 0.01)));
    const blurred = await source.greyscale().blur(Math.max(1, radius / 3)).toBuffer();
    const expanded = await sharp(blurred).threshold(1).png().toBuffer();
    const file = await this.saveUrlToFile(
      orgId,
      `data:image/png;base64,${expanded.toString('base64')}`,
      'magic-grab-reconstruction-mask',
      { internal: 'design-asset' }
    );
    return file.path;
  }

  private async _compositeMagicGrab(
    imageUrl: string,
    generatedUrl: string,
    maskUrl: string,
    orgId: string
  ): Promise<string> {
    const [original, generated, mask] = await Promise.all([
      this._readMagicGrabBuffer(imageUrl, orgId),
      this._readMagicGrabBuffer(generatedUrl, orgId),
      this._readMagicGrabBuffer(maskUrl, orgId),
    ]);
    const composited = await compositeMagicGrabBackground({ original, generated, mask });
    return `data:image/png;base64,${composited.toString('base64')}`;
  }

  async magicGrab(
    imageUrl: string,
    cutoutUrl: string,
    maskUrl: string,
    options: { orgId: string; userId?: string },
  ): Promise<{
    background: { url: string; fileId: string };
  }> {
    let reconstructionMaskUrl: string | undefined;
    let generatedUrl: string | undefined;
    try {
      reconstructionMaskUrl = await this._prepareMagicGrabMask(maskUrl, options.orgId);
      generatedUrl = await this.inpaintImage(
        imageUrl,
        reconstructionMaskUrl,
        'Remove the masked foreground subject completely and reconstruct the original background in its place. Fill the entire masked area only with the surrounding environment, seamlessly matching its walls, floors, ground, sky, architecture, landscape, lighting, colors, perspective, and textures. Do not create a replacement subject, person, furniture, product, silhouette, text, or a different scene. The masked area must look as if the subject was never there.',
        {
          ...options,
          internal: 'design-asset',
          storeArtifact: false,
          persistJobArtifact: false,
          modelByProvider: { replicate: 'bria/eraser' },
          input: {
            negative_prompt: 'foreground subject, person, people, human, animal, pet, product, furniture, chair, sofa, foreground object, silhouette, cutout, duplicated foreground, new scene',
          },
        },
      );
      let backgroundFile: { id: string; path: string; name: string };
      try {
        const backgroundUrl = await this._compositeMagicGrab(
          imageUrl,
          generatedUrl,
          reconstructionMaskUrl,
          options.orgId
        );
        backgroundFile = await this.saveUrlToFile(
          options.orgId,
          backgroundUrl,
          'magic-grab-background',
          { internal: 'design-asset' }
        );
      } catch (err) {
        // The inpaint above has already been billed. Without a durable record
        // the requester only sees the transient error, so leave a notice before
        // rethrowing. Everything after the paid provider call is covered: a mask
        // or inpaint failure happens before the paid result exists and must not
        // claim a loss.
        await this._notifyMagicGrabBackgroundNotSaved(options.orgId, options.userId, err);
        throw err;
      }
      return {
        background: { url: backgroundFile.path, fileId: backgroundFile.id },
      };
    } finally {
      const temporaryUrls = new Set([maskUrl]);
      if (reconstructionMaskUrl) temporaryUrls.add(reconstructionMaskUrl);
      if (generatedUrl) temporaryUrls.add(generatedUrl);
      await Promise.all([...temporaryUrls].map(async (url) => {
        const file = await this._fileService?.getFileByPath(options.orgId, url).catch(() => null);
        const metadata = file?.metadata as { internal?: string } | null | undefined;
        if (metadata?.internal === 'design-asset') {
          await this._fileService?.deleteFile(options.orgId, file.id).catch(() => undefined);
        }
      }));
    }
  }

  private async _notifyMagicGrabBackgroundNotSaved(
    orgId: string,
    userId: string | undefined,
    err: unknown,
  ) {
    if (!userId || !this._notificationService) return;
    const quotaRefusal =
      err instanceof HttpException && err.getStatus() === HttpStatus.PAYMENT_REQUIRED;
    try {
      await this._notificationService.notifyMagicGrabBackgroundNotSaved(
        orgId,
        userId,
        quotaRefusal ? 'storage-quota' : 'save-failed',
      );
    } catch (notifyErr) {
      // Never mask the save failure because the notice failed.
      this._logger.warn(
        `Magic Grab background loss notification failed: ${(notifyErr as Error).message}`,
      );
    }
  }

  async cleanupMagicGrab(fileId: string, orgId: string): Promise<void> {
    if (!this._fileService) return;
    const file = await this._fileService.getFileById(orgId, fileId).catch(() => null);
    const metadata = file?.metadata as { internal?: string } | null | undefined;
    if (!file?.name.startsWith('magic-grab-background-') || metadata?.internal !== 'design-asset') return;
    await this._fileService.deleteFile(orgId, file.id).catch(() => undefined);
  }

  async cleanupOutpaint(fileId: string, orgId: string): Promise<void> {
    if (!this._fileService) return;
    const file = await this._fileService.getFileById(orgId, fileId).catch(() => null);
    const metadata = file?.metadata as { internal?: string } | null | undefined;
    if (!file || metadata?.internal !== 'design-asset') return;
    await this._fileService.deleteFile(orgId, file.id).catch(() => undefined);
  }

  async outpaintPage(
    imageUrl: string,
    maskUrl: string,
    prompt: string | undefined,
    options?: { orgId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<string> {
    return this.inpaintImage(imageUrl, maskUrl, buildOutpaintPrompt(prompt), {
      ...options,
      storeArtifact: false,
      persistJobArtifact: false,
      modelByProvider: { replicate: 'black-forest-labs/flux-fill-pro' },
      input: { prompt_upsampling: false },
    });
  }

  async outpaintImage(
    imageUrl: string,
    mode: OutpaintMode,
    prompt?: string,
    options?: { orgId?: string; storeArtifact?: boolean; persistJobArtifact?: boolean },
  ): Promise<string> {
    const transientInputs: TransientInputCleanup[] = [];
    try {
      const resolvedUrl = await this._resolveEditImageUrl(
        imageUrl,
        'outpaintImage',
        options?.orgId,
        transientInputs,
      );
      if (!resolvedUrl) {
        throw new BadRequestException('The image could not be read for expansion.');
      }
      const candidates = await this._resolveForOperation(options?.orgId, 'outpaint');

      // Same taxonomy as removeBackground/inpaintImage: a resolved candidate that
      // failed upstream rethrows its real error (502 envelope), 409 is only for
      // genuinely unconfigured.
      let lastError: unknown;
      for (const candidate of candidates) {
        if (!candidate.adapter.outpaintImage) continue;
        const reservationId = await this._assertMediaBudget(
          options?.orgId,
          candidate.adapter.identifier,
          'outpaint',
        );
        let providerAccepted = false;
        let spendRecorded = true;
        try {
          const result = await candidate.adapter.outpaintImage(resolvedUrl, mode, prompt, {
            credentials: candidate.credentials,
            model: candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
          });
          if (!result) continue;
          providerAccepted = true;
          const persisted = await this._persistJob({
            operation: 'outpaint',
            provider: candidate.adapter.identifier,
            orgId: options?.orgId,
            artifactUrl: result,
            storeArtifact: options?.storeArtifact,
            persistJobArtifact: options?.persistJobArtifact,
            reservationId,
          });
          spendRecorded = persisted.spendRecorded;
          return persisted.artifactUrl || result;
        } catch (err) {
          lastError = err;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} outpaint failed: ${(err as Error).message} — trying next`,
          );
        } finally {
          if (!providerAccepted || spendRecorded) {
            await this._budget?.releaseReservation(reservationId);
          }
        }
      }

      if (lastError) throw lastError;
      throw new CapabilityNotAvailable(
        'Image expansion is not available. Configure a media provider with outpaint support (Replicate) in Settings > Media.',
        'image_edit',
      );
    } finally {
      await this._cleanupTransientInputs(transientInputs);
    }
  }

  // ── Video edits (async) ──

  async upscaleVideo(
    videoUrl: string,
    options?: { orgId?: string; userId?: string; scale?: number } & TimelineMediaContext,
  ): Promise<string> {
    const candidates = await this._resolveForOperation(options?.orgId, 'video-upscale');

    let lastError: Error | undefined;
    for (const candidate of candidates) {
      if (!candidate.adapter.upscaleVideo) continue;
      const orgId = options?.orgId;
      const lifecycle = this._lifecycle;
      const reservationId = await this._assertMediaBudget(
        orgId,
        candidate.adapter.identifier,
        'video-upscale',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        // Create the ledger row BEFORE the provider call, so a failed write can never
        // strand a provider-side job with no local row to track it.
        let job: AIMediaJob | undefined;
        if (orgId && lifecycle) {
          job = await lifecycle.createPendingJob({
            organizationId: orgId,
            userId: options?.userId,
            provider: candidate.adapter.identifier,
            operation: 'video-upscale',
            creditType: OPERATION_CREDIT_TYPE['video-upscale'],
            version: candidate.version ?? 'v1',
            designId: options?.designId,
            designTarget: options?.designTarget,
          });
        }

        let submission: MediaJobSubmission;
        try {
          submission = await candidate.adapter.upscaleVideo(videoUrl, {
            credentials: candidate.credentials,
            model: candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
            scale: options?.scale,
          });
        } catch (err) {
          lastError = err as Error;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} video upscale failed: ${lastError.message} — trying next`,
          );
          if (job && lifecycle) {
            await lifecycle
              .failJob(job, lastError.message, { notify: false })
              .catch(() => undefined);
          }
          continue;
        }
        providerAccepted = true;

        // The provider accepted the submission — only now charge. Everything below is
        // outside the fallback catch: a failed cost/job write must never submit (and
        // charge) a second provider for the same request.
        if (job && orgId && lifecycle) {
          const chargeAcceptedJob = async () => {
            const { costUsd, spendRecorded: recorded } = await this._chargeCost(
              'video-upscale',
              candidate.adapter.identifier,
              candidate.adapter.identifier,
              orgId,
              reservationId,
              `media-charge-${job.id}`,
            );
            spendRecorded = recorded;
            if (recorded) {
              await this._recordMediaJobCost(
                orgId,
                job.id,
                costUsd,
                'video-upscale',
                candidate.adapter.identifier,
              );
            }
          };
          if (submission.artifactUrl) {
            await chargeAcceptedJob();
            try {
              await lifecycle.completeJob(job, submission.artifactUrl, submission.metadata);
            } catch (err) {
              if (err instanceof UnknownCompletionError) {
                this._logger.warn(
                  `Media job ${job.id} completion state unknown; leaving it for reconciliation: ${err.message}`,
                );
                const finished = await lifecycle.getJob(job.id, orgId).catch(() => null);
                return finished?.artifactUrl || job.id;
              }
              throw err;
            }
            const finished = await lifecycle.getJob(job.id, orgId);
            return finished?.artifactUrl || job.id;
          }
          // Attach the provider reference before charging/cost metadata so a cost-write
          // failure cannot strand the accepted async job.
          await lifecycle.attachProviderJob(job.id, submission.jobId, orgId);
          await chargeAcceptedJob();
          return job.id;
        }
        return submission.artifactUrl || submission.jobId;
      } finally {
        // Keep the admission lease when an accepted run could not record spend.
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    // Candidates resolved but every CALL failed: the provider IS configured —
    // rethrow the real upstream error (mirrors textToSpeech) instead of
    // misreporting it as "not available".
    if (lastError) throw lastError;
    throw new CapabilityNotAvailable(
      'Video upscaling is not available. Configure a media provider with video-upscale support (Replicate) in Settings > Media.',
      'video',
    );
  }

  async removeVideoBackground(
    videoUrl: string,
    options?: { orgId?: string; userId?: string; model?: string } & TimelineMediaContext,
  ): Promise<string> {
    // A caller-pinned model (the Designer's White/Green-screen choice) must be
    // on the curated 'video-background' allowlist — the client sends a raw
    // Replicate model id, so without this check the field would be an
    // arbitrary-model execution primitive billed to the org's key.
    if (options?.model && !(MODEL_ALLOWLIST['video-background'] || []).includes(options.model)) {
      throw new BadRequestException(
        `Model "${options.model}" is not allowed for video background removal.`,
      );
    }
    const candidates = await this._resolveForOperation(options?.orgId, 'video-bg');

    let lastError: Error | undefined;
    for (const candidate of candidates) {
      if (!candidate.adapter.removeVideoBackground) continue;
      const orgId = options?.orgId;
      const lifecycle = this._lifecycle;
      const reservationId = await this._assertMediaBudget(
        orgId,
        candidate.adapter.identifier,
        'video-bg',
      );
      let providerAccepted = false;
      let spendRecorded = true;
      try {
        // Create the ledger row BEFORE the provider call, so a failed write can never
        // strand a provider-side job with no local row to track it.
        let job: AIMediaJob | undefined;
        if (orgId && lifecycle) {
          job = await lifecycle.createPendingJob({
            organizationId: orgId,
            userId: options?.userId,
            provider: candidate.adapter.identifier,
            operation: 'video-bg',
            creditType: OPERATION_CREDIT_TYPE['video-bg'],
            version: candidate.version ?? 'v1',
            designId: options?.designId,
            designTarget: options?.designTarget,
          });
        }

        let submission: MediaJobSubmission;
        try {
          submission = await candidate.adapter.removeVideoBackground(videoUrl, {
            credentials: candidate.credentials,
            model: options?.model || candidate.model,
            input: candidate.settings as MediaGenerateOptions['input'],
          });
        } catch (err) {
          lastError = err as Error;
          this._logger.warn(
            `Media provider ${candidate.adapter.identifier} video background removal failed: ${lastError.message} — trying next`,
          );
          if (job && lifecycle) {
            await lifecycle
              .failJob(job, lastError.message, { notify: false })
              .catch(() => undefined);
          }
          continue;
        }
        providerAccepted = true;

        // The provider accepted the submission — only now charge. Everything below is
        // outside the fallback catch: a failed cost/job write must never submit (and
        // charge) a second provider for the same request.
        if (job && orgId && lifecycle) {
          const chargeAcceptedJob = async () => {
            const { costUsd, spendRecorded: recorded } = await this._chargeCost(
              'video-bg',
              candidate.adapter.identifier,
              candidate.adapter.identifier,
              orgId,
              reservationId,
              `media-charge-${job.id}`,
            );
            spendRecorded = recorded;
            if (recorded) {
              await this._recordMediaJobCost(
                orgId,
                job.id,
                costUsd,
                'video-bg',
                candidate.adapter.identifier,
              );
            }
          };
          if (submission.artifactUrl) {
            await chargeAcceptedJob();
            try {
              await lifecycle.completeJob(job, submission.artifactUrl, submission.metadata);
            } catch (err) {
              if (err instanceof UnknownCompletionError) {
                this._logger.warn(
                  `Media job ${job.id} completion state unknown; leaving it for reconciliation: ${err.message}`,
                );
                const finished = await lifecycle.getJob(job.id, orgId).catch(() => null);
                return finished?.artifactUrl || job.id;
              }
              throw err;
            }
            const finished = await lifecycle.getJob(job.id, orgId);
            return finished?.artifactUrl || job.id;
          }
          // Attach the provider reference before charging/cost metadata so a cost-write
          // failure cannot strand the accepted async job.
          await lifecycle.attachProviderJob(job.id, submission.jobId, orgId);
          await chargeAcceptedJob();
          return job.id;
        }
        return submission.artifactUrl || submission.jobId;
      } finally {
        // Keep the admission lease when an accepted run could not record spend.
        if (!providerAccepted || spendRecorded) {
          await this._budget?.releaseReservation(reservationId);
        }
      }
    }

    // Candidates resolved but every CALL failed: the provider IS configured —
    // rethrow the real upstream error (mirrors textToSpeech) instead of
    // misreporting it as "not available".
    if (lastError) throw lastError;
    throw new CapabilityNotAvailable(
      'Video background removal is not available. Configure a media provider with video-bg support (Replicate) in Settings > Media.',
      'video',
    );
  }

  // ── Orchestrated pipelines (slide / caption) ──

  async generateSlide(
    orgId: string,
    prompt: string,
    imageUrls?: string[],
    options?: {
      userId?: string;
      slides?: number;
      durationPerSlideSeconds?: number;
      fitMode?: 'contain' | 'cover';
      aspect?: 'square' | 'wide' | 'tall';
      width?: number;
      height?: number;
    } & TimelineMediaContext,
  ): Promise<string> {
    if (!this._moduleRef) {
      throw new CapabilityNotAvailable(
        'Slide generation is not available. Configure a media provider with image capability in Settings > Media.',
        'video',
      );
    }
    // Lazy require (not a top-level import) to avoid the circular boot-time require — see note at imports.
    // Relative specifier on purpose: tsc's path-alias transform rewrites import declarations
    // but NOT require() string literals, so the bare '@postmill-ai/nestjs-libraries/...'
    // alias does not resolve in the built backend (the workspace link has no main/exports).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { SlideService } = require('../../media/slide/slide.service');
    const slideService = this._moduleRef.get<SlideService>(SlideService, {
      strict: false,
    });
    return slideService.generateSlide({
      orgId,
      userId: options?.userId,
      prompt,
      imageUrls,
      slides: options?.slides,
      durationPerSlideSeconds: options?.durationPerSlideSeconds,
      fitMode: options?.fitMode,
      aspect: options?.aspect,
      targetWidth: options?.width,
      targetHeight: options?.height,
      designId: options?.designId,
      designTarget: options?.designTarget,
    });
  }

  async captionVideo(
    orgId: string,
    videoUrl: string,
    options?: { userId?: string; style?: 'srt' | 'ass' },
  ): Promise<string> {
    if (!this._moduleRef) {
      throw new CapabilityNotAvailable(
        'Video captioning is not available. Configure an STT-capable provider in Settings > Media.',
        'speech',
      );
    }
    // Lazy require (not a top-level import) to avoid the circular boot-time require — see note at imports.
    // Relative specifier for the same reason as generateSlide above.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { CaptionService } = require('../../media/caption/caption.service');
    const captionService = this._moduleRef.get<CaptionService>(CaptionService, {
      strict: false,
    });
    return captionService.captionVideo({
      orgId,
      userId: options?.userId,
      videoUrl,
      style: options?.style,
    });
  }
}
