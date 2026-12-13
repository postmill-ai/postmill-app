import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { AIMediaJob } from '@prisma/client';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { MediaJobLifecycleService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { redactError } from '@postmill-ai/provider-kernel';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';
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

  // KAN-1635: HeyGen runs on the org's key, so the org-wide AI budget applies
  // here exactly as it does to the media facade. Admit before creating the job
  // or touching HeyGen, reserving the per-operation estimate so concurrent runs
  // cannot overshoot the cap. `units` covers a batch (one reservation for N
  // translations, charged once per accepted translation).
  private async _admit(
    orgId: string,
    operation: 'avatar' | 'audio' | 'video',
    units = 1,
  ): Promise<{ costUsd: number; reservationId?: string }> {
    const costUsd = OPERATION_COST_USD[operation];
    const check = await this._budget.checkBudget('media', orgId, 'heygen', {
      reservationUsd: costUsd * Math.max(1, units),
    });
    if (!check.allowed) {
      throw new BudgetExceeded(check.reason || 'Budget exceeded', 'media', orgId);
    }
    return { costUsd, reservationId: check.reservationId };
  }

  // Charge one accepted HeyGen run. The deterministic, job-keyed id is also the
  // reversal lookup key used by MediaJobLifecycleService when the job later
  // fails or times out; AIMediaJob.costUsd is written only after the charge row
  // exists so a ledger failure cannot be reversed into free headroom.
  private async _charge(
    orgId: string,
    userId: string,
    jobId: string,
    costUsd: number,
    reservationId?: string,
  ): Promise<void> {
    try {
      await this._budget.recordSpend({
        id: `media-charge-${jobId}`,
        scope: 'media',
        organizationId: orgId,
        userId: userId || undefined,
        provider: 'heygen',
        model: 'heygen',
        inputTokens: 0,
        outputTokens: 0,
        costUsd,
        reservationId,
      });
      await this._aiSettings.updateMediaJob(orgId, jobId, { costUsd });
    } catch (err) {
      this._logger.warn(
        `HeyGen spend recording failed for org ${orgId}: ${(err as Error)?.message}`,
      );
    }
  }

  private async _release(reservationId?: string): Promise<void> {
    if (reservationId) await this._budget.releaseReservation(reservationId);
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

    const scenes = await Promise.all(
      params.scenes.map(async (scene) => ({
        type: 'avatar_video',
        input: await this._buildVideoInput(orgId, scene),
      })),
    );
    return this._createVideoJob(orgId, userId, {
      folderId: params.folderId,
      inputJson: JSON.stringify({ scenes: params.scenes, dimension: params.dimension, title: params.title }),
    }, {
      type: 'studio',
      scenes,
      ...heyGenVideoOutput(params.dimension || DEFAULT_DIMENSION),
      ...(params.title ? { title: params.title } : {}),
    });
  }

  private async _createVideoJob(
    orgId: string,
    userId: string,
    params: { folderId?: string | null; inputJson: string },
    payload: Record<string, unknown>,
  ): Promise<{ jobId: string }> {
    const { key: apiKey, version } = await this._getConfig(orgId);
    const { costUsd, reservationId } = await this._admit(orgId, 'avatar');
    try {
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

        await this._lifecycle.attachProviderJob(job.id, `video:${videoId}`, orgId);
        // Charge only once HeyGen accepted the job and it is tracked. A rejected
        // submission stays uncharged; a later failure is reversed by the
        // lifecycle via the job-keyed charge row.
        await this._charge(orgId, userId, job.id, costUsd, reservationId);
        return { jobId: job.id };
      } catch (err) {
        await this._lifecycle.failJob(job, (err as Error).message, { notify: false });
        throw err;
      }
    } finally {
      await this._release(reservationId);
    }
  }

  // ── Talking Photo ──

  async createTalkingPhotoVideo(
    orgId: string,
    userId: string,
    params: { fileId: string; voiceId: string; inputText: string; dimension?: { width: number; height: number }; title?: string; folderId?: string | null },
  ): Promise<{ jobId: string }> {
    const assetId = await this._uploadTalkingPhoto(orgId, params.fileId);
    return this._createVideoJob(orgId, userId, {
      folderId: params.folderId,
      inputJson: JSON.stringify({ ...params, assetId }),
    }, {
      type: 'image',
      image: { type: 'asset_id', asset_id: assetId },
      script: params.inputText,
      voice_id: params.voiceId,
      ...heyGenVideoOutput(params.dimension || DEFAULT_DIMENSION),
      ...(params.title ? { title: params.title } : {}),
    });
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
    const { key: apiKey, version } = await this._getConfig(orgId);
    const { costUsd, reservationId } = await this._admit(orgId, 'audio');
    let accepted = false;

    try {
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

      try {
        const speech = await submitHeyGenTts((url, init) => safeFetch(String(url), init), {
          apiKey,
          voiceId: params.voiceId,
          text: params.text,
        });
        // The provider did the work — charge before local storage. A storage
        // failure keeps the charge, matching the lifecycle's other media paths.
        accepted = true;
        await this._charge(orgId, userId, job.id, costUsd, reservationId);
        await this._lifecycle.completeJob(
          job,
          speech.artifactUrl,
          { provider: 'heygen', mime: 'audio/mpeg', durationSeconds: speech.durationSeconds },
          params.folderId,
        );
        return { jobId: job.id };
      } catch (err) {
        await this._lifecycle.failJob(job, (err as Error).message, {
          notify: false,
          ...(accepted ? { reverseSpend: false } : {}),
        });
        throw err;
      }
    } finally {
      await this._release(reservationId);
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
  ): Promise<{ jobs: Array<{ language: string; jobId: string }> }> {
    if (!params.languages?.length) throw new ForbiddenException('Pick at least one language');
    const { key: apiKey, version } = await this._getConfig(orgId);
    const sourceUrl = params.url || (params.fileId ? await this._resolvePublicUrl(orgId, params.fileId) : null);
    if (!sourceUrl) throw new ForbiddenException('A source video is required');

    // One paid run per target language: reserve the whole batch up front, charge
    // each accepted translation, and release whatever the batch did not use.
    const { costUsd, reservationId } = await this._admit(orgId, 'video', params.languages.length);
    try {
      const jobs: Array<{ language: string; jobId: string }> = [];
      for (const language of params.languages) {
        const job = await this._lifecycle.createPendingJob({
          organizationId: orgId,
          userId: userId || undefined,
          provider: 'heygen',
          operation: 'video',
          model: 'heygen',
          version,
          folderId: params.folderId,
          inputJson: JSON.stringify({ source: sourceUrl, language }),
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
          await this._lifecycle.attachProviderJob(job.id, `translate:${id}`, orgId);
          await this._charge(orgId, userId, job.id, costUsd, reservationId);
          jobs.push({ language, jobId: job.id });
        } catch (err) {
          await this._lifecycle.failJob(job, (err as Error).message, { notify: false });
        }
      }
      if (jobs.length === 0) throw new ForbiddenException('All translations failed to start');
      return { jobs };
    } finally {
      await this._release(reservationId);
    }
  }

  private async _readFileBytes(orgId: string, fileId: string): Promise<{ buffer: Buffer; mime: string }> {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) throw new ForbiddenException('File not found');
    const adapter = file.folderId
      ? await this._storage.resolveAdapterForFolder(file.folderId, orgId)
      : await this._storage.getLocalAdapterForOrg(orgId, true);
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
    const adapter = file.folderId
      ? await this._storage.resolveAdapterForFolder(file.folderId, orgId)
      : await this._storage.getLocalAdapterForOrg(orgId, true);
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
