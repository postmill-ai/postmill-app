import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { AIMediaJob } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import {
  effectiveQuotaLimit,
  getBillingMonthStart,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.limits';
import { acquireQuotaLock } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.lock';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';

dayjs.extend(utc);

const ORG_BUDGET_SELECT = {
  aiBudgetMonthlyCap: true,
  aiBudgetDailyCap: true,
  aiBudgetAlertThresholdPct: true,
} as const;

export interface CreateMediaJobData {
  id?: string;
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
}

/**
 * F4 in-flight predicate: video-export jobs that still hold an allowance slot.
 *
 * Stale `processing` rows are excluded: a crash between the `processing` claim
 * and the terminal update strands a local job (the 24h reaper — JOB_TIMEOUT_MS
 * in media-job-lifecycle.service.ts — only covers the external-provider path),
 * and without the cutoff such a row would hold an in-flight slot until it ages
 * out of the billing month (G2 mitigation).
 */
export function videoExportInFlightWhere(organizationId: string, from: Date) {
  const staleProcessingCutoff = dayjs.utc().subtract(24, 'hour').toDate();
  return {
    organizationId,
    creditType: 'video_export',
    createdAt: { gte: from },
    OR: [
      { status: { notIn: ['completed', 'failed', 'processing'] } },
      {
        status: 'processing',
        updatedAt: { gte: staleProcessingCutoff },
      },
    ],
  };
}

@Injectable()
export class AiSettingsRepository {
  constructor(
    private _aiSystemSettings: PrismaRepository<'aISystemSettings'>,
    private _aiSpendLog: PrismaRepository<'aISpendLog'>,
    private _aiSettingsAudit: PrismaRepository<'aISettingsAudit'>,
    private _aiBrandProfile: PrismaRepository<'aIBrandProfile'>,
    private _aiPromptTemplate: PrismaRepository<'aIPromptTemplate'>,
    private _aiMediaJob: PrismaRepository<'aIMediaJob'>,
    private _aiPromptLibraryItem: PrismaRepository<'aIPromptLibraryItem'>,
    private _aiContentIndex: PrismaRepository<'aIContentIndex'>,
    private _aiOrgProviderConfig: PrismaRepository<'aIOrgProviderConfig'>,
    private _organization: PrismaRepository<'organization'>,
    private _transaction: PrismaTransaction,
  ) {}

  // ── Org-wide AI budget ceiling (Organization.aiBudget*) ──
  getOrgBudget(organizationId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: organizationId },
      select: ORG_BUDGET_SELECT,
    });
  }

  updateOrgBudget(
    organizationId: string,
    data: Partial<{
      aiBudgetMonthlyCap: number | null;
      aiBudgetDailyCap: number | null;
      aiBudgetAlertThresholdPct: number | null;
    }>,
  ) {
    return this._organization.model.organization.update({
      where: { id: organizationId },
      data,
      select: ORG_BUDGET_SELECT,
    });
  }

  // ── AISystemSettings (singleton) ──
  getSystemSettings() {
    return this._aiSystemSettings.model.aISystemSettings.findUnique({
      where: { id: 'singleton' },
    });
  }

  upsertSystemSettings(data: Record<string, any>) {
    return this._aiSystemSettings.model.aISystemSettings.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton', ...data },
      update: data,
    });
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
    return this._aiSpendLog.model.aISpendLog.create({ data });
  }

  getSpendSummary(organizationId?: string, since?: Date) {
    return this._aiSpendLog.model.aISpendLog.groupBy({
      by: ['scope', 'provider'],
      where: {
        ...(organizationId ? { organizationId } : {}),
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      _sum: { costUsd: true, inputTokens: true, outputTokens: true },
    });
  }

  // ── AISettingsAudit ──
  getAuditLogs(limit = 100, offset = 0) {
    return this._aiSettingsAudit.model.aISettingsAudit.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    });
  }

  createAuditLog(data: { userId?: string; action: string; detail?: string }) {
    return this._aiSettingsAudit.model.aISettingsAudit.create({ data });
  }

  // ── AIBrandProfile ──
  getBrandProfile(organizationId: string, brandId?: string) {
    if (brandId) {
      return this._aiBrandProfile.model.aIBrandProfile.findFirst({
        where: { id: brandId, organizationId },
      });
    }
    return this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { organizationId, isDefault: true },
    });
  }

  async upsertBrandProfile(
    organizationId: string,
    data: Record<string, unknown>,
  ) {
    const existing = await this._aiBrandProfile.model.aIBrandProfile.findFirst({
      where: { organizationId, isDefault: true },
    });
    if (existing) {
      const { count } = await this._aiBrandProfile.model.aIBrandProfile.updateMany({
        where: { id: existing.id, organizationId },
        data,
      });
      if (count === 0) {
        return null;
      }
      return { ...existing, ...data };
    }
    return this._aiBrandProfile.model.aIBrandProfile.create({
      data: { organizationId, ...data, isDefault: true, name: 'Default Brand' },
    });
  }

  // ── AIPromptTemplate ──
  /**
   * Fetch prompt templates.
   * @param organizationId - `null` → return only global (org=null) templates;
   *                         `undefined` → return ALL templates (no filter);
   *                         a string → return templates for that org only.
   */
  getPromptTemplates(organizationId?: string | null) {
    const where: any = {};
    if (organizationId !== undefined) where.organizationId = organizationId;

    return this._aiPromptTemplate.model.aIPromptTemplate.findMany({ where });
  }

  /**
   * Fetch templates matching the org OR global (org=null) for resolution:
   * org → global → built-in constant.
   */
  getPromptTemplatesForResolution(organizationId: string) {
    return this._aiPromptTemplate.model.aIPromptTemplate.findMany({
      where: {
        OR: [
          { organizationId },
          { organizationId: null },
        ],
      },
    });
  }

  getPromptTemplate(organizationId: string | null, key: string) {
    if (organizationId === null) {
      return this._aiPromptTemplate.model.aIPromptTemplate.findUnique({
        where: { globalKey: key },
      });
    }

    return this._aiPromptTemplate.model.aIPromptTemplate.findUnique({
      where: { organizationId_key: { organizationId, key } },
    });
  }

  upsertPromptTemplate(
    organizationId: string | null,
    key: string,
    content: string,
  ) {
    if (organizationId === null) {
      return this._aiPromptTemplate.model.aIPromptTemplate.upsert({
        where: { globalKey: key },
        create: { organizationId: null, globalKey: key, key, content },
        update: { content, globalKey: key },
      });
    }

    return this._aiPromptTemplate.model.aIPromptTemplate.upsert({
      where: { organizationId_key: { organizationId, key } },
      create: { organizationId, globalKey: null, key, content },
      update: { content, globalKey: null },
    });
  }

  deletePromptTemplate(organizationId: string | null, key: string) {
    if (organizationId === null) {
      return this._aiPromptTemplate.model.aIPromptTemplate.delete({
        where: { globalKey: key },
      });
    }

    return this._aiPromptTemplate.model.aIPromptTemplate.delete({
      where: { organizationId_key: { organizationId, key } },
    });
  }

  // ── AIMediaJob ──
  createMediaJob(data: CreateMediaJobData) {
    return this._aiMediaJob.model.aIMediaJob.create({ data });
  }

  async createMediaJobIdempotently(data: CreateMediaJobData & { idempotencyKey: string }) {
    try {
      return await this.createMediaJob(data);
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      const existing = await this.getMediaJobByIdempotencyKey(
        data.organizationId,
        data.idempotencyKey,
      );
      if (!existing) throw err;
      return existing;
    }
  }

  getMediaJobByIdempotencyKey(organizationId: string, idempotencyKey: string) {
    return this._aiMediaJob.model.aIMediaJob.findUnique({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey } },
    });
  }

  /**
   * Create a charged video-export job only if the org has a free slot.
   *
   * The read-only entitlement gate ran before the controller reached this point,
   * so two concurrent requests can both pass it. This method takes the per-org
   * video-export permit, re-reads recorded credits + in-flight jobs, and inserts
   * the pending `AIMediaJob` inside the same transaction. The pending row is the
   * reservation: the next admission sees it and is refused.
   */
  async createMediaJobWithinVideoExportLimit(data: {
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
    if (!billingEnabled()) {
      return data.idempotencyKey
        ? this.createMediaJobIdempotently({ ...data, idempotencyKey: data.idempotencyKey })
        : this.createMediaJob(data);
    }

    try {
      return await this._transaction.model.$transaction(async (tx) => {
        await acquireQuotaLock(tx, data.organizationId, 'video_exports');

        // A replayed request owns the job it already created: return it before
        // admission so a retry at/over the cap cannot be refused with 402.
        if (data.idempotencyKey) {
          const existing = await tx.aIMediaJob.findUnique({
            where: {
              organizationId_idempotencyKey: {
                organizationId: data.organizationId,
                idempotencyKey: data.idempotencyKey,
              },
            },
          });
          if (existing) return existing;
        }

        const organization = await tx.organization.findUnique({
          where: { id: data.organizationId },
          select: { createdAt: true, subscription: true },
        });
        const subscription = organization?.subscription ?? null;
        const now = new Date();
        const limit = effectiveQuotaLimit(subscription, 'video_exports', now);
        // Match the entitlement gate's billing window: any subscription that is
        // not live (soft-deleted, lapsed dunning grace, or cancelAt past its 24h
        // slack) falls back to the org's own createdAt, so both gates count the
        // same credits rows (PermissionsService.calculateVideoExportAllowance).
        const anchor = isSubscriptionLive(subscription, now)
          ? subscription
          : null;
        const from = getBillingMonthStart(
          anchor?.createdAt ?? organization?.createdAt ?? now
        ).toDate();

        const [recorded, inFlight] = await Promise.all([
          tx.credits.aggregate({
            _sum: { credits: true },
            where: {
              organizationId: data.organizationId,
              type: 'video_export',
              createdAt: { gte: from },
            },
          }),
          tx.aIMediaJob.count({
            where: videoExportInFlightWhere(data.organizationId, from),
          }),
        ]);

        const used = recorded._sum.credits ?? 0;
        if (used + inFlight >= limit) {
          throw new QuotaExceededException('video_exports');
        }

        return tx.aIMediaJob.create({ data });
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2002' || !data.idempotencyKey) throw err;
      const existing = await this.getMediaJobByIdempotencyKey(
        data.organizationId,
        data.idempotencyKey,
      );
      if (!existing) throw err;
      return existing;
    }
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
    return this._aiMediaJob.model.aIMediaJob.update({
      where: { id, organizationId },
      // A failed row must never retain outstanding post-completion side effects (a
      // terminal `completed` write can commit and still throw before the caller fails
      // the row; without clearing, the reconciliation sweep could notify for a failed
      // job whose artifact was discarded).
      data: data.status === 'failed' ? { ...data, postCompletionState: null } : data,
    });
  }

  // Flag a pending chargeable render as owing a usage credit. `updateMany` makes
  // this idempotent and a no-op when the job is no longer pending or is already
  // flagged by a concurrent invocation.
  markMediaJobCreditDue(id: string) {
    return this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, status: 'pending', creditDueAt: null },
      data: { creditDueAt: new Date() },
    });
  }

  // Clear the credit-due flag once the usage credit is durably recorded.
  clearMediaJobCreditDue(organizationId: string, id: string) {
    return this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, creditDueAt: { not: null } },
      data: { creditDueAt: null },
    });
  }

  // Completed chargeable renders that still owe a usage credit. Only jobs that
  // carried `creditDueAt` through a failed post-completion insert are selected;
  // legacy and non-chargeable jobs never carry the flag. The sweep charges these
  // idempotently (Credits.jobId is unique per type) and clears the flag, so a
  // failed insert is repaired without re-rendering or double-charging.
  getUnmeteredCompletedRenderJobs(limit = 100) {
    return this._aiMediaJob.model.aIMediaJob.findMany({
      where: { status: 'completed', creditDueAt: { not: null } },
      orderBy: { creditDueAt: 'asc' },
      take: limit,
    });
  }

  async getMediaJobs(
    organizationId: string,
    limit = 50,
    opts: { status?: string; provider?: string; cursor?: string; designId?: string } = {}
  ): Promise<AIMediaJob[]> {
    // `[organizationId, status, createdAt]` and `[provider, createdAt]` are both
    // indexed, so filtering here stays index-backed.
    //
    // Two writers, two vocabularies: the async lifecycle writes 'completed',
    // while synchronous jobs (AiMediaService._persistJob) write 'done'. They
    // mean the same thing, so a 'completed' filter must match both.
    const statusWhere =
      opts.status === 'completed'
        ? { status: { in: ['completed', 'done'] } }
        : opts.status
          ? { status: opts.status }
          : {};
    const where: Record<string, any> = {
      organizationId,
      ...statusWhere,
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.designId ? { designId: opts.designId } : {}),
    };

    if (opts.cursor) {
      // Page with a keyset, not Prisma `cursor` + `skip`. The cursor row is
      // located by its *filtered* position, so if a worker moves the last job
      // of the previous page out of the filter (e.g. pending → processing),
      // `cursor` + `skip: 1` drops one more matching job and can end
      // pagination early. Resolve the cursor row first and anchor on its
      // (createdAt, id) tuple instead: it remains a valid boundary even after
      // its status changes, and a stale/forged/other-tenant id falls back to
      // the first page.
      const cursorJob = await this._aiMediaJob.model.aIMediaJob.findUnique({
        where: { id: opts.cursor, organizationId },
        select: { createdAt: true },
      });
      if (cursorJob) {
        where.AND = [
          {
            OR: [
              { createdAt: { lt: cursorJob.createdAt } },
              { createdAt: cursorJob.createdAt, id: { lt: opts.cursor } },
            ],
          },
        ];
      }
    }

    return this._aiMediaJob.model.aIMediaJob.findMany({
      where,
      // createdAt ties are real (a burst of jobs lands in the same ms), and an
      // unstable order makes cursor pagination skip/repeat rows — break them
      // with the id so every row has a fixed position.
      orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
      take: limit,
    });
  }

  async getMediaJobStatusCounts(organizationId: string) {
    const sevenDaysAgo = dayjs.utc().subtract(7, 'day').toDate();
    const [groups, failed7d] = await Promise.all([
      this._aiMediaJob.model.aIMediaJob.groupBy({
        by: ['status'],
        where: { organizationId },
        _count: { status: true },
      }),
      this._aiMediaJob.model.aIMediaJob.count({
        where: {
          organizationId,
          status: 'failed',
          createdAt: { gte: sevenDaysAgo },
        },
      }),
    ]);

    const counts: Record<string, number> = {};
    for (const g of groups) {
      counts[g.status] = g._count.status;
    }

    return {
      pending: counts['pending'] ?? 0,
      processing: counts['processing'] ?? 0,
      failed7d,
    };
  }

  getMediaJobsByProvider(organizationId: string, provider: string, limit = 50) {
    return this._aiMediaJob.model.aIMediaJob.findMany({
      where: { organizationId, provider },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  // F4: count video-export jobs still in flight within the billing window so the
  // VIDEO_EXPORTS entitlement gate can't be raced by concurrent renders (the
  // credit is only recorded after the async render completes).
  countInFlightVideoExports(organizationId: string, from: Date) {
    return this._aiMediaJob.model.aIMediaJob.count({
      where: videoExportInFlightWhere(organizationId, from),
    });
  }

  getMediaJobById(organizationId: string, id: string) {
    return this._aiMediaJob.model.aIMediaJob.findUnique({
      where: { id, organizationId },
    });
  }

  // Unscoped lookup used only by job-id-only entry points (webhook token verification,
  // Inngest render worker) that immediately validate ownership via the HMAC token or
  // the organizationId on the returned row. All other reads use `getMediaJobById`.
  getMediaJobByIdUnscoped(id: string) {
    return this._aiMediaJob.model.aIMediaJob.findUnique({ where: { id } });
  }

  // §3.1: atomically claim a status transition. `processJob` is check-then-act and
  // is driven concurrently from four uncoordinated paths (webhook, cron sweep,
  // drive-on-read listJobs, HeyGenService.getJob); a plain `update` lets two callers
  // both complete one job (double download/File row/notification). Callers proceed
  // only when this returns 1 — the row was still in one of `from` when we flipped it.
  //
  // `patch` rides along in the same conditional write, so a terminal transition that
  // carries the outcome (e.g. `completed` + artifactUrl, `failed` + error) lands
  // atomically with the status flip. A loser must not write the outcome it never owned.
  async claimMediaJobStatus(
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
  ): Promise<number> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, status: { in: from } },
      data: {
        ...(patch ?? {}),
        ...(to === 'failed' ? { postCompletionState: null } : {}),
        status: to,
        updatedAt: new Date(),
      },
    });
    return res.count;
  }

  // §3.1 crash-recovery: `_claimForCompletion` flips a job to the transient `landing`
  // state before downloading/storing; a process crash in that window strands the row in
  // `landing`, which the pending/processing-only sweep never re-selects (so it can't even
  // reach the 24h timeout). List rows stuck in `landing` since before `cutoff`; the
  // lifecycle service resumes each one according to what it had already persisted. The
  // `updatedAt < cutoff` guard means a job legitimately mid-completion (fast path) is
  // never reclaimed — `cutoff` is set well beyond the worst-case completeJob duration.
  // §6.2 crash-recovery: completed primary jobs whose extra-artifact fan-out never finished.
  // `extraBatchPending` is true only while a plan is outstanding, so this scan stays bounded
  // even against a large history of completed jobs.
  getPendingExtraArtifactBatches(limit = 20) {
    return this._aiMediaJob.model.aIMediaJob.findMany({
      where: { extraBatchPending: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  // Compare-and-swap on the durable batch plan: only the caller whose expected snapshot still
  // matches may move the batch to its next state, so a live completion racing the sweep can
  // never both finalize (and notify for) one batch.
  async claimExtraArtifactBatchState(
    organizationId: string,
    id: string,
    expectedJson: string,
    nextJson: string,
  ): Promise<boolean> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, extraBatchPending: true, extraArtifactsJson: expectedJson },
      data: { extraArtifactsJson: nextJson },
    });
    return res.count === 1;
  }

  // The batch is finalized (or unrecoverable): drop the plan so the sweep stops selecting it.
  async clearExtraArtifactBatch(organizationId: string, id: string): Promise<number> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, extraBatchPending: true },
      data: { extraArtifactsJson: null, extraBatchPending: false },
    });
    return res.count;
  }

  // KAN-2530: completed jobs whose post-completion side effects (ready notice and
  // video-thumbnail setup) still owe delivery. Constrained to `completed` so a failed or
  // otherwise terminal row with stale state never receives a success notice or thumbnail.
  // `postCompletionState` is non-null only while work is outstanding, so this scan stays
  // bounded even against a large completed history.
  getPendingPostCompletionJobs(limit = 20) {
    return this._aiMediaJob.model.aIMediaJob.findMany({
      where: { status: 'completed', postCompletionState: { not: null } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  // Compare-and-swap on the durable post-completion state so concurrent sweepers elect one
  // notifier. The expected snapshot must match the persisted state exactly.
  async claimPostCompletionState(
    organizationId: string,
    id: string,
    expectedState: string,
    nextState: string,
  ): Promise<boolean> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, postCompletionState: expectedState },
      data: { postCompletionState: nextState },
    });
    return res.count === 1;
  }

  // Clear the durable post-completion state only after its side effects have been delivered.
  async clearPostCompletionState(organizationId: string, id: string): Promise<number> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, postCompletionState: { not: null } },
      data: { postCompletionState: null },
    });
    return res.count;
  }

  async getStaleLandingJobs(cutoff: Date, limit = 100) {
    return this._aiMediaJob.model.aIMediaJob.findMany({
      where: { status: 'landing', updatedAt: { lt: cutoff } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  // §3.1 crash-recovery: atomically finalize a stale `landing` row from an artifact its
  // interrupted completion already wrote. Returns 1 only for the single caller that
  // flipped it out of `from`; concurrent sweepers see 0 and leave it alone.
  async completeMediaJobFromArtifact(
    organizationId: string,
    id: string,
    from: string[],
    artifactUrl: string,
    patch?: {
      extraArtifactsJson?: string;
      extraBatchPending?: boolean;
      postCompletionState?: string;
    },
  ): Promise<number> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, status: { in: from } },
      data: {
        status: 'completed',
        artifactUrl,
        error: null,
        ...(patch ?? {}),
      },
    });
    return res.count;
  }

  // §3.1 crash-recovery: atomically fail a stale `landing` row that cannot be
  // resumed (e.g. a local merge whose payload was consumed by GETDEL before the
  // crash). The error text is written in the same conditional transition, so a
  // concurrent sweeper that already resumed the row cannot be overwritten.
  async failMediaJobFromStatuses(
    organizationId: string,
    id: string,
    from: string[],
    error: string,
  ): Promise<number> {
    const res = await this._aiMediaJob.model.aIMediaJob.updateMany({
      where: { id, organizationId, status: { in: from } },
      data: { status: 'failed', error, postCompletionState: null },
    });
    return res.count;
  }

  // Pending/processing async jobs across all orgs for the polling sweep (§11.2).
  // §6.2 sweep-starvation: apply the per-org cap to the WHOLE eligible queue, not to a
  // fixed oldest-first candidate window. A `take: limit * 3` candidate pool let a single
  // org's backlog push every other org out of the sweep entirely — their rows were never
  // even loaded, so no per-org cap could admit them. The ROW_NUMBER() ranking below is
  // partitioned per organization, so a starved org's only job is selected however deep
  // another org's backlog is. Leftover slots after the capped pass are filled oldest-first
  // from the rest of the queue, so a queue owned by one org still drains at full width.
  // Each sweep reads and ranks every pending/processing row (the live queue, which the
  // sweep drains and the 24 h job timeout bounds); the (status, createdAt) index serves
  // the filter. The former take-limited query read the same rows to order them.
  async getPendingMediaJobs(limit = 100) {
    const perOrgCap = Math.max(1, Math.ceil(limit / 5));
    const capped = await this._aiMediaJob.$queryRaw<Array<{ id: string }>>`
      SELECT ranked."id"
      FROM (
        SELECT
          "id",
          "createdAt",
          ROW_NUMBER() OVER (
            PARTITION BY "organizationId" ORDER BY "createdAt" ASC, "id" ASC
          ) AS "rowNumber"
        FROM "AIMediaJob"
        WHERE "status" IN ('pending', 'processing')
      ) AS ranked
      WHERE ranked."rowNumber" <= ${perOrgCap}
      ORDER BY ranked."createdAt" ASC, ranked."id" ASC
      LIMIT ${limit}
    `;
    const cappedIds = capped.map((job) => job.id);
    // The capped pass covers every organization, so an empty result means the eligible
    // queue is empty — no need to probe for leftovers.
    if (cappedIds.length === 0) return [];
    const selected = await this._aiMediaJob.model.aIMediaJob.findMany({
      where: { id: { in: cappedIds } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    const remaining = limit - selected.length;
    if (remaining <= 0) return selected;

    const leftovers = await this._aiMediaJob.model.aIMediaJob.findMany({
      where: {
        status: { in: ['pending', 'processing'] },
        id: { notIn: cappedIds },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: remaining,
    });
    return [...selected, ...leftovers];
  }

  // ── AIPromptLibraryItem ──
  getPromptLibraryItems(organizationId: string) {
    return this._aiPromptLibraryItem.model.aIPromptLibraryItem.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  createPromptLibraryItem(data: {
    organizationId: string;
    title: string;
    content: string;
  }) {
    return this._aiPromptLibraryItem.model.aIPromptLibraryItem.create({ data });
  }

  deletePromptLibraryItem(id: string, organizationId: string) {
    return this._aiPromptLibraryItem.model.aIPromptLibraryItem.deleteMany({
      where: { id, organizationId },
    });
  }

  // ── AIContentIndex ──
  getContentIndexEntries(organizationId: string, sourceType: string, sourceId: string) {
    return this._aiContentIndex.model.aIContentIndex.findMany({
      where: { organizationId, sourceType, sourceId },
    });
  }

  createContentIndex(data: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    chunkIndex: number;
    contentHash: string;
    chunk?: string;
  }) {
    return this._aiContentIndex.model.aIContentIndex.create({ data });
  }

  /**
   * Deletes content index chunk rows for the given source.
   *
   * ⚠️ Embedded vectors are stored in an out-of-band AIContentEmbedding
   * side table created via raw SQL (§3.6). The raw-SQL FK must include
   * `ON DELETE CASCADE` referencing AIContentIndex.id — otherwise
   * orphaned embedding rows will be left behind when chunks are removed.
   * Verify the raw migration before shipping.
   */
  deleteContentIndexEntries(organizationId: string, sourceType: string, sourceId: string) {
    return this._aiContentIndex.model.aIContentIndex.deleteMany({
      where: { organizationId, sourceType, sourceId },
    });
  }

  upsertContentIndex(data: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    chunkIndex: number;
    contentHash: string;
    chunk?: string;
  }) {
    const { organizationId, sourceType, sourceId, chunkIndex, ...rest } = data;
    return this._aiContentIndex.model.aIContentIndex.upsert({
      where: {
        organizationId_sourceType_sourceId_chunkIndex: {
          organizationId,
          sourceType,
          sourceId,
          chunkIndex,
        },
      },
      create: data,
      update: rest,
    });
  }

  // ── AIOrgProviderConfig (BYOK scaffold) ──
  getOrgProviderConfigs(organizationId: string) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findMany({
      where: { organizationId },
    });
  }

  async getAllOrgIds(): Promise<string[]> {
    const rows = await this._aiOrgProviderConfig.model.aIOrgProviderConfig.findMany({
      select: { organizationId: true },
      distinct: ['organizationId'],
    });
    return rows.map((r) => r.organizationId);
  }

  getOrgProviderConfig(organizationId: string, identifier: string, version = 'v1') {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.findUnique({
      where: { organizationId_identifier_version: { organizationId, identifier, version } },
    });
  }

  upsertOrgProviderConfig(
    organizationId: string,
    identifier: string,
    data: {
      enabled?: boolean;
      credentials?: string;
      defaultModel?: string;
      reasoningModel?: string;
      extraConfig?: string;
    },
    version = 'v1',
  ) {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.upsert({
      where: { organizationId_identifier_version: { organizationId, identifier, version } },
      create: { organizationId, identifier, version, ...data },
      update: data,
    });
  }

  deleteOrgProviderConfig(organizationId: string, identifier: string, version = 'v1') {
    return this._aiOrgProviderConfig.model.aIOrgProviderConfig.delete({
      where: { organizationId_identifier_version: { organizationId, identifier, version } },
    });
  }
}
