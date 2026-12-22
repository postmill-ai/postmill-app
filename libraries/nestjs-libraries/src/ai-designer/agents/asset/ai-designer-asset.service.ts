import '@postmill-ai/nestjs-libraries/ai-designer/agent-mesh/agent-mesh-env.shim';
import { HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  registerInProcessAgent,
  type InProcessHandler,
} from '@reaatech/agent-mesh-router';
import type { AgentConfig, AgentResponse } from '@reaatech/agent-mesh';
import sharp from 'sharp';
import * as path from 'path';
import { AiDefaultsService } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults.errors';
import {
  BudgetExceeded,
  CapabilityNotAvailable,
} from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { resolveIconifyIcon } from '@postmill-ai/nestjs-libraries/media/designer-doc/icon-resolver';
import {
  isLocalStorageUrl,
  readLocalUpload,
} from '@postmill-ai/nestjs-libraries/ai/vision-image-url';
import { isSafePublicHttpsUrl } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import type { AssetAspect, AssetNeedRequest, AssetResult } from '../../ai-designer.types';
import { assetKey } from '../../util/aspect';
import { raceWithTimeout } from '../../util/race-with-timeout';
import { throwIfAborted } from '../../util/throw-if-aborted';
import { aiDesignerFailureLog } from '../../conductor/failure-recovery';
import {
  isAgentInputError,
  parseAgentInput,
} from '../../util/parse-agent-input';
import type { ContextPacket } from '@reaatech/agent-mesh';

// Hard ceiling on asset generation per request. The asset agent fans out over
// every need, so without a cap one request could request hundreds of parallel
// text-to-image generations. Match the conductor's MAX_ASSET_NEEDS.
const MAX_ASSET_NEEDS = 8;

// Provider-returned data: URLs bypass `importFromUrl`'s allowlist/size guard,
// so this path enforces its own: raster-image MIMEs only (no SVG — it can
// carry scripts and these files land on the shared uploads host) and the same
// 512 MB cap the media-job lifecycle uses for data-URL decodes.
const ALLOWED_DATA_URL_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
const MAX_DATA_URL_MEDIA_BYTES = 512 * 1024 * 1024;

// Pre-flight floor for the hosted-storage meter. A generated asset (or the
// 512×512 gradient fallback, which encodes at ~14 KB) cannot be stored in less
// than this, so a near-cap org with only a few KB of headroom is refused BEFORE
// the image provider is billed. It is deliberately a FLOOR, not a prediction:
// the real artifact size is still enforced at save time. A one-byte probe read
// "headroom" for every org below the cap, so the paid generation ran, the
// import was refused, and the retry billed a second generation for nothing.
const MIN_STORED_ASSET_BYTES = 16 * 1024;

// Aspect class → composition framing sentence for the image model.
const ASPECT_COMPOSITION: Record<AssetAspect, string> = {
  wide: 'Wide 16:9 composition.',
  square: 'Square 1:1 composition.',
  tall: 'Tall 9:16 composition.',
};

// Appended to every GENERATED image prompt (never to stock searches): image
// models love painting headline text, logos and watermarks into the asset,
// which then collides with the composer's own rendered copy — and they reach
// for real-world branded products (observed: sneakers rendered with clear
// Nike swooshes), which is a trademark problem, not just a visual one.
const NO_BAKED_IN_TEXT_SUFFIX =
  'No text, no words, no letters, no typography, no watermark, no logo. No recognizable brand logos, trademarks, or real-world branded products — generic unbranded designs only.';

// Appended ON TOP of the standard suffix when the vision critic flagged the
// previous generation for baked-in text/logos/brand marks (regenerateAsset
// fix): the first attempt already carried NO_BAKED_IN_TEXT_SUFFIX and the
// model painted branding anyway, so the regeneration prompt gets a harder
// negative.
const REGENERATE_NO_TEXT_SUFFIX =
  'Plain unbranded packaging or surfaces — absolutely no printed text, labels, or logos on any object. No brand marks, emblems, monograms, logo-shaped details or real celebrity likenesses of any kind; every product must be an unbranded generic design.';

// Appended to `kind: 'illustration'` prompts INSTEAD of the photographic
// hero-layout guidance: these needs are graphic elements (hero illustrations,
// textures, badge art), and "full-bleed photographic composition" steers the
// model to exactly the wrong register.
const ILLUSTRATION_STYLE_SUFFIX =
  'Rendered as a graphic ILLUSTRATION, not a photograph: bold flat shapes, clean edges, deliberate limited palette; poster-art quality.';

// Layout intent → subject-placement guidance for the image model. Covers both
// channelLayouts intent ids and gallery template ids. Composition ONLY — never
// ask for "dark/clean/low-detail areas for text": models paint solid black
// bands into the asset when asked to reserve text space (observed with flux).
// Text legibility is the composer's job (scrim/shadow/stroke), not the asset's.
const LAYOUT_TEXT_SPACE: Record<string, string> = {
  'hero-fullbleed': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Place the main subject in the upper two-thirds of the frame.',
  'hero-top': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Place the main subject in the upper two-thirds of the frame.',
  'top-bottom': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Keep the main subject near the vertical center.',
  stacked: 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Keep the main subject near the vertical center.',
  'badge-burst': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions.',
  'split-panel': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Place the main subject on the right half of the frame.',
  'side-by-side': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Place the main subject on the right half of the frame.',
  'editorial-sidebar': 'Full-bleed photographic composition to every edge — no borders, bars, letterboxing or solid-color regions. Place the main subject on the right half of the frame.',
};

