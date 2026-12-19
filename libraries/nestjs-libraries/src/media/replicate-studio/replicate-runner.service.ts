import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { upstreamErrorFromResponse } from '@postmill-ai/provider-kernel';
import { ReplicateCatalogService } from './replicate-catalog.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { MediaJobLifecycleService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { estimateBillableCost } from './replicate-cost';
import { isWarm, MODEL_ALLOWLIST } from './replicate-catalog.allowlist';
import { VideoRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import { renderWorkDir } from '@postmill-ai/nestjs-libraries/media/design-render/render-job-spec';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { presentMediaMetadata } from '@postmill-ai/nestjs-libraries/media/video-artifact';
import { redactErrorForTelemetry } from '@postmill-ai/helpers/utils/url-redaction';

const BASE = 'https://api.replicate.com/v1';

// Bounded retry for transient spend-ledger failures. If every attempt fails,
// the admission lease is kept as a backstop instead of being released (KAN-2360).
const SPEND_RECORD_ATTEMPTS = 3;

// Bounded retry for persisting a provider reference after Replicate has
// already accepted (and may bill for) the prediction. Retries are idempotent:
// attach rewrites the same pending:// ref, and sync create reuses the same
// pre-generated job id (P2002 means the earlier attempt committed).
const PROVIDER_REFERENCE_PERSIST_ATTEMPTS = 3;

// Same attribution the provider adapter uses (media.adapter.ts), so a
// create-time 422 reaches the user verbatim through ProviderExceptionFilter
// instead of a masked 500 "Replicate run failed".
const UPSTREAM_CTX = {
  domain: 'media',
  providerId: 'replicate',
  providerName: 'Replicate',
} as const;

interface ReplicatePrediction {
  id?: string;
  status?: string;
  output?: string | string[] | Record<string, unknown> | null;
  error?: string;
}

export interface RunSyncResult {
  status: 'succeeded' | 'pending' | 'error';
  kind: 'image' | 'text';
  urls?: string[];
  text?: string;
  segments?: Array<{ text: string; start?: number; end?: number }>;
  jobId?: string;
  error?: string;
}

export interface RunAsyncResult {
  jobId: string;
}

export interface GetJobResult {
  status: string;
  result: {
    kind: 'image' | 'video' | 'audio' | 'text';
    urls: string[];
    // Polled STT jobs return the transcript inline so the studio can render
    // text results without a second round trip (KAN-2579).
    text?: string;
    segments?: Array<{ text: string; start?: number; end?: number }>;
    fileId: string | null;
    fileType: string | null;
    metadata: ReturnType<typeof presentMediaMetadata>;
  } | null;
  // The real failure reason when status is 'failed' — the compact embeds
  // surface this instead of a generic "Generation failed".
  error: string | null;
  // Stable machine-readable marker for a completed STT job whose transcript
  // file is missing/unreadable, so clients can render localized copy instead
  // of the English fallback in `error` (KAN-2579 review).
  errorCode?: 'transcript_unavailable';
}

@Injectable()
export class ReplicateRunnerService {
  private readonly _logger = new Logger(ReplicateRunnerService.name);

  // 1.5: flat set of every allowlisted "owner/name" model id. The catalog UI
  // only lists these, but `runSync`/`runAsync` took `body.modelId` straight to
  // Replicate — letting any `media:create` user run an arbitrary (billable)
  // model on the org's key. Enforce the allowlist at the runner boundary.
  private static readonly _allowedModels = new Set<string>(
    Object.values(MODEL_ALLOWLIST).flat()
  );

  private _assertModelAllowed(modelId: string): void {
    if (!ReplicateRunnerService._allowedModels.has(modelId)) {
      throw new BadRequestException(`Model "${modelId}" is not allowed`);
    }
  }

  private static readonly _DURATION_CHOICES: Record<string, number[]> = {
    'google/veo-3.1': [4, 6, 8],
    'bytedance/seedance-1-pro': [5, 10],
    'kwaivgi/kling-v2.5-turbo-pro': [5, 10],
  };

  private static _hasInputValue(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return false;
    if (typeof value === 'object' && !Array.isArray(value)) {
      const file = value as Record<string, unknown>;
      return Boolean(file.fileId || file.url);
    }
    return true;
  }

  private _validateModelInput(modelId: string, input: Record<string, unknown>): void {
    const duration = input.duration;
    const durationProvided = duration !== undefined && duration !== null && duration !== '';
    if (modelId === 'minimax/video-01' && durationProvided) {
      throw new BadRequestException(
        'Video-01 has a fixed duration of approximately 6 seconds; remove the duration input',
      );
    }

    const choices = ReplicateRunnerService._DURATION_CHOICES[modelId];
    if (choices && durationProvided) {
      const seconds = Number(duration);
      if (!Number.isInteger(seconds) || !choices.includes(seconds)) {
        throw new BadRequestException(
          `${modelId} duration must be ${choices.join(' or ')} seconds; update the media default or selected duration`,
        );
      }
    }

    if (modelId !== 'google/veo-3.1') return;
    const references = input.reference_images;
    if (references === undefined || references === null) return;
    if (!Array.isArray(references)) {
      throw new BadRequestException('Veo reference_images must be an array of 1–3 images');
    }
    if (references.length === 0) return;
    if (references.length > 3) {
      throw new BadRequestException('Veo accepts between 1 and 3 subject/style reference images');
    }
    if (input.aspect_ratio !== '16:9') {
      throw new BadRequestException('Veo subject/style references require a 16:9 aspect ratio');
    }
    if (Number(input.duration) !== 8) {
      throw new BadRequestException('Veo subject/style references require an 8-second duration');
    }
    if (ReplicateRunnerService._hasInputValue(input.last_frame)) {
      throw new BadRequestException(
        'Veo last-frame transitions cannot be combined with subject/style references',
      );
    }
  }

  private _validateResolvedInput(
    modelId: string,
    input: Record<string, unknown>,
  ): Record<string, unknown> {
    if (modelId !== 'google/veo-3.1') return input;
    const references = input.reference_images;
    if (references === null || (Array.isArray(references) && references.length === 0)) {
      const next = { ...input };
      delete next.reference_images;
      return next;
    }
    if (
      Array.isArray(references) &&
      references.some((item) => typeof item !== 'string' || !item)
    ) {
      throw new BadRequestException(
        'Each Veo reference image must be a selected file or provider-reachable URL',
      );
    }
    return input;
  }

  constructor(
    private readonly _catalog: ReplicateCatalogService,
    private readonly _aiSettings: AiSettingsService,
    private readonly _lifecycle: MediaJobLifecycleService,
    private readonly _storage: StorageService,
    private readonly _orgMediaProviderSettings: OrgMediaProviderSettingsService,
    private readonly _fileService: FileService,
    private readonly _videoRender: VideoRenderService,
    private readonly _budget: BudgetService,
  ) {}

  private async _getApiKey(orgId: string): Promise<string> {
    return this._catalog.getReplicateKey(orgId);
  }

  private async _resolveInputUrls(
    input: Record<string, unknown>,
    orgId: string,
  ): Promise<Record<string, unknown>> {
    const resolveValue = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) {
        const resolved: unknown[] = [];
        for (const item of value) resolved.push(await resolveValue(item));
        return resolved;
      }
      if (!value || typeof value !== 'object') return value;
      const obj = value as Record<string, unknown>;
      if (obj.fileId && typeof obj.fileId === 'string') {
        const fileRecord = await this._getFileRecord(obj.fileId, orgId);
        return fileRecord?.publicUrl ?? value;
      }
      const resolved: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(obj)) {
        resolved[key] = await resolveValue(nested);
      }
      return resolved;
    };

    return (await resolveValue(input)) as Record<string, unknown>;
  }

  private async _getFileRecord(
    fileId: string,
    orgId: string,
  ): Promise<{
    path: string;
    publicUrl: string;
    folderId: string | null;
    storageProviderId: string | null;
    fileSize: number;
  } | null> {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file || file.organizationId !== orgId) {
      throw new ForbiddenException('File not found');
    }

    const publicUrl = await this._resolvePublicUrl(file, orgId);
    return {
      path: file.path,
      publicUrl,
      folderId: file.folderId,
      storageProviderId: file.storageProviderId ?? null,
      fileSize: file.fileSize ?? 0,
    };
  }

  private async _resolvePublicUrl(
    file: {
      path: string;
      folderId: string | null;
      storageProviderId?: string | null;
    },
    orgId: string,
  ): Promise<string> {
    if (file.path.startsWith('https://')) {
      return file.path;
    }

    const { adapter } = await this._storage.resolveAdapterForFile(file, orgId);

    return adapter.getFileUrl(file.path);
  }

  private async _resolveFileId(
    fileId: string,
    orgId: string,
  ): Promise<{
    path: string;
    folderId: string | null;
    storageProviderId: string | null;
    fileSize: number;
  }> {
    if (!fileId) {
      throw new Error('fileId is required');
    }
    const record = await this._getFileRecord(fileId, orgId);
    if (!record) {
      throw new Error(`File not found: ${fileId}`);
    }
    // The folder (not just the object key) must reach the merge resolver: it
    // decides whether the clip lives in the platform base storage or an
    // organization-owned mount.
    return {
      path: record.path,
      folderId: record.folderId,
      storageProviderId: record.storageProviderId,
      fileSize: record.fileSize,
    };
  }

  // riffusion's CLIP text encoder hard-caps prompts at 77 tokens (prod failure:
  // "Sizes of tensors must match... Expected size 77 but got size 154").
  // ~300 chars ≈ 75 tokens. The video models cap prompt length too (veo
  // rejects past ~1024 chars; kling ~2500; seedance ~2000 — over-long prompts
  // 422 the whole paid job). The studio/runner path bypasses the provider
  // adapter, so the rule is mirrored here — keep in sync with
  // _PROMPT_MAX_CHARS in libraries/providers/replicate/src/v1/media.adapter.ts.
  private static readonly _PROMPT_MAX_CHARS: Record<string, number> = {
    'riffusion/riffusion': 300,
    'google/veo-3.1': 1024,
    'bytedance/seedance-1-pro': 2000,
    'kwaivgi/kling-v2.5-turbo-pro': 2500,
  };

  private _sanitizeModelInput(
    modelId: string,
    input: Record<string, unknown>,
  ): Record<string, unknown> {
    const maxChars = ReplicateRunnerService._PROMPT_MAX_CHARS[modelId];
    if (!maxChars) return input;
    let next = input;
    for (const key of ['prompt_a', 'prompt_b', 'prompt']) {
      const value = next[key];
      if (typeof value === 'string' && value.length > maxChars) {
        this._logger.warn(
          `${modelId} ${key} truncated from ${value.length} to ${maxChars} chars (upstream token limit)`,
        );
        next = { ...next, [key]: value.slice(0, maxChars) };
      }
    }
    return next;
  }

  private async _pickCall(
    modelId: string,
    input: Record<string, unknown>,
    apiKey: string,
    orgId: string,
    opts: { wait?: boolean; webhookUrl?: string },
  ): Promise<ReplicatePrediction> {
    const warm = isWarm(modelId);
    input = this._sanitizeModelInput(modelId, input);

    if (warm) {
      const res = await safeFetch(`${BASE}/models/${modelId}/predictions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          // `Prefer: wait` must stay under safeFetch's 30s budget (25s): a
          // 60s hold was aborted client-side first, orphaning a running —
          // and billing — prediction with no job row to track it.
          ...(opts.wait ? { Prefer: `wait=25` } : {}),
        },
        body: JSON.stringify({
          input,
          ...(opts.webhookUrl
            ? { webhook: opts.webhookUrl, webhook_events_filter: ['completed'] }
            : {}),
        }),
      });
      if (!res.ok) throw await upstreamErrorFromResponse(UPSTREAM_CTX, res);
      return (await res.json()) as ReplicatePrediction;
    }

    // The version is resolved from the allowlisted modelId on the server, never
    // taken from the request: `versionId` selects WHICH model Replicate runs
    // (a hash is a model pointer, not a knob of the allowlisted model), so
    // forwarding a caller-supplied one let any allowlisted model id run an
    // arbitrary — and more expensive — model while the estimate and spend row
    // kept the cheap model's cost (KAN-1622).
    const [owner, name] = modelId.split('/');
    const model = await this._catalog.getModel(owner, name, orgId);
    if (!model.versionId) {
      throw new BadRequestException('Community model requires a version');
    }
    const versionId = model.versionId;

    const res = await safeFetch(`${BASE}/predictions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // See the warm-model branch: the hold must stay under safeFetch's 30s.
        ...(opts.wait ? { Prefer: `wait=25` } : {}),
      },
      body: JSON.stringify({
        version: versionId,
        input,
        ...(opts.webhookUrl
          ? { webhook: opts.webhookUrl, webhook_events_filter: ['completed'] }
          : {}),
      }),
    });
    if (!res.ok) throw await upstreamErrorFromResponse(UPSTREAM_CTX, res);
    return (await res.json()) as ReplicatePrediction;
  }

  private _normalizeSttOutput(
    output: unknown,
  ): {
    text: string;
    segments?: Array<{ text: string; start?: number; end?: number }>;
  } {
    if (typeof output === 'string') return { text: output };
    if (output && typeof output === 'object') {
      const obj = output as Record<string, unknown>;
      if (typeof obj.text === 'string')
        return { text: obj.text, segments: obj.segments as any };
      if (typeof obj.transcription === 'string')
        return { text: obj.transcription, segments: obj.segments as any };
      if (Array.isArray(obj.segments)) {
        const segments = obj.segments as Array<{
          text: string;
          start?: number;
          end?: number;
        }>;
        return { text: segments.map((s) => s.text).join(' '), segments };
      }
      return { text: JSON.stringify(output) };
    }
    return { text: String(output) };
  }

  private _normalizeUrls(
    output: string | string[] | Record<string, unknown> | null | undefined,
  ): string[] {
    if (!output) return [];
    if (Array.isArray(output))
      return output.filter((u): u is string => typeof u === 'string');
    if (typeof output === 'string') return [output];
    // Object outputs (named artifacts — e.g. riffusion's `{ audio, spectrogram }`).
    // Same preference order as the provider adapter's firstOutputUrl: exact
    // audio/video/image key → fuzzy key match → first non-empty string value.
    // Duplicated deliberately: nestjs-libraries does not depend on
    // @postmill-ai/provider-replicate (the kernel owns that package).
    const entries = Object.entries(output).filter(
      (e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0
    );
    for (const key of ['audio', 'video', 'image']) {
      const hit = entries.find(([k]) => k === key);
      if (hit) return [hit[1]];
    }
    const fuzzy = entries.find(([k]) => /audio|video|image|url|output|file/i.test(k));
    if (fuzzy) return [fuzzy[1]];
    const first = entries[0]?.[1];
    return first ? [first] : [];
  }

  // Replicate Studio runs on the org's own key, but the org's AI budget is a
  // user-set ceiling that still applies (KAN-1581). Admission reserves the
  // estimated cost so concurrent runs cannot overshoot the cap; the reservation
  // is settled by recordSpend or released when the provider rejects the run.
  private async _admitBudget(
    orgId: string,
    estimatedUsd: number,
  ): Promise<string | undefined> {
    const check = await this._budget.checkBudget('media', orgId, 'replicate', {
      reservationUsd: estimatedUsd,
    });
    if (!check.allowed) {
      throw new BudgetExceeded(check.reason || 'Budget exceeded', 'media', orgId);
    }
    return check.reservationId;
  }

  // Returns whether the spend row was written. Callers write AIMediaJob.costUsd
  // only on success: a submission failure must leave the job uncharged, so the
  // spend-reversal path (KAN-1549) never credits money that was never spent.
  // Retries transient failures, and returns false if the charge still did not
  // land so the caller can keep the reservation lease as a backstop (KAN-2360).
  private async _recordSpend(
    orgId: string,
    userId: string,
    modelId: string,
    costUsd: number,
    reservationId?: string,
    chargeId?: string,
  ): Promise<boolean> {
    // Every retry of one spend write must reuse the same charge id: a
    // post-commit failure (e.g. accumulator/alert update) retries the write,
    // and the duplicate-key path reconciles it as the same charge instead of
    // inserting a second row. Sync runs have no job row, so derive a stable
    // per-call id when the caller did not supply a job-keyed one (KAN-2360).
    const stableChargeId = chargeId ?? `media-charge-replicate-${randomUUID()}`;
    for (let attempt = 1; attempt <= SPEND_RECORD_ATTEMPTS; attempt++) {
      try {
        await this._budget.recordSpend({
          id: stableChargeId,
          scope: 'media',
          organizationId: orgId,
          userId: userId || undefined,
          provider: 'replicate',
          model: modelId,
          inputTokens: 0,
          outputTokens: 0,
          costUsd,
          reservationId,
        });
        return true;
      } catch (err) {
        // The deterministic charge row already exists (e.g. an earlier attempt
        // committed before returning an error): the spend is recorded.
        if ((err as { code?: string })?.code === 'P2002') {
          return true;
        }
        this._logger.warn(
          `Replicate spend recording failed for org ${orgId} (attempt ${attempt}/${SPEND_RECORD_ATTEMPTS}): ${(err as Error)?.message}`,
        );
      }
    }
    return false;
  }

  // Mirror the job's cost after the provider has accepted the run. A failed
  // cost-row write is non-fatal (the spend ledger charge is already best-effort
  // and the job/provider reference are persisted) so it must never reject an
  // accepted run and trigger a second paid submission. Keep the warning sanitized.
  private async _recordMediaJobCost(
    orgId: string,
    jobId: string,
    costUsd: number,
    modelId: string,
  ): Promise<void> {
    try {
      await this._aiSettings.updateMediaJob(orgId, jobId, { costUsd });
    } catch (err) {
      this._logger.warn(
        `Replicate job cost write failed (non-fatal) job=${jobId} model=${modelId}: ${redactErrorForTelemetry(err, 500)}`,
      );
    }
  }

  private async _withCredit<T>(
    _orgId: string,
    _creditType: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    // Postmill BYOK model: Replicate media generation no longer consumes
    // platform credits. creditType is preserved in the job row for
    // observability only. Dollar spend is tracked separately via BudgetService.
    return fn();
  }

  // Persist the provider reference for an accepted async prediction. A failure
  // here must not discard the accepted prediction id: retry the idempotent
  // attach, and let the caller reconcile/charge if persistence stays down
  // (KAN-2494).
  private async _attachProviderJobWithRetry(
    jobId: string,
    providerJobId: string,
    orgId: string,
    modelId: string,
  ): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= PROVIDER_REFERENCE_PERSIST_ATTEMPTS; attempt++) {
      try {
        await this._lifecycle.attachProviderJob(jobId, providerJobId, orgId);
        return;
      } catch (err) {
        lastErr = err;
        this._logger.warn(
          `Replicate provider reference attach failed (attempt ${attempt}/${PROVIDER_REFERENCE_PERSIST_ATTEMPTS}) job=${jobId} prediction=${providerJobId} model=${modelId}: ${redactErrorForTelemetry(err, 500)}`,
        );
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  // Create the pending job row for an accepted sync prediction. The id is
  // pre-generated so retries after a commit-then-error are idempotent: a P2002
  // duplicate means the row already landed, so read it back instead of
  // creating a second tracked row or a second paid submission (KAN-2494).
  private async _createSyncPendingJob(params: {
    jobId: string;
    orgId: string;
    userId: string;
    modelId: string;
    operation: 'image' | 'stt';
    creditType?: string;
    folderId?: string | null;
    resolvedInput: Record<string, unknown>;
    providerJobId: string;
  }): Promise<{ id: string }> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= PROVIDER_REFERENCE_PERSIST_ATTEMPTS; attempt++) {
      try {
        return await this._aiSettings.createMediaJob({
          id: params.jobId,
          organizationId: params.orgId,
          // userId is an optional FK — an empty string would violate it, so coerce to undefined.
          userId: params.userId || undefined,
          provider: 'replicate',
          operation: params.operation,
          status: 'pending',
          creditType: params.creditType,
          folderId: params.folderId,
          model: params.modelId,
          inputJson: JSON.stringify(params.resolvedInput),
          artifactUrl: `pending://${params.providerJobId}`,
        });
      } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') {
          const existing = await this._aiSettings
            .getMediaJobById(params.orgId, params.jobId)
            .catch(() => null);
          if (existing) return existing;
        }
        lastErr = err;
        this._logger.warn(
          `Replicate sync job create failed (attempt ${attempt}/${PROVIDER_REFERENCE_PERSIST_ATTEMPTS}) job=${params.jobId} prediction=${params.providerJobId} model=${params.modelId}: ${redactErrorForTelemetry(err, 500)}`,
        );
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async runSync(
    orgId: string,
    userId: string,
    params: {
      modelId: string;
      input: Record<string, unknown>;
      operation: 'image' | 'stt';
      folderId?: string | null;
    },
    opts?: { creditType?: string },
  ): Promise<RunSyncResult> {
    this._assertModelAllowed(params.modelId);
    this._validateModelInput(params.modelId, params.input);
    return this._withCredit(orgId, opts?.creditType, async () => {
      const apiKey = await this._getApiKey(orgId);
      const resolvedInput = this._validateResolvedInput(
        params.modelId,
        await this._resolveInputUrls(params.input, orgId),
      );
      const costUsd = estimateBillableCost(
        params.modelId,
        resolvedInput,
        params.operation,
      );
      const reservationId = await this._admitBudget(orgId, costUsd);
      let providerAccepted = false;
      let chargeRecorded = false;

      // Persist an accepted but nonterminal sync prediction (image or STT) as
      // a tracked pending job, then settle the accepted spend under the
      // job-keyed charge id. Shared by both operations so a slow STT run is
      // never abandoned after the synchronous wait (KAN-2579).
      const persistPending = async (
        pred: ReplicatePrediction,
        operation: 'image' | 'stt',
      ): Promise<{ id: string }> => {
        providerAccepted = true;
        let job: { id: string };
        try {
          job = await this._createSyncPendingJob({
            jobId: randomUUID(),
            orgId,
            userId,
            modelId: params.modelId,
            operation,
            creditType: opts?.creditType,
            folderId: params.folderId,
            resolvedInput,
            providerJobId: pred.id!,
          });
        } catch (persistErr) {
          // Replicate accepted (and may bill for) the prediction even though
          // the local job could not be created. Record the accepted charge so
          // the budget reflects the remote side effect, and preserve the
          // prediction id in the error for reconciliation. The finally block
          // keeps the lease if even the charge could not be recorded.
          this._logger.warn(
            `Replicate accepted sync prediction ${pred.id} but creating the local job failed (org=${orgId} model=${params.modelId}): ${redactErrorForTelemetry(persistErr, 500)}`,
          );
          chargeRecorded = await this._recordSpend(
            orgId,
            userId,
            params.modelId,
            costUsd,
            reservationId,
          );
          throw new Error(
            `Replicate accepted prediction ${pred.id} but the local job could not be created; the run cannot be tracked`,
          );
        }

        // The provider accepted the run. Charge now under the job-keyed id the
        // reversal path looks up, and only then expose the cost on the job row.
        chargeRecorded = await this._recordSpend(
          orgId,
          userId,
          params.modelId,
          costUsd,
          reservationId,
          `media-charge-${job.id}`,
        );
        if (chargeRecorded) {
          await this._recordMediaJobCost(orgId, job.id, costUsd, params.modelId);
        }
        return job;
      };

      try {
        const pred = await this._pickCall(params.modelId, resolvedInput, apiKey, orgId, {
          wait: true,
        });

        if (params.operation === 'stt') {
          if (pred.status === 'succeeded') {
            const { text, segments } = this._normalizeSttOutput(pred.output);
            providerAccepted = true;
            chargeRecorded = await this._recordSpend(orgId, userId, params.modelId, costUsd, reservationId);
            return { status: 'succeeded', kind: 'text', text, segments };
          }

          if (pred.status === 'failed' || pred.status === 'canceled') {
            // Preserve the structured sync error contract: routine provider
            // rejections must reach the studio without becoming a 500/Sentry
            // exception, and the finally block releases the reservation.
            return {
              status: 'error',
              kind: 'text',
              error: pred.error || 'Transcription failed',
            };
          }

          if (!pred.id) {
            return {
              status: 'error',
              kind: 'text',
              error: 'Replicate returned no prediction id',
            };
          }

          const job = await persistPending(pred, 'stt');
          return { status: 'pending', kind: 'text', jobId: job.id };
        }

        if (pred.status === 'succeeded') {
          const urls = this._normalizeUrls(pred.output);
          if (urls.length > 0) {
            providerAccepted = true;
            chargeRecorded = await this._recordSpend(orgId, userId, params.modelId, costUsd, reservationId);
            return { status: 'succeeded', kind: 'image', urls };
          }
        }

        if (pred.status === 'failed' || pred.status === 'canceled') {
          return {
            status: 'error',
            kind: 'image',
            error: pred.error || 'Generation failed',
          };
        }

        if (!pred.id) {
          return {
            status: 'error',
            kind: 'image',
            error: 'Replicate returned no prediction id',
          };
        }

        const job = await persistPending(pred, 'image');
        return { status: 'pending', kind: 'image', jobId: job.id };
      } finally {
        // Keep the admission lease when the provider accepted the run but the
        // spend row could not be written (KAN-2360).
        if (!providerAccepted || chargeRecorded) {
          await this._budget.releaseReservation(reservationId);
        }
      }
    });
  }

  async runAsync(
    orgId: string,
    userId: string,
    params: {
      modelId: string;
      input: Record<string, unknown>;
      folderId?: string | null;
      operation: 'image' | 'video' | 'audio';
    },
    opts?: { creditType?: string },
  ): Promise<RunAsyncResult> {
    this._assertModelAllowed(params.modelId);
    this._validateModelInput(params.modelId, params.input);
    return this._withCredit(orgId, opts?.creditType, async () => {
      const apiKey = await this._getApiKey(orgId);
      const resolvedInput = this._validateResolvedInput(
        params.modelId,
        await this._resolveInputUrls(params.input, orgId),
      );
      const costUsd = estimateBillableCost(
        params.modelId,
        resolvedInput,
        params.operation,
      );
      const reservationId = await this._admitBudget(orgId, costUsd);
      let providerAccepted = false;
      let chargeRecorded = false;

      try {
        // Created before submission so a provider call that never returns still
        // leaves a terminal (not orphaned) job row. It is deliberately uncharged
        // until the provider accepts it (see below).
        const job = await this._lifecycle.createPendingJob({
          organizationId: orgId,
          // userId is an optional FK — an empty string would violate it, so coerce to undefined.
          userId: userId || undefined,
          provider: 'replicate',
          operation: params.operation,
          model: params.modelId,
          // NO version here: the job row's version is the PROVIDER version (the
          // kernel resolves media/replicate@<version> with it when polling).
          // Storing params.versionId — the community MODEL hash — made such jobs
          // unresolvable ("Provider not found: media/replicate@8cf61ea…"). The
          // model hash rides only as a _pickCall dispatch option below.
          inputJson: JSON.stringify(resolvedInput),
          folderId: params.folderId,
          creditType: opts?.creditType,
        });

        const webhook = this._lifecycle.webhookUrlFor(job.id, orgId);

        let pred: ReplicatePrediction;
        try {
          pred = await this._pickCall(params.modelId, resolvedInput, apiKey, orgId, {
            wait: false,
            webhookUrl: webhook || undefined,
          });
        } catch (err) {
          // The job row exists by now — a provider call that never returned a
          // prediction (billing rejection, upstream outage, timeout) must not
          // orphan it: without a `pending://` ref the poller skips it and it
          // would sit 'pending' until the 24h timeout while the frontend keeps
          // polling a job that can never resolve.
          const message = (err as Error)?.message || 'Replicate run failed';
          await this._lifecycle.failJob(job, message);
          throw err;
        }

        if (pred.status === 'failed' || pred.status === 'canceled' || !pred.id) {
          const errorMsg = pred.error || 'Replicate prediction failed without error';
          await this._lifecycle.failJob(job, errorMsg);
          throw new Error(errorMsg);
        }

        providerAccepted = true;

        // Persist the provider reference immediately after acceptance, BEFORE the
        // charge/cost writes: a later cost-row failure is non-fatal, and the
        // accepted job must remain pollable under the returned local id. If the
        // attach cannot be persisted after retries, the prediction is still
        // running remotely: record the accepted charge and terminate the local
        // row without reversing it, preserving the prediction id for
        // reconciliation (KAN-2494).
        try {
          await this._attachProviderJobWithRetry(
            job.id,
            pred.id,
            orgId,
            params.modelId,
          );
        } catch (attachErr) {
          this._logger.warn(
            `Replicate accepted async prediction ${pred.id} but attaching it to job ${job.id} failed (org=${orgId} model=${params.modelId}): ${redactErrorForTelemetry(attachErr, 500)}`,
          );
          chargeRecorded = await this._recordSpend(
            orgId,
            userId,
            params.modelId,
            costUsd,
            reservationId,
            `media-charge-${job.id}`,
          );
          if (chargeRecorded) {
            await this._recordMediaJobCost(orgId, job.id, costUsd, params.modelId);
          }
          const message = `Replicate accepted prediction ${pred.id} but the job reference could not be saved; the run cannot be tracked`;
          let failureMarked = false;
          for (
            let attempt = 1;
            attempt <= PROVIDER_REFERENCE_PERSIST_ATTEMPTS;
            attempt++
          ) {
            try {
              await this._lifecycle.failJob(job, message, {
                reverseSpend: false,
              });
              failureMarked = true;
              break;
            } catch (failErr) {
              this._logger.warn(
                `Replicate failed to mark untracked job ${job.id} failed (attempt ${attempt}/${PROVIDER_REFERENCE_PERSIST_ATTEMPTS}) prediction=${pred.id}: ${redactErrorForTelemetry(failErr, 500)}`,
              );
            }
          }
          if (!failureMarked) {
            this._logger.warn(
              `Replicate job ${job.id} could not be marked failed after untracked prediction ${pred.id}; reconciliation required`,
            );
          }
          throw new Error(message);
        }

        // The provider has accepted the submission — only now charge. The
        // job-keyed charge id is what the reversal path looks up; writing
        // costUsd only after the row exists means a later failure cannot credit
        // a job that was never charged (KAN-1549).
        chargeRecorded = await this._recordSpend(
          orgId,
          userId,
          params.modelId,
          costUsd,
          reservationId,
          `media-charge-${job.id}`,
        );
        if (chargeRecorded) {
          await this._recordMediaJobCost(orgId, job.id, costUsd, params.modelId);
        }

        return { jobId: job.id };
      } finally {
        // Keep the admission lease when the provider accepted the run but the
        // spend row could not be written (KAN-2360).
        if (!providerAccepted || chargeRecorded) {
          await this._budget.releaseReservation(reservationId);
        }
      }
    });
  }

  async getJob(orgId: string, jobId: string): Promise<GetJobResult> {
    const existing = await this._aiSettings.getMediaJobById(orgId, jobId);

    if (!existing || existing.organizationId !== orgId) {
      throw new ForbiddenException('Job not found');
    }

    // Drive completion by polling the provider so async jobs finish even when no
    // public webhook can reach this instance (local dev, private deploys). A
    // public-HTTPS deploy still completes faster via the webhook; processJob is a
    // no-op ('skipped') once the job is terminal, so the two paths don't conflict.
    if (existing.status === 'pending' || existing.status === 'processing') {
      try {
        await this._lifecycle.processJob(jobId);
      } catch {
        // Transient poll failure — leave the job pending for the next poll/sweep.
      }
    }

    const job = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!job || job.organizationId !== orgId) {
      throw new ForbiddenException('Job not found');
    }

    const kindMap: Record<string, 'image' | 'video' | 'audio' | 'text'> = {
      image: 'image',
      video: 'video',
      audio: 'audio',
      stt: 'text',
    };

    const kind = kindMap[job.operation as string] || 'image';
    const isText = kind === 'text';
    const urls =
      job.status === 'completed' && job.artifactUrl && !isText
        ? [job.artifactUrl]
        : [];
    let file: Awaited<ReturnType<typeof this._fileService.getFileByPath>> = null;
    let transcriptError: string | null = null;
    if (job.status === 'completed' && job.artifactUrl) {
      try {
        file = await this._fileService.getFileByPath(orgId, job.artifactUrl);
      } catch (err) {
        if (isText) {
          this._logger.warn(
            `Replicate transcript file lookup failed job=${job.id}: ${redactErrorForTelemetry(err, 500)}`,
          );
          transcriptError = 'Transcript could not be loaded. Please try again.';
        }
      }
      if (isText && !file && !transcriptError) {
        this._logger.warn(`Replicate transcript file is missing job=${job.id}`);
        transcriptError = 'Transcript could not be loaded. Please try again.';
      }
    } else if (isText && job.status === 'completed') {
      this._logger.warn(`Replicate transcript job has no stored file job=${job.id}`);
      transcriptError = 'Transcript could not be loaded. Please try again.';
    }
    const metadata = presentMediaMetadata(file?.metadata);
    let text: string | undefined;
    let segments: Array<{ text: string; start?: number; end?: number }> | undefined;
    if (isText && job.status === 'completed' && file) {
      try {
        const { adapter } = await this._storage.resolveAdapterForFile(file, orgId);
        const buffer = await adapter.readFile(file.path);
        text = buffer.toString('utf-8');
        const rawSegments =
          file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
            ? (file.metadata as Record<string, unknown>).segments
            : undefined;
        if (Array.isArray(rawSegments)) {
          segments = rawSegments as Array<{ text: string; start?: number; end?: number }>;
        }
      } catch (err) {
        this._logger.warn(
          `Replicate transcript read failed job=${job.id}: ${redactErrorForTelemetry(err, 500)}`,
        );
        transcriptError = 'Transcript could not be loaded. Please try again.';
      }
    }

    return {
      status: job.status,
      result: job.status === 'completed'
        ? {
            kind,
            urls,
            ...(isText ? { text, ...(segments ? { segments } : {}) } : {}),
            fileId: file?.id ?? null,
            fileType: file?.type ?? null,
            metadata,
          }
        : null,
      error: job.error ?? transcriptError,
      ...(transcriptError && !job.error
        ? { errorCode: 'transcript_unavailable' as const }
        : {}),
    };
  }

  async runMerge(
    orgId: string,
    userId: string,
    params: {
      clips: Array<{
        url?: string;
        fileId?: string;
        trimStart?: number;
        trimEnd?: number;
      }>;
      transitions: Array<{ type: string; duration?: number }>;
      folderId?: string | null;
    },
  ): Promise<{ jobId: string }> {
    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      userId,
      provider: 'replicate',
      operation: 'video',
      model: 'local/ffmpeg-merge',
      folderId: params.folderId,
      // Merge is a charged local render: tag it like a Designer export so the
      // VIDEO_EXPORTS admission gate counts it while in flight and
      // processRenderJob charges it after completion (never NO_CREDIT).
      creditType: 'video_export',
      costUsd: 0,
    });

    // Resolve clips host-side into the job workdir (storage stays out of the render
    // container); the ffmpeg trim+xfade runs later in the queued/limited render worker.
    const workDir = renderWorkDir(job.id);
    await fs.promises.mkdir(workDir, { recursive: true });
    const { resolveClipsToFiles } = await import('./video-merge');

    try {
      await resolveClipsToFiles(
        params.clips,
        orgId,
        this._storage,
        (fileId) => this._resolveFileId(fileId, orgId),
        workDir,
      );
    } catch (err) {
      await this._lifecycle.failJob(job, (err as Error).message);
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return this._videoRender.enqueueMerge(
      orgId,
      job,
      params.clips.map((c) => ({ trimStart: c.trimStart, trimEnd: c.trimEnd })),
      params.transitions,
      params.folderId,
    );
  }
}
