import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { AIMediaJob } from '@prisma/client';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { MediaJobLifecycleService, UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';
import { redactUrlForTelemetry } from '@postmill-ai/nestjs-libraries/utils/url-redaction';
import { redactError } from '@postmill-ai/provider-kernel';
import {
  heyGenHeaders,
  heyGenVideoOutput,
  listHeyGenAvatarLooks,
  listHeyGenVoices,
  submitHeyGenTts,
} from '@postmill-ai/provider-heygen/v1';

const BASE = 'https://api.heygen.com';

// The avatar catalog is tied to the account (API key), not tenant content, and
// changes rarely — cache per-org for an hour to keep the picker snappy.
const CATALOG_TTL_SECONDS = 60 * 60;

// Default render size (16:9). The Studio sends an explicit dimension per generate.
const DEFAULT_DIMENSION = { width: 1280, height: 720 };

// A failed spend-log write must not immediately free the admission lease: keep
// a bounded retry for transient ledger errors, then leave the lease in place as
// a backstop so the org cannot over-admit before it expires (KAN-2360).
const SPEND_RECORD_ATTEMPTS = 3;

export interface HeyGenScene {
  avatarId?: string;
  voiceId: string;
  inputText: string;
  speed?: number;
  background?: { type: 'color' | 'image' | 'video'; color?: string; fileId?: string };
}

export interface CreateAvatarVideoParams {
  scenes: HeyGenScene[];
  dimension?: { width: number; height: number };
  title?: string;
  folderId?: string | null;
}

interface HeyGenGenerateResponse {
  data?: { video_id?: string };
  error?: { message?: string } | string | null;
}

// Paid HeyGen operations share the media facade's per-operation estimates.
type HeyGenPaidOperation = 'avatar' | 'audio' | 'video';

interface HeyGenBudgetAdmission {
  costUsd: number;
  reservationId?: string;
  // Set when the provider accepted the paid run but its spend-log row could
  // not be written; the finally blocks then leave the reservation lease alone.
  preserveReservation?: boolean;
}

@Injectable()
export class HeyGenService {
  private readonly _logger = new Logger(HeyGenService.name);

  constructor(
    private readonly _orgMediaProviderSettings: OrgMediaProviderSettingsService,
    private readonly _lifecycle: MediaJobLifecycleService,
    private readonly _aiSettings: AiSettingsService,
    private readonly _storage: StorageService,
    private readonly _fileService: FileService,
    private readonly _budget: BudgetService,
  ) {}

  // ── Budget ──

  // HeyGen is a paid media provider (avatar video, talking photo, voiceover and
  // translation), so the org-wide AI ceiling applies before the paid job/provider
  // call — the same contract as the classic /media/* facade and the descriptor
  // studios (KAN-1635). Reserve the per-operation estimate at admission so
  // concurrent runs cannot overshoot the cap; settle it when the accepted run is
  // charged.
  private async _admitPaidRun(
    orgId: string,
    operation: HeyGenPaidOperation,
  ): Promise<HeyGenBudgetAdmission> {
    const costUsd = OPERATION_COST_USD[operation];
    const check = await this._budget.checkBudget('media', orgId, 'heygen', {
      reservationUsd: costUsd,
    });
    if (!check.allowed) {
      throw new BudgetExceeded(check.reason || 'Budget exceeded', 'media', orgId);
    }
    return { costUsd, reservationId: check.reservationId };
  }

  // Charge one accepted HeyGen run. The deterministic, job-keyed id is the
  // reversal lookup key MediaJobLifecycleService.failJob uses when the accepted
  // job later fails or times out, so an accepted-then-failed run nets to zero.
  // Write AIMediaJob.costUsd only after the charge row exists (KAN-1549).
  // Returns whether the spend row was recorded so callers can keep the
  // reservation lease as a backstop when it was not (KAN-2360).
  private async _chargeRun(params: {
    orgId: string;
    userId?: string;
    jobId: string;
    costUsd: number;
    reservationId?: string;
  }): Promise<boolean> {
    let recorded = false;
    for (let attempt = 1; attempt <= SPEND_RECORD_ATTEMPTS; attempt++) {
      try {
        await this._budget.recordSpend({
          id: `media-charge-${params.jobId}`,
          scope: 'media',
          organizationId: params.orgId,
          userId: params.userId || undefined,
          provider: 'heygen',
          model: 'heygen',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: params.costUsd,
          reservationId: params.reservationId,
        });
        recorded = true;
        break;
      } catch (err) {
        // The deterministic charge row already exists (e.g. an earlier attempt
        // committed before returning an error): the spend is recorded.
        if ((err as { code?: string })?.code === 'P2002') {
          recorded = true;
          break;
        }
        this._logger.warn(
          `HeyGen spend recording failed for org ${params.orgId} (attempt ${attempt}/${SPEND_RECORD_ATTEMPTS}): ${(err as Error)?.message}`,
        );
      }
    }
    if (!recorded) return false;

    try {
      await this._aiSettings.updateMediaJob(params.orgId, params.jobId, {
        costUsd: params.costUsd,
      });
    } catch (err) {
      this._logger.warn(
        `HeyGen job cost write failed (non-fatal) job=${params.jobId}: ${(err as Error)?.message}`,
      );
    }
    return true;
  }

  private async _releaseReservation(admission: HeyGenBudgetAdmission): Promise<void> {
    if (admission.reservationId && !admission.preserveReservation) {
      await this._budget.releaseReservation(admission.reservationId);
    }
  }

  // ── Credentials ──

  private async _getConfig(orgId: string): Promise<{ key: string; version: string }> {
    const config = await this._orgMediaProviderSettings.getConfigForProvider(orgId, 'heygen');
    const key = config?.credentials?.apiKey || config?.credentials?.key || config?.credentials?.token;
    if (!key) {
      throw new ForbiddenException('HeyGen is not configured. Add an API key in Settings → Media.');
    }
    return { key, version: config?.version ?? 'v1' };
  }

  private async _getApiKey(orgId: string): Promise<string> {
    return (await this._getConfig(orgId)).key;
  }

  private _headers(apiKey: string): Record<string, string> {
    return heyGenHeaders(apiKey);
  }

  async getStatus(orgId: string): Promise<{ configured: boolean }> {
    const config = await this._orgMediaProviderSettings.getConfigForProvider(orgId, 'heygen');
    const key = config?.credentials?.apiKey || config?.credentials?.key || config?.credentials?.token;
    return { configured: !!key };
  }

  // ── Catalogs ──

  async listAvatars(orgId: string) {
    const cacheKey = `heygen:v3:avatars:${orgId}`;
    const cached = await ioRedis.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const apiKey = await this._getApiKey(orgId);
    const looks = await listHeyGenAvatarLooks((url, init) => safeFetch(String(url), init), { apiKey });
    const result = {
      avatars: looks.map((look) => ({
        avatarId: look.id,
        name: look.name,
        gender: look.gender,
        previewImageUrl: look.previewImageUrl,
      })),
      talkingPhotos: [],
    };

    await ioRedis.set(cacheKey, JSON.stringify(result), 'EX', CATALOG_TTL_SECONDS);
    return result;
  }

  async listVoices(orgId: string) {
    // v3 preview URLs can expire, so do not serve them from the one-hour catalog cache.
    const apiKey = await this._getApiKey(orgId);
    const voices = await listHeyGenVoices((url, init) => safeFetch(String(url), init), { apiKey });
    const result = {
      voices: voices.map((voice) => ({
        voiceId: voice.id,
        name: voice.name,
        language: voice.language,
        gender: voice.gender,
        previewAudio: voice.previewUrl,
        supportPause: false,
        emotionSupport: false,
      })),
    };

    return result;
  }

  // ── Storyboard avatar video ──

  async createAvatarVideo(
    orgId: string,
    userId: string,
    params: CreateAvatarVideoParams,
  ): Promise<{ jobId: string }> {
    if (!params.scenes?.length) {
      throw new ForbiddenException('At least one scene is required');
    }

    const admission = await this._admitPaidRun(orgId, 'avatar');
    try {
      const scenes = await Promise.all(
        params.scenes.map(async (scene) => ({
          type: 'avatar_video',
          input: await this._buildVideoInput(orgId, scene),
        })),
      );
      return await this._createVideoJob(orgId, userId, {
        folderId: params.folderId,
        inputJson: JSON.stringify({ scenes: params.scenes, dimension: params.dimension, title: params.title }),
      }, {
        type: 'studio',
        scenes,
        ...heyGenVideoOutput(params.dimension || DEFAULT_DIMENSION),
        ...(params.title ? { title: params.title } : {}),
      }, admission);
    } finally {
      await this._releaseReservation(admission);
    }
  }

  private async _createVideoJob(
    orgId: string,
    userId: string,
    params: { folderId?: string | null; inputJson: string },
    payload: Record<string, unknown>,
    admission: HeyGenBudgetAdmission,
  ): Promise<{ jobId: string }> {
    const { key: apiKey, version } = await this._getConfig(orgId);
    // Create the ledger row first so the completion webhook can be addressed to it.
    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      userId: userId || undefined,
      provider: 'heygen',
      operation: 'avatar',
      model: 'heygen',
      version,
      folderId: params.folderId,
      inputJson: params.inputJson,
    });

    const webhook = this._lifecycle.webhookUrlFor(job.id, orgId);

    try {
      const res = await safeFetch(`${BASE}/v3/videos`, {
        method: 'POST',
        headers: this._headers(apiKey),
        body: JSON.stringify({
          ...payload,
          ...(webhook ? { callback_url: webhook, callback_id: job.id } : {}),
        }),
      });

      if (!res.ok) throw new Error(`HeyGen video generation failed: ${redactError(await res.text())}`);
      const body = (await res.json()) as HeyGenGenerateResponse;
      const videoId = body.data?.video_id;
      if (!videoId) {
        const msg = typeof body.error === 'string' ? body.error : body.error?.message;
        throw new Error(msg || 'HeyGen returned no video id');
      }

      // The provider accepted the run — only now charge. A later failure or
      // timeout reverses this charge through the lifecycle's job-keyed refund.
      const charged = await this._chargeRun({
        orgId,
        userId,
        jobId: job.id,
        costUsd: admission.costUsd,
        reservationId: admission.reservationId,
      });
      if (!charged) admission.preserveReservation = true;
      await this._lifecycle.attachProviderJob(job.id, `video:${videoId}`, orgId);
      return { jobId: job.id };
    } catch (err) {
      await this._lifecycle.failJob(job, (err as Error).message, { notify: false });
      throw err;
    }
  }

  // ── Talking Photo ──

  async createTalkingPhotoVideo(
    orgId: string,
    userId: string,
    params: { fileId: string; voiceId: string; inputText: string; dimension?: { width: number; height: number }; title?: string; folderId?: string | null },
  ): Promise<{ jobId: string }> {
    // Admit before the talking-photo asset upload, which is itself a HeyGen
    // provider call, so a capped org never uploads an asset for a refused run.
    const admission = await this._admitPaidRun(orgId, 'avatar');
    try {
      const assetId = await this._uploadTalkingPhoto(orgId, params.fileId);
      return await this._createVideoJob(orgId, userId, {
        folderId: params.folderId,
        inputJson: JSON.stringify({ ...params, assetId }),
      }, {
        type: 'image',
        image: { type: 'asset_id', asset_id: assetId },
        script: params.inputText,
        voice_id: params.voiceId,
        ...heyGenVideoOutput(params.dimension || DEFAULT_DIMENSION),
        ...(params.title ? { title: params.title } : {}),
      }, admission);
    } finally {
      await this._releaseReservation(admission);
    }
  }

  private async _uploadTalkingPhoto(orgId: string, fileId: string): Promise<string> {
    const apiKey = await this._getApiKey(orgId);
    const { buffer, mime } = await this._readFileBytes(orgId, fileId);
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      throw new ForbiddenException('HeyGen Talking Photo supports PNG and JPEG images; convert the portrait before uploading');
    }
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `talking-photo.${mime.split('/')[1] || 'jpeg'}`);

    const res = await safeFetch(`${BASE}/v3/assets`, {
      method: 'POST',
      headers: { accept: 'application/json', 'x-api-key': apiKey },
      body: form,
    });
    if (!res.ok) throw new ForbiddenException(`HeyGen talking-photo upload failed (${res.status}): ${redactError(await res.text())}`);
    const body = (await res.json()) as { data?: { asset_id?: string } };
    const id = body.data?.asset_id;
    if (!id) throw new ForbiddenException('HeyGen returned no asset_id');
    return id;
  }

  // ── Voiceover (text-to-speech) ──

  async textToSpeech(
    orgId: string,
    userId: string,
    params: { voiceId: string; text: string; folderId?: string | null },
  ): Promise<{ jobId: string }> {
    const admission = await this._admitPaidRun(orgId, 'audio');
    try {
      const { key: apiKey, version } = await this._getConfig(orgId);

      const job = await this._lifecycle.createPendingJob({
        organizationId: orgId,
        userId: userId || undefined,
        provider: 'heygen',
        operation: 'audio',
        model: 'heygen',
        version,
        folderId: params.folderId,
        inputJson: JSON.stringify({ voiceId: params.voiceId, text: params.text }),
      });

      // Once HeyGen returns audio the provider has done the work; a later local
      // storage failure must keep the charge.
      let accepted = false;
      try {
        const speech = await submitHeyGenTts((url, init) => safeFetch(String(url), init), {
          apiKey,
          voiceId: params.voiceId,
          text: params.text,
        });
        accepted = true;
        const charged = await this._chargeRun({
          orgId,
          userId,
          jobId: job.id,
          costUsd: admission.costUsd,
          reservationId: admission.reservationId,
        });
        if (!charged) admission.preserveReservation = true;
        await this._lifecycle.completeJob(
          job,
          speech.artifactUrl,
          { provider: 'heygen', mime: 'audio/mpeg', durationSeconds: speech.durationSeconds },
          params.folderId,
        );
        return { jobId: job.id };
      } catch (err) {
        if (err instanceof UnknownCompletionError) {
          this._logger.warn(
            `HeyGen voiceover job ${job.id} completion state unknown; leaving it for reconciliation: ${err.message}`,
          );
          return { jobId: job.id };
        }
        await this._lifecycle.failJob(job, (err as Error).message, {
          notify: false,
          ...(accepted ? { reverseSpend: false } : {}),
        });
        throw err;
      }
    } finally {
      await this._releaseReservation(admission);
    }
  }

  // ── Video translation ──

  async listTranslateLanguages(orgId: string): Promise<{ languages: string[] }> {
    const cacheKey = `heygen:v3:translate-langs:${orgId}`;
    const cached = await ioRedis.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const apiKey = await this._getApiKey(orgId);
    const res = await safeFetch(`${BASE}/v3/video-translations/languages`, { headers: this._headers(apiKey) });
    if (!res.ok) throw new ForbiddenException(`HeyGen languages request failed (${res.status})`);
    const body = (await res.json()) as { data?: { languages?: string[]; available_on_current_plan?: string[] | null } };
    const result = { languages: body.data?.available_on_current_plan ?? body.data?.languages ?? [] };
    await ioRedis.set(cacheKey, JSON.stringify(result), 'EX', CATALOG_TTL_SECONDS);
    return result;
  }

  // One job per target language. The source must be a URL HeyGen can fetch — fine for
  // public cloud storage; for local storage the resolved URL may be unreachable.
  async translateVideo(
    orgId: string,
    userId: string,
    params: { fileId?: string; url?: string; languages: string[]; folderId?: string | null },
  ): Promise<{ jobs: Array<{ language: string; jobId: string }>; refusedLanguages: string[] }> {
    if (!params.languages?.length) throw new ForbiddenException('Pick at least one language');
    const { key: apiKey, version } = await this._getConfig(orgId);
    const sourceUrl = params.url || (params.fileId ? await this._resolvePublicUrl(orgId, params.fileId) : null);
    if (!sourceUrl) throw new ForbiddenException('A source video is required');

    const jobs: Array<{ language: string; jobId: string }> = [];
    const refusedLanguages: string[] = [];
    for (const [index, language] of params.languages.entries()) {
      let admission: HeyGenBudgetAdmission;
      try {
        admission = await this._admitPaidRun(orgId, 'video');
      } catch (err) {
        // A cap that runs out mid-batch keeps the translations already accepted
        // and reports every remaining language as refused, so the Studio can
        // tell the user exactly what started instead of claiming the whole
        // selection is running. A refusal before anything started surfaces the
        // budget error (429) instead of the generic "all failed" 403.
        if (err instanceof BudgetExceeded && jobs.length > 0) {
          refusedLanguages.push(...params.languages.slice(index));
          break;
        }
        throw err;
      }

      try {
        const job = await this._lifecycle.createPendingJob({
          organizationId: orgId,
          userId: userId || undefined,
          provider: 'heygen',
          operation: 'video',
          model: 'heygen',
          version,
          folderId: params.folderId,
          // Persisted job metadata must not retain URL userinfo, path, query credentials, or fragment.
          inputJson: JSON.stringify({ source: redactUrlForTelemetry(sourceUrl), language }),
        });
        try {
          const webhook = this._lifecycle.webhookUrlFor(job.id, orgId);
          const res = await safeFetch(`${BASE}/v3/video-translations`, {
            method: 'POST',
            headers: this._headers(apiKey),
            body: JSON.stringify({
              video: { type: 'url', url: sourceUrl },
              output_languages: [language],
              title: `translate-${language}`,
              ...(webhook ? { callback_url: webhook, callback_id: job.id } : {}),
            }),
          });
          if (!res.ok) throw new Error(`HeyGen translation failed: ${redactError(await res.text())}`);
          const body = (await res.json()) as { data?: { video_translation_ids?: string[] } };
          const id = body.data?.video_translation_ids?.[0];
          if (!id) throw new Error('HeyGen returned no translation id');
          // Accepted by the provider — charge before returning the job.
          const charged = await this._chargeRun({
            orgId,
            userId,
            jobId: job.id,
            costUsd: admission.costUsd,
            reservationId: admission.reservationId,
          });
          if (!charged) admission.preserveReservation = true;
          await this._lifecycle.attachProviderJob(job.id, `translate:${id}`, orgId);
          jobs.push({ language, jobId: job.id });
        } catch (err) {
          await this._lifecycle.failJob(job, (err as Error).message, { notify: false });
        }
      } finally {
        await this._releaseReservation(admission);
      }
    }
    if (jobs.length === 0) throw new ForbiddenException('All translations failed to start');
    return { jobs, refusedLanguages };
  }

  private async _readFileBytes(orgId: string, fileId: string): Promise<{ buffer: Buffer; mime: string }> {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) throw new ForbiddenException('File not found');
    const { adapter } = await this._storage.resolveAdapterForFile(file, orgId);
    const buffer = await adapter.readFile(file.path);
    const ext = (file.path.split('.').pop() || '').toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext || 'unknown'}`;
    return { buffer, mime };
  }

  private async _buildVideoInput(orgId: string, scene: HeyGenScene): Promise<Record<string, unknown>> {
    if (!scene.avatarId) {
      throw new ForbiddenException('Each scene needs an avatar');
    }
    if (!scene.voiceId) throw new ForbiddenException('Each scene needs a voice');
    if (!scene.inputText?.trim()) throw new ForbiddenException('Each scene needs a script');

    const input: Record<string, unknown> = {
      type: 'avatar',
      avatar_id: scene.avatarId,
      script: scene.inputText,
      voice_id: scene.voiceId,
      ...(scene.speed !== undefined ? { voice_settings: { speed: scene.speed } } : {}),
    };

    const background = await this._buildBackground(orgId, scene.background);
    if (background) input.background = background;

    return input;
  }

  private async _buildBackground(
    orgId: string,
    background?: HeyGenScene['background'],
  ): Promise<Record<string, unknown> | null> {
    if (!background) return null;
    if (background.type === 'color') {
      return background.color ? { type: 'color', color: background.color } : null;
    }
    if (background.fileId) {
      const url = await this._resolvePublicUrl(orgId, background.fileId);
      return { type: background.type, source: { type: 'url', url } };
    }
    return null;
  }

  // Resolve a /files asset to a URL HeyGen can fetch (cloud storage → public URL,
  // local storage → media-directory URL). Mirrors the Replicate runner's resolver.
  private async _resolvePublicUrl(orgId: string, fileId: string): Promise<string> {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) {
      throw new ForbiddenException('File not found');
    }
    if (file.path.startsWith('https://')) return file.path;
    const { adapter } = await this._storage.resolveAdapterForFile(file, orgId);
    return adapter.getFileUrl(file.path);
  }

  // ── Render queue ──

  async listJobs(orgId: string, limit = 30) {
    const jobs = await this._aiSettings.getMediaJobsByProvider(orgId, 'heygen', limit);
    return Promise.all(jobs.map((j) => this._presentJob(orgId, j)));
  }

  // Drive completion by polling so jobs finish even where no public webhook can reach
  // this instance (local dev / private deploys). processJob is a no-op once terminal.
  async getJob(orgId: string, jobId: string) {
    const existing = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!existing || existing.organizationId !== orgId) {
      throw new ForbiddenException('Job not found');
    }
    if (existing.status === 'pending' || existing.status === 'processing') {
      try {
        await this._lifecycle.processJob(jobId);
      } catch {
        // Transient poll failure — leave pending for the next poll/sweep.
      }
    }
    const job = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!job || job.organizationId !== orgId) throw new ForbiddenException('Job not found');
    return this._presentJob(orgId, job);
  }

  private async _presentJob(orgId: string, job: AIMediaJob) {
    // Only the completed (stored) path is a real /files URL; the pending `pending://`
    // ref is internal and must never reach the client. Resolve the File id too so the
    // composer handoff ("Post") can attach it.
    const completed = job.status === 'completed' && job.artifactUrl;
    let fileId: string | null = null;
    if (completed) {
      const file = await this._fileService.getFileByPath(orgId, job.artifactUrl!).catch(() => null);
      fileId = file?.id ?? null;
    }
    return {
      id: job.id,
      operation: job.operation,
      status: job.status,
      artifactUrl: completed ? job.artifactUrl : null,
      fileId,
      error: job.error || null,
      createdAt: job.createdAt,
    };
  }
}