// Aspect class → stock search orientation (Unsplash vocabulary; content-pack
// adapters receive the same filter map).
const STOCK_ORIENTATION: Record<AssetAspect, string> = {
  wide: 'landscape',
  square: 'squarish',
  tall: 'portrait',
};

// Brand-signal words stripped from a STOCK query before it reaches the
// provider. Generated prompts get an explicit negative instead
// (NO_BAKED_IN_TEXT_SUFFIX) — a search engine has no negatives, so the only
// lever is not asking for branding in the first place. Deliberately generic:
// a hardcoded list of real brand names would be unmaintainable and would
// mangle legitimate queries, so this only removes words that ASK for a mark.
const STOCK_BRAND_TOKENS = new Set([
  'brand',
  'brands',
  'branded',
  'branding',
  'emblem',
  'emblems',
  'insignia',
  'logo',
  'logos',
  'logotype',
  'monogram',
  'monograms',
  'trademark',
  'trademarks',
  'trademarked',
  'watermark',
  'watermarks',
]);

// Gradient placeholder geometry per aspect class. A fixed 512x512 shipped a
// SQUARE placeholder for a portrait or ultra-wide run, and its wrong
// `naturalWidth`/`naturalHeight` then fed the composer's focal-point maths —
// so the last-resort fallback also mis-aimed the crop. Exact 16:9 / 9:16.
const FALLBACK_GRADIENT_SIZE: Record<AssetAspect, { width: number; height: number }> = {
  square: { width: 512, height: 512 },
  wide: { width: 896, height: 504 },
  tall: { width: 504, height: 896 },
};

class ReferenceResolutionError extends Error {}

/**
 * Per-dispatch storage signal. A quota refusal is run-wide evidence — an
 * identical second generation, a stock import or the gradient write hit the
 * same meter — so it is recorded here, not per slot, and reported to the
 * conductor as `storageFull`.
 */
interface AssetResolveOutcome {
  storageRefused: boolean;
}

type AssetNeed = AssetNeedRequest;

interface AssetRequestInput {
  type: 'asset-request';
  assetNeeds: AssetNeed[];
  /** Conductor regenerateAsset dispatch: same resolve path, harder no-text prompt. */
  regenerate?: boolean;
}

// Visual references: a need MAY carry `sourceFileId`/`sourceUrl` (the conductor
// stamps the first non-logo reference onto background/hero slots). A logo-designated
// reference instead travels directly from the org's File row to its logo slot.
// When a visual reference is
// present the agent FIRST tries the org's `media/image-to-image` default via
// `AiDefaultsService.imageToImage`, falling back to plain text-to-image when
// i2i is unconfigured or fails, then to stock. References also still reach the
// design as ENGLISH CUES (the vision critic's `interpret-request` →
// `brief.referenceCues` → the art director's plan) — the two channels
// complement each other: cues steer the plan, the source image steers the
// pixels.

// The source image rides the i2i call as an inline data URI (local uploads,
// data-URI files) or a verified public https URL — downscaled to this long
// edge, same treatment the vision critic gives reference pixels.
const SOURCE_IMAGE_MAX_EDGE = 1024;
const SOURCE_IMAGE_JPEG_QUALITY = 80;
/** Bounded memo of resolved references — one file conditions every need. */
const SOURCE_IMAGE_CACHE_MAX = 20;

@Injectable()
export class AiDesignerAssetService implements OnModuleInit {
  private readonly _logger = new Logger(AiDesignerAssetService.name);

  constructor(
    private readonly _aiDefaults: AiDefaultsService,
    private readonly _fileService: FileService,
    private readonly _storageService: StorageService,
    private readonly _stockMedia: StockMediaService
  ) {}

  onModuleInit() {
    registerInProcessAgent('asset', this._handler.bind(this));
  }

