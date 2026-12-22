import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { AIMediaJob } from '@prisma/client';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { MediaJobLifecycleService, UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import {
  StorageService,
  VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
} from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import {
  classifyUpstream,
  ProviderKernel,
  ProviderUpstreamError,
  upstreamErrorFromBody,
} from '@postmill-ai/provider-kernel';
import { MediaGenerateOptions, MediaModelOption, MediaOperation } from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import { RedisService } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { MEDIA_CATEGORY_OPERATION } from '@postmill-ai/nestjs-libraries/ai/defaults/default-categories';
import { mapWithConcurrency, singleFlight } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { presentMediaMetadata } from '@postmill-ai/nestjs-libraries/media/video-artifact';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';
import { estimateBillableCost } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-cost';

interface StudioJobFile {
  id: string;
  type: string;
  queueArtifactExpiresAt?: Date | null;
  metadata?: unknown;
}

// §3.3: cap the drive-on-read completion fan-out. Each processJob may download up to
// MAX_ARTIFACT_BYTES (512 MB) on completion; an unbounded Promise.all over ~30 pending
// jobs could run a dozen multi-hundred-MB downloads at once and OOM a 2 GB-heap backend.
const LISTJOBS_DRIVE_CONCURRENCY = 3;

// Bounded retry for transient spend-ledger failures. If every attempt fails,
// the admission lease is kept as a backstop instead of being released (KAN-2360).
const SPEND_RECORD_ATTEMPTS = 3;

export interface StudioGenerateParams {
  operation: 'video' | 'image' | 'audio';
  model?: string;
  input: Record<string, string | number | boolean>;
  mediaInputs?: Record<string, string>;
  folderId?: string | null;
  version?: string;
}

// The provider accepted the generation but the artifact could not be stored.
// The provider did the work, so the spend charge is deliberately kept (the
// lifecycle's own storage-failure path already passed reverseSpend:false).
class MediaArtifactStorageError extends Error {}

// Provider-agnostic studio backend. Every provider difference lives in its adapter +
// the frontend descriptor — this service only resolves credentials, creates the job
// ledger row, dispatches to the registry adapter by operation, and tracks completion
// through the shared MediaJobLifecycleService (webhook-first, poll-cron fallback).
@Injectable()
export class MediaStudioService {
  private readonly _logger = new Logger(MediaStudioService.name);

  constructor(
    private readonly _orgMediaProviderSettings: OrgMediaProviderSettingsService,
    private readonly _lifecycle: MediaJobLifecycleService,
    private readonly _aiSettings: AiSettingsService,
    private readonly _resolution: ProviderResolutionService,
    @Inject(PROVIDER_KERNEL) private readonly _kernel: ProviderKernel,
    private readonly _storage: StorageService,
    private readonly _fileService: FileService,
    private readonly _redis: RedisService,
    private readonly _budget: BudgetService,
  ) {}

  // Runtime model catalog for a modality, feeding the studio's dynamic model dropdown.
  // Cached ~60s per (provider, operation, org) — catalogs are large but change rarely, and
  // every render's status poll must not re-hit the provider's /models endpoint. Returns []
  // when the adapter exposes no catalog (the descriptor's static options then apply).
  async listModels(orgId: string, provider: string, operation: MediaOperation, version?: string): Promise<MediaModelOption[]> {
    const cacheKey = `studio:models:${provider}:${operation}:${orgId}:${version ?? 'default'}`;
    const cached = await this._redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached) as MediaModelOption[];
      } catch {
        /* fall through to refetch */
      }
    }

    // 1.7: a provider the org has explicitly disabled (or an unconfigured
    // universal provider) exposes no model catalog.
    if (!(await this._orgMediaProviderSettings.isProviderEnabledForOperation(orgId, provider, operation))) {
      return [];
    }

    const config = await this._orgMediaProviderSettings.getConfigForProvider(orgId, provider, version);
    if (!config?.credentials || Object.keys(config.credentials).length === 0) return [];

    const adapter = this._resolution.resolveMedia(provider, {
      version: config.version,
      credentials: config.credentials,
      orgId,
    });

    let models: MediaModelOption[] = [];
    if (adapter?.listModels) {
      try {
        models = await adapter.listModels(operation, { credentials: config.credentials });
      } catch (err) {
        this._logger.warn(`listModels failed for ${provider}/${operation}: ${(err as Error).message}`);
      }
    }

    // Fallback to the committed static catalog for providers that have no live
    // listModels or whose live catalog came back empty.
    if (models.length === 0) {
      const staticModels = this._staticModelsForOperation(provider, config.version, operation);
      if (staticModels.length > 0) {
        models = staticModels;
      }
    }

    if (models.length > 0) {
      await this._redis.set(cacheKey, JSON.stringify(models), 60).catch(() => {});
    }
    return models;
  }

  private _staticModelsForOperation(
    provider: string,
    version: string,
    operation: MediaOperation,
  ): MediaModelOption[] {
    const metadata = this._kernel.getMetadata('media', provider, version);
    if (!metadata?.mediaModels) return [];

    const categories = Object.keys(MEDIA_CATEGORY_OPERATION).filter(
      (cat) => MEDIA_CATEGORY_OPERATION[cat as keyof typeof MEDIA_CATEGORY_OPERATION] === operation,
    );

    const seen = new Set<string>();
    const out: MediaModelOption[] = [];
    for (const category of categories) {
      const list = metadata.mediaModels[category];
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push({ id: m.id, label: m.label || m.id });
      }
    }
    return out;
  }

  async getStatus(orgId: string, provider: string, _version?: string): Promise<{ configured: boolean; enabled: boolean }> {
    const providers = await this._orgMediaProviderSettings.getProviders(orgId);
    const match = providers.find((p) => p.identifier === provider);
    if (!match) throw new ForbiddenException(`Unknown media provider "${provider}"`);
    return { configured: match.isConfigured, enabled: match.enabled };
  }

  async generate(
    orgId: string,
    userId: string,
    provider: string,
    params: StudioGenerateParams,
  ): Promise<{ jobId: string }> {
    // 1.7: block a provider the org has disabled (explicit `enabled:false` row) —
    // including the universal-credential providers whose AI-key fallback would
    // otherwise keep billing after the org disabled media to stop spend.
    if (!(await this._orgMediaProviderSettings.isProviderEnabledForOperation(orgId, provider, params.operation))) {
      throw new ForbiddenException(`${provider} is disabled for this organization. Enable it in Settings → Media.`);
    }

    const config = await this._orgMediaProviderSettings.getConfigForProvider(orgId, provider, params.version);
    const credentials = config?.credentials;
    if (!credentials || Object.keys(credentials).length === 0) {
      throw new ForbiddenException(`${provider} is not configured. Add credentials in Settings → Media.`);
    }

    // Every generation persists an artifact, so a hosted org at its storage cap
    // must be refused before the billable provider call. The REST route carries
    // this as a billing policy, but the headless MCP/A2A tool calls this service
    // directly and would otherwise bill the provider only to have the save-time
    // quota check drop the artifact. The preflight is destination-aware: a
    // provider bound to an entitled BYO destination writes to the org's own
    // bucket, not hosted storage, so the hosted meter is waived for it. Normalize
    // the synthetic virtual-local selection to null (platform storage), matching
    // MediaJobLifecycleService's actual write destination.
    const boundStorageProviderId =
      config?.storageProviderId === VIRTUAL_LOCAL_STORAGE_PROVIDER_ID
        ? null
        : config?.storageProviderId ?? null;
    await this._storage.assertHostedStorageHeadroom(orgId, boundStorageProviderId);

    const adapter = this._resolution.resolveMedia(provider, {
      version: config.version,
      credentials,
      orgId,
    });

    // Resolve media-field file references to provider-reachable URLs (server-side, so
    // local-storage assets get a usable URL rather than an internal /files path).
    const input: Record<string, string | number | boolean> = { ...params.input };
    if (params.mediaInputs) {
      for (const [field, fileId] of Object.entries(params.mediaInputs)) {
        if (fileId) input[field] = await this._resolveMediaInput(orgId, fileId);
      }
    }

    const { prompt, model: inputModel, ...rest } = input;
    const model = params.model || (typeof inputModel === 'string' ? inputModel : undefined);
    const promptStr = typeof prompt === 'string' ? prompt : '';

    // Cross-provider guard: a stale model id from another provider's studio (or a
    // hand-written request) otherwise sails through to the upstream API and fails
    // with a confusing 404. Reject early — but only when the static catalog is
    // authoritative: `hasModelList` providers (hubs like OpenRouter/DeepInfra)
    // expose a live catalog and accept ids beyond their curated static fallback,
    // and providers with no static list at all are free-form.
    const metadata = this._kernel.getMetadata('media', provider, config.version);
    if (model && metadata && !metadata.hasModelList) {
      const catalog = this._staticModelsForOperation(provider, config.version, params.operation);
      if (catalog.length > 0 && !catalog.some((m) => m.id === model)) {
        throw new BadRequestException(
          `Model "${model}" is not available for media provider "${provider}"`
        );
      }
    }

    // KAN-1621/KAN-1633: every descriptor studio runs on the org's own key, and
    // the org's AI budget is a user-set ceiling that applies to every entrance
    // into that account — not just Replicate. Admit through the same
    // BudgetService gate as the classic /media/* routes and /media/replicate/run/*,
    // reserving the estimated cost so concurrent runs cannot overshoot the cap.
    // Replicate has exact per-model pricing; every other provider uses the media
    // facade's conservative per-operation estimate.
    const estimatedUsd =
      provider === 'replicate'
        ? estimateBillableCost(
            model ?? provider,
            { ...rest, prompt: promptStr },
            params.operation,
          )
        : OPERATION_COST_USD[params.operation];
    const check = await this._budget.checkBudget('media', orgId, provider, {
      reservationUsd: estimatedUsd,
    });
    if (!check.allowed) {
      throw new BudgetExceeded(check.reason || 'Budget exceeded', 'media', orgId);
    }
    const reservationId = check.reservationId;

    // Set once the provider has delivered an artifact (or the storage failure
    // already decided to keep the charge). A later failure must not reverse a
    // charge for work the provider actually completed.
    let preserveCharge = false;
    // Set when the provider accepted the run but its spend-log row could not be
    // written: keep the reservation lease in place as a backstop (KAN-2360).
    let preserveReservation = false;

    try {
      const job = await this._lifecycle.createPendingJob({
        organizationId: orgId,
        userId: userId || undefined,
        provider,
        operation: params.operation,
        model: model ?? provider,
        version: config.version,
        folderId: params.folderId,
        inputJson: JSON.stringify({ operation: params.operation, model, prompt: promptStr, input: rest }),
      });

      const webhookUrl = this._lifecycle.webhookUrlFor(job.id, orgId);
      const options: MediaGenerateOptions = {
        credentials,
        webhookUrl,
        model,
        input: rest,
      };

      // The provider accepted the run — only now charge. The job-keyed charge id
      // is what MediaJobLifecycleService's reversal path looks up when the job
      // later fails or times out (KAN-1549), so an accepted-then-failed run nets
      // to zero while a rejected submission stays uncharged.
      const chargeAcceptedRun = async () => {
        const recorded = await this._chargeStudioRun({
          orgId,
          userId,
          jobId: job.id,
          provider,
          model: model ?? provider,
          costUsd: estimatedUsd,
          reservationId,
        });
        if (!recorded) preserveReservation = true;
      };

      try {
        if (params.operation === 'image') {
          const result = await adapter.generateImage(promptStr, options);
          const url = result.image || result.images?.[0];
          if (!url) throw new Error('Provider returned no image');
          preserveCharge = true;
          await chargeAcceptedRun();
          // Multi-image generations bill for the whole batch (Higgsfield Soul, Ideogram/Recraft
          // n>1, OpenAI-compatible hubs, …): land every extra image as its own sibling completed
          // job — primary-first, exactly like the async poll path's extraArtifactUrls fan-out.
          // The plan rides on the primary's completion update so a crash between the two (or
          // mid-fan-out) is resumed by the sweep rather than stranding paid images.
          const extras =
            result.images && result.images.length > 1 ? result.images.slice(1) : [];
          const ok = await this._lifecycle.completeJob(
            job,
            url,
            result.metadata,
            job.folderId,
            {
              rethrowStorageQuota: true,
              ...(extras.length ? { extraArtifactUrls: extras } : {}),
            },
          );
          if (!ok) throw new Error('Failed to store generated image');
          if (extras.length) {
            await this._lifecycle.landExtraArtifacts(job, extras, result.metadata);
          }
          return { jobId: job.id };
        }

        const submit =
          params.operation === 'audio'
            ? await adapter.generateAudio(promptStr, options)
            : await adapter.generateVideo(promptStr, options);

        // Sync providers return the finished artifact inline — complete immediately.
        if (submit.artifactUrl) {
          preserveCharge = true;
          await chargeAcceptedRun();
          const ok = await this._lifecycle.completeJob(job, submit.artifactUrl, submit.metadata, job.folderId, {
            rethrowStorageQuota: true,
          });
          if (!ok) throw new Error('Failed to store generated artifact');
          return { jobId: job.id };
        }

        // Persist the provider reference immediately after acceptance, BEFORE the
        // charge/cost writes and preserveCharge flag: a later cost-write failure is
        // non-fatal, and the accepted job must remain pollable under the returned local
        // id. If this attach write fails, no spend was recorded yet, so failJob's
        // reverseSpend path is a safe no-op.
        await this._lifecycle.attachProviderJob(job.id, submit.jobId, orgId);
        await chargeAcceptedRun();
        preserveCharge = true;
        return { jobId: job.id };
      } catch (err) {
        if (err instanceof UnknownCompletionError) {
          // The terminal completion is ambiguous (the row may already be completed
          // or recoverable from its stored artifact). Never fail/refund it here;
          // return the job id so the caller can observe the reconciled state.
          this._logger.warn(
            `Media studio job ${job.id} completion state unknown; leaving it for reconciliation: ${err.message}`,
          );
          return { jobId: job.id };
        }
        const original = err as Error;
        // completeJob already failed the job before rethrowing the storage 402;
        // failing it again would only overwrite the same row.
        const storageQuotaFailure =
          original instanceof HttpException &&
          original.getStatus() === HttpStatus.PAYMENT_REQUIRED;
        const failure = storageQuotaFailure
          ? original
          : original instanceof ProviderUpstreamError
            ? original
            : classifyUpstream(undefined, original.message) === 'quota'
              ? upstreamErrorFromBody(
                  {
                    domain: 'media',
                    providerId: provider,
                    providerName: adapter.name || provider,
                    operation: params.operation,
                  },
                  undefined,
                  original.message,
                )
              : original;
        if (!storageQuotaFailure) {
          await this._lifecycle.failJob(job, failure.message, {
            notify: false,
            ...(failure instanceof ProviderUpstreamError ? { kind: failure.kind } : {}),
            // Only a job that has not delivered an artifact is refunded. Storage
            // failures after provider completion keep the charge, matching the
            // lifecycle's own storage-failure path.
            reverseSpend: !preserveCharge,
          });
        }
        throw failure;
      }
    } finally {
      // Settled reservations are gone already; this releases only the pre-call
      // lease when admission succeeded but the job/provider call did not. A
      // failed spend-log write keeps the lease as a backstop (KAN-2360).
      if (reservationId && !preserveReservation) {
        await this._budget.releaseReservation(reservationId);
      }
    }
  }

  // Charge one accepted studio generation. The deterministic, job-keyed id is
  // also the reversal lookup key; write AIMediaJob.costUsd only after the charge
  // row exists so a ledger failure cannot be reversed into free headroom the org
  // never spent (KAN-1549). Returns whether the spend row was recorded.
  private async _chargeStudioRun(params: {
    orgId: string;
    userId: string;
    jobId: string;
    provider: string;
    model: string;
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
          provider: params.provider,
          model: params.model,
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
          `Studio spend recording failed for org ${params.orgId} (${params.provider}) (attempt ${attempt}/${SPEND_RECORD_ATTEMPTS}): ${(err as Error)?.message}`,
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
        `Studio job cost write failed (non-fatal) job=${params.jobId} (${params.provider}): ${(err as Error)?.message}`,
      );
    }
    return true;
  }

  // Lists recent jobs for the render queue. Drives completion on read so the queue
  // advances even where no public webhook can reach this instance (local dev / private
  // deploys); the media-jobs-poll cron is the backstop.
  async listJobs(orgId: string, provider: string, _version?: string, limit = 30) {
    const pending = await this._aiSettings.getMediaJobsByProvider(orgId, provider, limit);
    const drivable = pending.filter((j) => j.status === 'pending' || j.status === 'processing');
    // §3.3: bound the fan-out and singleFlight per job id so a concurrent webhook/cron
    // sweep and this read don't both drive (and both download) the same job at once.
    await mapWithConcurrency(drivable, LISTJOBS_DRIVE_CONCURRENCY, (j) =>
      singleFlight(`media-job:${j.id}`, () => this._lifecycle.processJob(j.id)).catch(() => undefined),
    );
    const jobs = await this._aiSettings.getMediaJobsByProvider(orgId, provider, limit);
    // M-03: batch-resolve File rows for all completed jobs in a single findMany,
    // then map back to jobs.
    const fileMap = await this._resolveFileMap(orgId, jobs);
    return jobs.map((j) => this._presentJob(j, fileMap));
  }

  // Org-scoped single-job read for the agent polling path. Like listJobs, it drives
  // completion on read so polling advances a pending/processing job even where no
  // public webhook can reach this instance (local dev / private deploys). The
  // refreshed row is then presented through the same File resolution as the queue,
  // so a completed job exposes the stored File id rather than a bare status.
  async getJob(orgId: string, jobId: string) {
    let job = await this._lifecycle.getJob(jobId, orgId);
    if (!job) return null;
    if (job.status === 'pending' || job.status === 'processing') {
      await singleFlight(`media-job:${job.id}`, () => this._lifecycle.processJob(job.id))
        .catch(() => undefined);
      const refreshed = await this._lifecycle.getJob(jobId, orgId);
      if (!refreshed) return null;
      job = refreshed;
    }
    const fileMap = await this._resolveFileMap(orgId, [job]);
    return this._presentJob(job, fileMap);
  }

  private async _resolveFileMap(
    orgId: string,
    jobs: AIMediaJob[],
  ): Promise<Map<string, StudioJobFile>> {
    const completedPaths = jobs
      .filter((j) => j.status === 'completed' && j.artifactUrl)
      .map((j) => j.artifactUrl!);
    if (completedPaths.length === 0) return new Map<string, StudioJobFile>();
    const files = (await this._fileService
      .getFilesByPaths(orgId, completedPaths)
      .catch(() => [])) as Array<{ path: string } & StudioJobFile>;
    return new Map(files.map((f) => [f.path, f]));
  }

  private _presentJob(job: AIMediaJob, fileMap: Map<string, StudioJobFile>) {
    // The pending `pending://` ref is internal and must never reach the client; only a
    // completed job has a real /files URL. Resolve the File row too: its id backs the
    // composer handoff ("Post"), and its content-classified `type` lets the queue render
    // the artifact by what it IS when a provider returns another content type.
    const completed = job.status === 'completed' && job.artifactUrl;
    const file = completed ? fileMap.get(job.artifactUrl!) : undefined;
    return {
      id: job.id,
      operation: job.operation,
      model: job.model,
      status: job.status,
      artifactUrl: completed ? job.artifactUrl : null,
      fileId: file?.id ?? null,
      fileType: file?.type ?? null,
      queueArtifact: !!file?.queueArtifactExpiresAt,
      metadata: presentMediaMetadata(file?.metadata),
      error: job.error || null,
      createdAt: job.createdAt,
    };
  }

  // Resolve a /files asset to a URL the provider can fetch (cloud → public URL, local →
  // media-directory URL). Mirrors the HeyGen/Replicate resolvers.
  private async _resolvePublicUrl(orgId: string, fileId: string): Promise<string> {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) {
      throw new ForbiddenException('File not found');
    }
    if (file.path.startsWith('https://')) return file.path;
    const { adapter } = await this._storage.resolveAdapterForFile(file, orgId);
    return adapter.getFileUrl(file.path);
  }

  // Agents often hand over an artifact URL (what they saw in a prior job result) rather
  // than a file id. Accept both: id first, then an exact match against the org's own
  // File paths — never pass an unknown external URL through to the provider.
  private async _resolveMediaInput(orgId: string, ref: string): Promise<string> {
    const file = await this._fileService.getFileById(orgId, ref).catch(() => null);
    if (file) return this._resolvePublicUrl(orgId, ref);
    if (/^https?:\/\//.test(ref)) {
      const [byPath] = await this._fileService
        .getFilesByPaths(orgId, [ref])
        .catch(() => [] as Array<{ id: string }>);
      if (byPath) return ref;
    }
    throw new ForbiddenException('File not found');
  }
}