  private _handler: InProcessHandler = async (
    context: ContextPacket,
    _agent: AgentConfig,
    dispatchSignal?: AbortSignal
  ): Promise<AgentResponse> => {
    // The conductor's per-dispatch AbortSignal arrives as the third handler
    // argument (with the legacy metadata carrier kept for direct callers) — a
    // cancelled or timed-out session must not start billable image generation.
    const signal =
      dispatchSignal ??
      (context.metadata?.signal as AbortSignal | undefined);
    throwIfAborted(signal);
    const orgId =
      context.metadata && typeof context.metadata.orgId === 'string'
        ? context.metadata.orgId
        : '';
    // Rides the same dispatch metadata as orgId (the conductor sets it on
    // every _dispatchAgent call) — stamps the minted File rows so the library
    // hides them and session teardown can purge the unreferenced ones.
    const sessionId =
      context.metadata && typeof context.metadata.sessionId === 'string'
        ? context.metadata.sessionId
        : undefined;
    // Target for the "finished after cancel/timeout" notice: the media job row
    // records this user, and the notification must reach them (not the whole
    // org). Same dispatch metadata as orgId/sessionId.
    const userId =
      context.metadata && typeof context.metadata.userId === 'string'
        ? context.metadata.userId
        : undefined;

    if (!orgId) {
      return {
        content: JSON.stringify({
          type: 'error',
          message: 'Asset agent could not run: missing orgId in agent context metadata.',
        }),
        workflow_complete: false,
      };
    }

    const payload = parseAgentInput<AssetRequestInput>(context.raw_input);
    if (isAgentInputError(payload)) {
      return {
        content: JSON.stringify(payload),
        workflow_complete: false,
      };
    }

    const assetNeeds = payload.assetNeeds.slice(0, MAX_ASSET_NEEDS);
    if (payload.assetNeeds.length > MAX_ASSET_NEEDS) {
      this._logger.warn(
        `Asset request contained ${payload.assetNeeds.length} needs; clamping to ${MAX_ASSET_NEEDS}.`,
        AiDesignerAssetService.name
      );
    }

    const assets: Record<string, AssetResult> = {};

    // Icons inline as SVG and write no File, so they survive a full hosted
    // meter. Every other kind (generate/stock/vector/gradient) has to import
    // or write an artifact; near the cap that import is refused after the
    // provider has already been paid. Probe with the smallest artifact this
    // pipeline can plausibly store, so the whole near-cap band is skipped —
    // not just the exact-cap case a one-byte probe catches.
    const storageWritingNeeds = assetNeeds.filter(
      (need) => need.kind !== 'icon'
    );
    const storageFull =
      storageWritingNeeds.length > 0 &&
      !(await this._storageService.hasHostedStorageHeadroom(
        orgId,
        MIN_STORED_ASSET_BYTES
      ));
    if (storageFull) {
      this._logger.warn(
        `Workspace storage has less than ${MIN_STORED_ASSET_BYTES} bytes of headroom; skipping generation/import for ${storageWritingNeeds.length} asset need(s).`
      );
    }

    const outcome: AssetResolveOutcome = { storageRefused: false };

    await Promise.all(
      assetNeeds.map(async (need) => {
        if (storageFull && need.kind !== 'icon') return;
        const result = payload.regenerate
          ? await this.regenerateForSlot(orgId, need, signal, sessionId, outcome, userId)
          : await this._resolveAsset(orgId, need, false, signal, sessionId, outcome, userId);
        if (result) {
          assets[assetKey(need.slotId, need.aspect)] = result;
        }
      })
    );

    // `storageRefused` covers a refusal discovered mid-run (the meter was
    // already full for this artifact, or another need consumed the headroom):
    // the conductor still has to name storage instead of a generic miss.
    const storageUnavailable = storageFull || outcome.storageRefused;

    return {
      content: JSON.stringify({
        type: 'assets',
        assets,
        ...(storageUnavailable ? { storageFull: true } : {}),
      }),
      workflow_complete: false,
    };
  };

  /**
   * Regeneration entry for the conductor's regenerateAsset fix (a critic
   * flagged baked-in text/logos in the previous asset): same resolve path —
   * generate with retry, stock fallback, gradient last resort — but the
   * generation prompt carries the strengthened no-text negative. The
   * initial-compose prompt path is untouched.
   */
  async regenerateForSlot(
    orgId: string,
    need: AssetNeed,
    signal?: AbortSignal,
    sessionId?: string,
    outcome?: AssetResolveOutcome,
    userId?: string
  ): Promise<AssetResult | null> {
    return this._resolveAsset(orgId, need, true, signal, sessionId, outcome, userId);
  }

  private async _resolveAsset(
    orgId: string,
    need: AssetNeed,
    regenerate = false,
    signal?: AbortSignal,
    sessionId?: string,
    outcome?: AssetResolveOutcome,
    userId?: string
  ): Promise<AssetResult | null> {
    // Icon needs never touch the image pipeline: the brief is an Iconify
    // SEARCH QUERY ("pizza slice icon"), resolved to an inline SVG body. A
    // miss resolves to absence — the composer drops the slot rather than
    // shipping a placeholder blob.
    if (need.kind === 'icon') {
      return this._resolveIconNeed(orgId, need);
    }
    // Vector art is searched first (Pixabay serves raster renders of vector
    // illustrations); a miss falls through to the ordinary resolve chain so
    // the slot still gets imagery.
    if (need.kind === 'vector') {
      throwIfAborted(signal);
      try {
        const vector = await this._tryVector(orgId, need, sessionId);
        if (vector) return vector;
      } catch (err) {
        // Vectors import like photos; a quota refusal ends the chain for the
        // same reason generation does.
        if (this._isStorageQuotaRefusal(err)) {
          this._noteStorageRefusal(outcome, need, err);
          return null;
        }
        throw err;
      }
    }
    // A `prefer: 'stock'` need used to skip the generate block entirely, so a
    // regeneration (which exists precisely because the critic rejected the
    // previous imagery) could never reach the strengthened negative prompt —
    // it just re-ran the same deterministic search. Promote it for this pass,
    // UNLESS the caller switched to stock deliberately (`stockOnly`): there
    // the point is to stop re-rolling the image model.
    const prefer =
      regenerate && need.prefer === 'stock' && !need.stockOnly
        ? 'either'
        : need.prefer;
    if (prefer === 'generate' || prefer === 'either') {
      // One retry before stock — and only for TRANSIENT failures (timeouts,
      // rate limits, 5xx, network). A definitive failure (unconfigured
      // default, auth/quota rejection, budget cap, a 4xx validation error)
      // cannot succeed on an identical second roll, so it falls to stock
      // immediately instead of paying for a second 90s attempt.
      for (let attempt = 1; attempt <= 2; attempt++) {
        throwIfAborted(signal);
        try {
          const url = await this._generateImageWithTimeout(
            orgId,
            need,
            regenerate,
            signal,
            userId
          );
          // The media-adapter HTTP call itself cannot be interrupted
          // (MediaGenerateOptions carries no signal), so a cancel lands here:
          // skip importing/writing the result and stop the resolve path.
          throwIfAborted(signal);
          if (url.startsWith('https:') || url.startsWith('http:') || url.startsWith('/')) {
            const stored = await this._fileService.getFileByPath(orgId, url).catch(() => null);
            if (stored) return await this._toResult(need, stored, 'generate');
            if (url.startsWith('https:')) {
              const file = await this._fileService.importFromUrl(orgId, {
                url,
                name: need.brief.slice(0, 40),
                aiDesigner: 'asset',
                aiDesignerSessionId: sessionId,
              });
              return await this._toResult(need, file, 'generate');
            }
          }
          if (url.startsWith('data:')) {
            const file = await this._importDataUrl(orgId, url, need.brief, sessionId);
            if (file) return await this._toResult(need, file, 'generate');
          }
          // An unusable URL shape won't change on a retry — go to stock.
          break;
        } catch (err) {
          if (err instanceof ReferenceResolutionError) return null;
          // A cancel is not a provider failure — don't retry it, don't fall
          // through to stock, and don't log it as a generation failure.
          throwIfAborted(signal);
          // Storage quota is definitive AND run-wide: a second generation, the
          // stock import and the gradient write all hit the same meter. Stop
          // the chain here instead of paying again and failing again.
          if (this._isStorageQuotaRefusal(err)) {
            this._noteStorageRefusal(outcome, need, err);
            return null;
          }
          const retry = attempt < 2 && this._isTransientGenerationError(err);
          // Swallow provider/timeout/capability errors and try stock — but say
          // so: a silent fallthrough here renders flat backgrounds with zero
          // diagnostic trail.
          this._logger.warn(
            `Asset generate failed for slot ${assetKey(need.slotId, need.aspect)} (attempt ${attempt}/2): ${aiDesignerFailureLog(err)}${retry ? '; retrying once.' : '; trying stock.'}`
          );
          if (!retry) break;
        }
      }
    }

    throwIfAborted(signal);
    if (need.allowStockFallback === false) {
      this._logger.warn(
        `Asset for slot ${assetKey(need.slotId, need.aspect)} has no reference-conditioned result; stock substitution is disabled for this subject.`
      );
      return null;
    }
    const stock = await this._runOrStopOnStorageRefusal(
      () => this._tryStock(orgId, need, regenerate, sessionId),
      outcome,
      need
    );
    if (stock) return stock;
    if (outcome?.storageRefused) return null;

    this._logger.warn(
      `Asset for slot ${assetKey(need.slotId, need.aspect)} fell back to gradient (generate + stock both unavailable).`
    );
    return this._runOrStopOnStorageRefusal(
      () => this._fallbackGradient(orgId, need, sessionId),
      outcome,
      need
    );
  }

  /**
   * Run a storage-writing fallback and turn a quota refusal into the run-wide
   * storage signal instead of another silent miss. Only quota refusals are
   * absorbed here; every other error falls through to the caller's existing
   * degradation path.
   */
  private async _runOrStopOnStorageRefusal<T>(
    run: () => Promise<T | null>,
    outcome: AssetResolveOutcome | undefined,
    need: AssetNeed
  ): Promise<T | null> {
    try {
      return await run();
    } catch (err) {
      if (this._isStorageQuotaRefusal(err)) {
        this._noteStorageRefusal(outcome, need, err);
        return null;
      }
      throw err;
    }
  }

  /**
   * A refused write is not an upstream hiccup: the bytes cannot be stored, so
   * neither a retry nor any other storage-writing fallback can succeed. 402 is
   * the hosted meter; 413 with a quota message is the BYO provider meter.
   * Other 413s (a file over the import cap) are definitive too, but they are
   * not "storage full" and must not claim to be.
   */
  private _isStorageQuotaRefusal(err: unknown): boolean {
    if (!(err instanceof HttpException)) return false;
    const status = err.getStatus();
    if (status === 402) return true;
    if (status !== 413) return false;
    return /storage|quota/i.test(err.message);
  }

  private _noteStorageRefusal(
    outcome: AssetResolveOutcome | undefined,
    need: AssetNeed,
    err: unknown
  ): void {
    if (outcome) outcome.storageRefused = true;
    this._logger.warn(
      `Asset for slot ${assetKey(need.slotId, need.aspect)} was refused by the storage quota; skipping retry and remaining fallbacks (${aiDesignerFailureLog(err)}).`
    );
  }

  private async _generateImageWithTimeout(
    orgId: string,
    need: AssetNeed,
    regenerate = false,
    signal?: AbortSignal,
    userId?: string
  ): Promise<string> {
    const raw = Number(process.env.AI_DESIGNER_ASSET_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 90_000;
    const prompt = this._buildPrompt(need, regenerate);
    // Reference-conditioned generation: a need carrying a source image tries
    // the org's image-to-image default FIRST. Ordinary text-to-image remains a
    // fallback except when the subject requires the reference to survive.
    const sourceUrl = await this._sourceUrlFor(orgId, need);
    if ((need.sourceUrl || need.sourceFileId) && !sourceUrl) {
      throw new ReferenceResolutionError(`The reference image for slot ${assetKey(need.slotId, need.aspect)} could not be resolved.`);
    }
    if (sourceUrl) {
      const attempt = this._linkedAttemptSignal(signal);
      try {
        return await raceWithTimeout(
          this._aiDefaults.imageToImage(orgId, prompt, sourceUrl, {
            signal: attempt.signal,
            userId,
            storeArtifact: false,
            persistJobArtifact: false,
          }),
          timeoutMs,
          {
            signal,
            label: 'Asset image-to-image generation',
            // Abort THIS attempt (not the whole dispatch) so a late provider
            // completion sees an aborted signal and announces the paid
            // artifact instead of silently discarding it.
            onTimeout: attempt.abort,
          }
        );
      } catch (err) {
        throwIfAborted(signal);
        if (need.allowStockFallback === false && !(err instanceof DefaultNotConfiguredError)) throw err;
        this._logger.warn(
          `Image-to-image generation failed for slot ${assetKey(need.slotId, need.aspect)} — falling back to text-to-image: ${aiDesignerFailureLog(err)}`
        );
      } finally {
        attempt.dispose();
      }
    }
    // A fresh attempt signal for the text-to-image call: the i2i attempt may
    // have timed out above, and that must not mark the fallback abandoned.
    const attempt = this._linkedAttemptSignal(signal);
    try {
      return await raceWithTimeout(
        this._aiDefaults.textToImage(orgId, prompt, {
          aspect: need.aspect,
          signal: attempt.signal,
          userId,
          storeArtifact: false,
          persistJobArtifact: false,
        }),
        timeoutMs,
        {
          signal,
          label: 'Asset generation',
          onTimeout: attempt.abort,
        }
      );
    } finally {
      attempt.dispose();
    }
  }

  /**
   * Per-attempt abort signal that follows the dispatch/session signal but can
   * also be aborted by the 90s asset timeout without cancelling sibling assets.
   * The media adapter path ignores signals, so this is how a timed-out
   * generation is marked abandoned for the "paid artifact finished" notice
   * (and how the AI-facade fallback can actually stop its HTTP call).
   */
  private _linkedAttemptSignal(external?: AbortSignal): {
    signal: AbortSignal;
    abort: () => void;
    dispose: () => void;
  } {
    const controller = new AbortController();
    const link = () => controller.abort();
    if (external?.aborted) {
      controller.abort();
    } else {
      external?.addEventListener('abort', link, { once: true });
    }
    return {
      signal: controller.signal,
      abort: () => controller.abort(),
      dispose: () => external?.removeEventListener('abort', link),
    };
  }

  /**
   * Transient vs definitive generation failure, for the single retry: only
   * timeouts, rate limits, 5xx/unavailable and network errors earn the second
   * attempt. Provider errors carry the classification on the typed
   * `ProviderUpstreamError.retryable`; local guards (no configured default,
   * missing capability, budget cap) and 4xx-style rejections are definitive.
   * Unknown errors keep the historical behaviour (retry once) — most of them
   * are provider/network failures that never got typed.
   */
  private _isTransientGenerationError(err: unknown): boolean {
    if (err instanceof ProviderUpstreamError) return err.retryable;
    if (err instanceof HttpException) {
      // A refused import/save is an admission or validation decision, not an
      // upstream hiccup: 402 storage quota, 413 size, 415 type and 422
      // download all fail identically on a second paid roll. Only a
      // server-side 5xx is worth retrying.
      return err.getStatus() >= 500;
    }
    if (
      err instanceof DefaultNotConfiguredError ||
      err instanceof CapabilityNotAvailable ||
      err instanceof BudgetExceeded
    ) {
      return false;
    }
    return true;
  }

  /**
   * The need's conditioning image as a URL the provider can consume: an
   * explicit `sourceUrl` verbatim (already https/data), else the File behind
   * `sourceFileId` resolved the same way the vision critic serves reference
   * bytes to providers — data-URI files and local uploads read + downscaled
   * to an inline JPEG, remote files only when they pass the SSRF allowlist.
   * Fail-soft: any resolution problem returns null and the need generates
   * text-only. Resolved URLs are memoized (bounded) — one reference
   * conditions every need in the dispatch.
   */
  private readonly _sourceImageCache = new Map<string, string>();

  private async _sourceUrlFor(
    orgId: string,
    need: AssetNeed
  ): Promise<string | null> {
    if (need.sourceUrl) {
      return /^https:|^data:image\//i.test(need.sourceUrl)
        ? need.sourceUrl
        : null;
    }
    if (!need.sourceFileId) return null;
    const cached = this._sourceImageCache.get(need.sourceFileId);
    if (cached) return cached;
    try {
      const file = await this._fileService.getFileById(orgId, need.sourceFileId);
      if (!file || !file.path) return null;
      let resolved: string | null = null;
      if (/^data:image\//i.test(file.path)) {
        resolved = await this._downscaleToDataUri(
          Buffer.from(file.path.slice(file.path.indexOf(',') + 1), 'base64')
        );
      } else if (isLocalStorageUrl(file.path)) {
        resolved = await this._downscaleToDataUri(
          await readLocalUpload(file.path)
        );
      } else if (await isSafePublicHttpsUrl(file.path)) {
        resolved = file.path;
      }
      if (resolved) {
        if (this._sourceImageCache.size >= SOURCE_IMAGE_CACHE_MAX) {
          const oldest = this._sourceImageCache.keys().next().value;
          if (oldest !== undefined) this._sourceImageCache.delete(oldest);
        }
        this._sourceImageCache.set(need.sourceFileId, resolved);
      }
      return resolved;
    } catch (err) {
      this._logger.warn(
        `Asset could not attach reference ${need.sourceFileId}: ${aiDesignerFailureLog(err)}`
      );
      return null;
    }
  }

  private async _downscaleToDataUri(buffer: Buffer): Promise<string> {
    const small = await sharp(buffer)
      .resize({
        width: SOURCE_IMAGE_MAX_EDGE,
        height: SOURCE_IMAGE_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      // JPEG drops alpha — flatten onto white so a transparent-PNG reference
      // doesn't silhouette onto black.
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: SOURCE_IMAGE_JPEG_QUALITY })
      .toBuffer();
    return `data:image/jpeg;base64,${small.toString('base64')}`;
  }

  // Brief + a short (≤2 sentence) layout suffix for background/hero slots:
  // the aspect's composition framing plus where the copy will sit, so the
  // model leaves that region calm. Non-hero slots get the bare brief. Every
  // generated prompt gets the no-baked-in-text suffix (stock searches don't —
  // they query by brief, not generate); regenerations append the harder
  // negative on top.
  private _buildPrompt(need: AssetNeed, regenerate = false): string {
    const noText = regenerate
      ? `${NO_BAKED_IN_TEXT_SUFFIX} ${REGENERATE_NO_TEXT_SUFFIX}`
      : NO_BAKED_IN_TEXT_SUFFIX;
    // Illustration needs steer the SAME generator away from photography —
    // and skip LAYOUT_TEXT_SPACE, whose "full-bleed photographic composition"
    // language is exactly wrong for a graphic element.
    if (need.kind === 'illustration') {
      const parts = [
        need.brief,
        ILLUSTRATION_STYLE_SUFFIX,
        ...(need.aspect ? [ASPECT_COMPOSITION[need.aspect]] : []),
      ];
      return `${parts.join(' ')} ${noText}`;
    }
    if (!need.heroLayout) return `${need.brief} ${noText}`;
    const parts: string[] = [];
    if (need.aspect) parts.push(ASPECT_COMPOSITION[need.aspect]);
    const textSpace = LAYOUT_TEXT_SPACE[need.heroLayout];
    if (textSpace) parts.push(textSpace);
    return parts.length > 0
      ? `${need.brief} ${parts.join(' ')} ${noText}`
      : `${need.brief} ${noText}`;
  }

  /**
   * Resolve an icon need: Iconify search by the brief, first hit's SVG body
   * inlined — the same asset a hand-placed icon from the Designer's icons
   * panel carries, so no file is stored and no upload guard applies.
   */
  private async _resolveIconNeed(
    orgId: string,
    need: AssetNeed
  ): Promise<AssetResult | null> {
    try {
      const response = await this._stockMedia.searchIcons(
        orgId,
        this._sanitizeStockQuery(need.brief)
      );
      const item = (Array.isArray(response.results) ? response.results : [])[0];
      if (!item?.prefix || !item.iconName) return null;
      const resolved = await resolveIconifyIcon(
        `${item.prefix}:${item.iconName}`
      );
      if (!resolved) return null;
      return {
        slotId: need.slotId,
        fileId: '',
        path: '',
        type: 'icon',
        iconBody: resolved.body,
        ...(resolved.viewBox ? { iconViewBox: resolved.viewBox } : {}),
        source: 'stock',
        aspect: need.aspect,
      };
    } catch {
      return null;
    }
  }

  /**
   * Import a stock result. Free-provider results are fetched directly from the
   * search URL; content-pack results are previews/comps, so mint the licensed
   * download by asset id first and rasterize provider-chosen SVGs server-side.
   */
  private async _importStockResult(
    orgId: string,
    item: { id: string; url: string; source: string; attribution?: Record<string, unknown> },
    capability: 'photos' | 'vectors',
    name: string,
    sessionId?: string
  ) {
    const isContentPack = this._stockMedia.isContentPackSource(item.source);
    if (isContentPack && !item.id) {
      // Fail rather than store the preview: a content pack we cannot address by
      // id cannot yield a licensed asset.
      throw new Error(
        `Content pack item from "${item.source}" is missing its asset id`
      );
    }
    // `attribution` is only present once the provider discloses licensing
    // metadata on the download response (Vecteezy's requires_attribution /
    // required_attribution_url); keep it when present so the saved file carries
    // the credit the license requires. The widened annotation keeps this
    // forward-compatible with the content-pack download contract.
    const minted: {
      url: string;
      attribution?: Record<string, unknown>;
    } | null = isContentPack
      ? await this._stockMedia.importContentPackAsset(
          orgId,
          item.source,
          item.id,
          capability
        )
      : null;

    return this._fileService.importFromUrl(orgId, {
      url: minted ? minted.url : item.url,
      name,
      source: item.source,
      attribution: minted?.attribution
        ? { ...item.attribution, ...minted.attribution }
        : item.attribution,
      aiDesigner: 'asset',
      aiDesignerSessionId: sessionId,
      ...(isContentPack ? { rasterizeSvg: true } : {}),
    });
  }

  /** Stock vector art (Pixabay raster renders), imported like a photo. */
  private async _tryVector(
    orgId: string,
    need: AssetNeed,
    sessionId?: string
  ): Promise<AssetResult | null> {
    try {
      const response = await this._stockMedia.searchVectors(
        orgId,
        this._sanitizeStockQuery(need.brief),
        1,
        need.aspect ? STOCK_ORIENTATION[need.aspect] : undefined
      );
      const item = (Array.isArray(response.results) ? response.results : [])[0];
      if (!item) return null;
      const file = await this._importStockResult(
        orgId,
        item,
        'vectors',
        need.brief.slice(0, 40),
        sessionId
      );
      return await this._toResult(need, file, 'stock', {
        stockId: typeof item.id === 'string' ? item.id : undefined,
      });
    } catch (err) {
      // Quota refusals must reach `_resolveAsset`: swallowing them here made a
      // full meter look like "no vector found" and sent the run on to the next
      // storage-writing fallback.
      if (this._isStorageQuotaRefusal(err)) throw err;
      return null;
    }
  }

  private async _tryStock(
    orgId: string,
    need: AssetNeed,
    regenerate = false,
    sessionId?: string
  ): Promise<AssetResult | null> {
    try {
      const response = await this._stockMedia.searchPhotos(
        orgId,
        this._sanitizeStockQuery(need.brief),
        1,
        need.aspect ? STOCK_ORIENTATION[need.aspect] : undefined
      );
      const results = Array.isArray(response.results) ? response.results : [];
      // The stock search is deterministic AND Redis-cached for 60s, so a
      // regeneration that re-ran it verbatim returned the SAME photo under a
      // fresh fileId and reported a successful swap. Drop the previous pick
      // (or, when the caller recorded none, the first hit — that IS the
      // repeat); running out of candidates degrades honestly instead.
      const candidates = regenerate
        ? need.excludeStockId
          ? results.filter((item) => item.id !== need.excludeStockId)
          : results.slice(1)
        : results;
      const item = candidates[0];
      if (!item) {
        return null;
      }

      const file = await this._importStockResult(
        orgId,
        item,
        'photos',
        need.brief.slice(0, 40),
        sessionId
      );

      return await this._toResult(need, file, 'stock', {
        focalPoint: this._stockFocalPoint(item),
        stockId: typeof item.id === 'string' ? item.id : undefined,
      });
    } catch (err) {
      // See `_tryVector`: a quota refusal is the meter, not "no stock found".
      if (this._isStorageQuotaRefusal(err)) throw err;
      return null;
    }
  }

  /**
   * Strip brand/logo/trademark words from a STOCK query. Generated prompts
   * carry an explicit no-branding negative; a search API has no such lever, so
   * the query itself must not ask for a mark. Pure and conservative — an
   * all-brand-token brief keeps its original text rather than searching for
   * nothing.
   */
  private _sanitizeStockQuery(brief: string): string {
    const kept = brief
      .split(/\s+/)
      .filter((word) => {
        const bare = word.toLowerCase().replace(/[^a-z]/g, '');
        return bare.length === 0 || !STOCK_BRAND_TOKENS.has(bare);
      })
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Search engines match noun phrases, not art direction: a full prose
    // brief ("Bright midday backyard swimming pool with crystal-clear
    // turquoise water and visible surface ripples, clean tile…") returned
    // ZERO stock hits live, and the plan's entire imagery fell to a gradient.
    // Query with the first clause, minus photography-filler and connective
    // words (they only narrow the match), capped to eight terms — mood and
    // setting words SURVIVE; the sentence around them does not.
    const subject = (kept || brief).split(/[,;:.]/)[0] ?? '';
    const shortened = subject
      .split(/\s+/)
      .filter(
        (word) =>
          !AiDesignerAssetService.STOCK_QUERY_FILLER.has(
            word.toLowerCase().replace(/[^a-z-]/g, '')
          )
      )
      .slice(0, 8)
      .join(' ')
      .trim();
    return shortened || kept || brief;
  }

  /** Words that narrow a stock search without describing the subject. */
  private static readonly STOCK_QUERY_FILLER = new Set([
    'full-bleed',
    'stock',
    'photo',
    'photograph',
    'photographic',
    'photography',
    'picture',
    'image',
    'shot',
    'scene',
    'close-up',
    'high-quality',
    'a',
    'an',
    'the',
    'of',
    'with',
    'and',
    'for',
    'over',
    'on',
    'in',
    'at',
    'to',
  ]);

  // Stock providers don't currently return a focal point; pass one through if
  // a provider ever does — the composer defaults to center otherwise.
  private _stockFocalPoint(item: unknown): { x: number; y: number } | undefined {
    const fp = (item as { focalPoint?: { x?: unknown; y?: unknown } })?.focalPoint;
    if (typeof fp?.x === 'number' && typeof fp?.y === 'number') {
      return { x: fp.x, y: fp.y };
    }
    return undefined;
  }

  private async _importDataUrl(
    orgId: string,
    dataUrl: string,
    brief: string,
    sessionId?: string
  ): Promise<{ id: string; path: string } | null> {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) return null;

    const mime = match[1] || 'image/png';
    if (!ALLOWED_DATA_URL_MIME_TYPES.has(mime)) return null;
    // Reject before decoding: base64 expands ~4/3, so a payload string longer
    // than this cannot decode under the byte cap.
    if (match[2].length > (MAX_DATA_URL_MEDIA_BYTES / 3) * 4) return null;
    try {
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > MAX_DATA_URL_MEDIA_BYTES) return null;
      const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
      // Quota-check the real bytes BEFORE writing, like every other buffer
      // path: the row save below re-checks with the same count, so an
      // over-quota asset is never written and cannot leave an untracked
      // object behind when the check would have refused it.
      await this._storageService.assertWithinQuota(orgId, buffer.length);
      const path = await adapter.writeBuffer(buffer, mime);
      let file;
      try {
        file = await this._fileService.saveGeneratedMedia(orgId, {
          name: brief.slice(0, 40) || 'ai-asset',
          path,
          type: mime,
          folderId: null,
          fileSize: buffer.length,
          metadata: this._assetStamp(sessionId),
        });
      } catch (err) {
        // The object already exists; a failed row save must not orphan it.
        await adapter.removeFile(path).catch(() => undefined);
        throw err;
      }
      return { id: file.id, path: file.path };
    } catch (err) {
      // Data-URL imports write through `saveGeneratedMedia`, whose hosted-quota
      // check can refuse after a write; surface it so the chain stops instead
      // of paying for a stock/gradient attempt that meets the same meter.
      if (this._isStorageQuotaRefusal(err)) throw err;
      return null;
    }
  }

  private async _fallbackGradient(
    orgId: string,
    need: AssetNeed,
    sessionId?: string
  ): Promise<AssetResult | null> {
    try {
      const { width, height } = FALLBACK_GRADIENT_SIZE[need.aspect ?? 'square'];
      const svg = this._buildFallbackSvg(need.brief, width, height);
      const buffer = await sharp(Buffer.from(svg))
        .resize(width, height, { fit: 'fill' })
        .png()
        .toBuffer();

      const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
      // Same pre-write quota gate as the data-URL import: check the gradient
      // bytes before they reach storage, so an over-quota fallback is refused
      // instead of written and orphaned.
      await this._storageService.assertWithinQuota(orgId, buffer.length);
      const path = await adapter.writeBuffer(buffer, 'image/png');
      let file;
      try {
        file = await this._fileService.saveGeneratedMedia(orgId, {
          name: `${need.brief.slice(0, 40)}-fallback`,
          path,
          type: 'image/png',
          folderId: null,
          fileSize: buffer.length,
          metadata: this._assetStamp(sessionId),
        });
      } catch (err) {
        // The object already exists; a failed row save must not orphan it.
        await adapter.removeFile(path).catch(() => undefined);
        throw err;
      }

      return await this._toResult(need, file, 'gradient');
    } catch (err) {
      // A refused gradient write is the same full meter: let `_resolveAsset`
      // report it as storage, not as a broken gradient generator.
      if (this._isStorageQuotaRefusal(err)) throw err;
      // The last-resort fallback failed: the slot gets NOTHING. This is an
      // error-level event (sharp/storage broken), not routine degradation —
      // the conductor surfaces the missing asset to the user via its
      // missing-asset note.
      this._logger.error(
        `Gradient fallback failed for slot ${assetKey(need.slotId, need.aspect)} (${aiDesignerFailureLog(err)})`,
        AiDesignerAssetService.name
      );
      return null;
    }
  }

  private _buildFallbackSvg(brief: string, width: number, height: number): string {
    const { from, to } = this._colorsFromBrief(brief);
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${from}"/>
      <stop offset="100%" stop-color="${to}"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#g)"/>
</svg>`;
  }

  private _colorsFromBrief(brief: string): { from: string; to: string } {
    const lower = brief.toLowerCase();
    if (lower.includes('blue') || lower.includes('professional')) {
      return { from: '#2B5CD3', to: '#d4e0f0' };
    }
    if (lower.includes('warm') || lower.includes('sunset')) {
      return { from: '#f59e0b', to: '#ef4444' };
    }
    if (lower.includes('dark') || lower.includes('night')) {
      return { from: '#111827', to: '#374151' };
    }
    return { from: '#e5e7eb', to: '#9ca3af' };
  }

  /**
   * The intermediate stamp written to every File row this agent mints: hides
   * the row from the default library listing and lets session teardown
   * (`FileService.purgeAiDesignerSessionFiles`) find and delete the ones no
   * delivered design ended up referencing.
   */
  private _assetStamp(sessionId?: string): Record<string, unknown> {
    return { aiDesigner: 'asset', ...(sessionId ? { sessionId } : {}) };
  }

  private async _toResult(
    need: AssetNeed,
    file: { id: string; path: string },
    source: AssetResult['source'],
    opts: {
      focalPoint?: { x: number; y: number };
      stockId?: string;
    } = {}
  ): Promise<AssetResult> {
    const analysis = await this._analyzeImage(file.path);
    return {
      slotId: need.slotId,
      fileId: file.id,
      path: file.path,
      type: 'image',
      source,
      aspect: need.aspect,
      focalPoint: opts.focalPoint,
      stockId: opts.stockId,
      // Only a GENERATED asset was actually told where to put its subject.
      heroLayout: source === 'generate' ? need.heroLayout : undefined,
      ...analysis,
    };
  }

  /**
   * Intrinsic size of a freshly resolved asset, read from local storage.
   *
   * It used to ALSO run sharp's `attention` strategy and store the result as
   * the asset's `subjectPoint`. That signal is a saliency heuristic, not a
   * subject detector, and it was wrong in the field: on two live assets it
   * reported centroids of 0.0625 and 0.281 where the true subject centroids
   * were 0.398 and 0.520 (both locking onto the product's drop shadow), and
   * one output cropped away 45% of a product that plain centring kept whole.
   * The probe is gone: the crop now defaults to CENTRE, and the composer
   * escalates to the real VLM detector only for crops that actually risk
   * losing the subject (`applySubjectFocalPoints`).
   *
   * The size is still needed — `subjectPointToFocalPoint` cannot convert a
   * centroid without the source geometry.
   *
   * Fail-soft by construction: a non-local path, an unreadable file or any
   * sharp error returns `{}` and never blocks asset resolution.
   */
  private async _analyzeImage(filePath: string): Promise<{
    naturalWidth?: number;
    naturalHeight?: number;
  }> {
    try {
      if (!isLocalStorageUrl(filePath)) return {};
      const buffer = await readLocalUpload(filePath);
      const meta = await sharp(buffer).metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      if (width < 2 || height < 2) return {};
      return { naturalWidth: width, naturalHeight: height };
    } catch (err) {
      this._logger.warn(
        `Asset size analysis skipped for ${filePath} (${aiDesignerFailureLog(err)})`
      );
      return {};
    }
  }
}
