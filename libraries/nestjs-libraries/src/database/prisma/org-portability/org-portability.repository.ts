import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import {
  ORG_PORTABILITY_BATCH_SIZE,
  ORG_PORTABILITY_CLAIM_STALE_MS,
  ORG_PORTABILITY_JOB_TTL_HOURS,
} from './org-portability.types';

const ORG_PORTABILITY_IDLE_STATUSES = ['ready', 'completed', 'failed'];
const ORG_PORTABILITY_ACTIVE_STATUSES = ['uploading', 'validating', 'pending', 'processing'];

// The File domain and the asset inventory must select exactly the same rows: a File row without a
// matching manifest entry makes the archive unimportable. Trash and Template Store submission
// renders are runtime-only files, so they are excluded from both.
const orgPortabilityFileWhere = (organizationId: string): Prisma.FileWhereInput => ({
  organizationId,
  deletedAt: null,
  AND: [{
    OR: [
      { metadata: { path: ['internal'], equals: Prisma.AnyNull } },
      { NOT: { metadata: { path: ['internal'], equals: 'design-submission' } } },
    ],
  }],
});

@Injectable()
export class OrgPortabilityRepository {
  constructor(private readonly _prisma: PrismaService) {}

  async isOwner(organizationId: string, ownerId: string): Promise<boolean> {
    const count = await this._prisma.userOrganization.count({
      where: {
        organizationId,
        userId: ownerId,
        disabled: false,
        roleRef: { key: 'owner', isSystem: true },
      },
    });
    return count === 1;
  }

  /**
   * Setup import is available to the organization's actual owners and admins.
   * Export stays actual-owner-only (it exposes organization data from Settings,
   * where members without the owner role have no UI entry point). Platform super
   * admins do not qualify through this check; they need an owner/admin membership
   * in the destination organization like everyone else.
   */
  async isOwnerOrAdmin(organizationId: string, userId: string): Promise<boolean> {
    const count = await this._prisma.userOrganization.count({
      where: {
        organizationId,
        userId,
        disabled: false,
        roleRef: { key: { in: ['owner', 'admin'] }, isSystem: true },
      },
    });
    return count === 1;
  }

  createExportJob(
    organizationId: string,
    ownerId: string,
    archiveKeyCiphertext: string,
    keyWrap: Prisma.InputJsonValue,
  ) {
    return this._prisma.orgPortabilityJob.create({
      data: {
        organizationId,
        ownerId,
        kind: 'export',
        progress: { keyWrap },
        archiveKeyCiphertext,
        expiresAt: new Date(Date.now() + ORG_PORTABILITY_JOB_TTL_HOURS * 3_600_000),
      },
    });
  }

  getJob(id: string) {
    return this._prisma.orgPortabilityJob.findUnique({ where: { id } });
  }

  getOwnedJob(organizationId: string, ownerId: string, id: string) {
    return this._prisma.orgPortabilityJob.findFirst({
      where: { id, organizationId, ownerId },
    });
  }

  listOwnedJobs(organizationId: string, ownerId: string) {
    return this._prisma.orgPortabilityJob.findMany({
      where: { organizationId, ownerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  spoolPaths() {
    return this._prisma.orgPortabilityJob.findMany({
      where: { spoolPath: { not: null } },
      select: { spoolPath: true },
    });
  }

  claimExportJob(id: string, claimToken: string) {
    const now = new Date();
    return this._prisma.orgPortabilityJob.updateMany({
      where: {
        id,
        kind: 'export',
        OR: [
          { status: 'pending' },
          { status: 'processing', updatedAt: { lt: new Date(now.getTime() - ORG_PORTABILITY_CLAIM_STALE_MS) } },
        ],
      },
      data: { status: 'processing', error: null, claimToken, updatedAt: now },
    });
  }

  // Token-scoped heartbeat for a live export worker. It extends the stale window without
  // letting a worker that lost ownership steal the claim back.
  renewExportClaim(id: string, claimToken: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'export', status: 'processing', claimToken },
      data: { updatedAt: new Date() },
    });
  }

  // Interrupted exports whose claim can no longer belong to a live worker. The caller
  // re-dispatches these so a crash between claim and completion cannot strand the job.
  staleExportJobs(staleBefore: Date, cursor?: string) {
    return this._prisma.orgPortabilityJob.findMany({
      where: {
        kind: 'export',
        status: 'processing',
        archiveKeyCiphertext: { not: null },
        updatedAt: { lt: staleBefore },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, updatedAt: true, expiresAt: true, claimToken: true },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });
  }

  // Conditional on the worker still holding the claim: a job expired, failed, or reclaimed
  // by another worker reports count 0 and the caller must discard its archive.
  completeExportJob(
    id: string,
    data: { spoolPath: string; archiveSha256: string; progress: Prisma.InputJsonValue },
    claimToken: string,
  ) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'export', status: 'processing', claimToken },
      data: {
        status: 'completed',
        spoolPath: data.spoolPath,
        archiveSha256: data.archiveSha256,
        archiveKeyCiphertext: null,
        claimToken: null,
        progress: data.progress,
        error: null,
        expiresAt: new Date(Date.now() + ORG_PORTABILITY_JOB_TTL_HOURS * 3_600_000),
      },
    });
  }

  failExportJob(id: string, error: string, claimToken: string | null) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, status: { in: ['pending', 'processing'] }, claimToken },
      data: { status: 'failed', error, archiveKeyCiphertext: null, claimToken: null },
    });
  }

  // A job in an active status keeps its spool and key past `expiresAt` while its worker or
  // uploader is still touching it; only once it has also been idle for a full TTL is it
  // treated as orphaned and expired. Each row is re-checked in its own guarded update so a
  // job that moves (e.g. ready -> pending) between the read and the write is left alone; the
  // update also pins the spoolPath that was read, so the caller only removes the file the row
  // held at the moment it became `expired`. Every completion is itself conditional on an
  // active status, so a row can never be both expired here and completed by a worker.
  async expireJobs(now: Date) {
    const staleBefore = new Date(now.getTime() - ORG_PORTABILITY_JOB_TTL_HOURS * 3_600_000);
    const where: Prisma.OrgPortabilityJobWhereInput = {
      expiresAt: { lt: now },
      OR: [
        { status: { in: ORG_PORTABILITY_IDLE_STATUSES } },
        { status: { in: ORG_PORTABILITY_ACTIVE_STATUSES }, updatedAt: { lt: staleBefore } },
      ],
    };
    const expired = [];
    let cursor: string | undefined;
    for (;;) {
      const jobs = await this._prisma.orgPortabilityJob.findMany({
        where: cursor ? { ...where, id: { gt: cursor } } : where,
        orderBy: { id: 'asc' },
        take: ORG_PORTABILITY_BATCH_SIZE,
      });
      for (const job of jobs) {
        const result = await this._prisma.orgPortabilityJob.updateMany({
          where: { ...where, id: job.id, spoolPath: job.spoolPath },
          data: { status: 'expired', archiveKeyCiphertext: null, claimToken: null },
        });
        if (result.count === 1) expired.push(job);
      }
      if (jobs.length < ORG_PORTABILITY_BATCH_SIZE) return expired;
      cursor = jobs[jobs.length - 1].id;
    }
  }

  // Expired rows keep their spoolPath until an unlink succeeds, so a filesystem
  // failure, a crash between the status write and the unlink, or a lost Inngest
  // retry still leaves a durable pointer for the next sweep to act on.
  expiredArchives(cursor?: string) {
    return this._prisma.orgPortabilityJob.findMany({
      where: {
        status: 'expired',
        spoolPath: { not: null },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });
  }

  clearExpiredArchive(id: string, spoolPath: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, status: 'expired', spoolPath },
      data: { spoolPath: null, error: null },
    });
  }

  recordExpiredArchiveFailure(id: string, spoolPath: string, error: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, status: 'expired', spoolPath },
      data: { error },
    });
  }

  organization(orgId: string) {
    return this._prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        id: true,
        name: true,
        description: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        region: true,
        postalCode: true,
        country: true,
        phone: true,
        primaryContactName: true,
        primaryContactEmail: true,
        streakSince: true,
        shortlink: true,
        activeContentPackIdentifier: true,
        aiBudgetMonthlyCap: true,
        aiBudgetDailyCap: true,
        aiBudgetAlertThresholdPct: true,
      },
    });
  }

  members(orgId: string) {
    return this._prisma.userOrganization.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        userId: true,
        roleId: true,
        disabled: true,
        createdAt: true,
        roleRef: { select: { key: true } },
        user: {
          select: {
            id: true,
            email: true,
            providerName: true,
            profile: {
              select: {
                name: true,
                lastName: true,
                bio: true,
                avatarUrl: true,
                pictureId: true,
                timezone: true,
                preferredLanguage: true,
              },
            },
            notificationPreference: {
              select: { masters: true, categories: true, digestFrequency: true },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    });
  }

  customRoles(orgId: string) {
    return this._prisma.appRole.findMany({
      where: { organizationId: orgId, isSystem: false },
      select: {
        id: true,
        key: true,
        name: true,
        description: true,
        isSystem: true,
        createdAt: true,
        updatedAt: true,
        permissions: {
          select: { permission: { select: { resource: true, action: true } } },
        },
      },
      orderBy: { id: 'asc' },
    });
  }

  async modelBatch(model: string, orgId: string, cursor?: string) {
    const delegate = (this._prisma as any)[model];
    const where = model === 'file'
      ? orgPortabilityFileWhere(orgId)
      : model === 'fileUsageEvent'
        ? { organizationId: orgId, file: { is: orgPortabilityFileWhere(orgId) } }
        : {
          tags: { orgId },
          watchedAccountMetric: { watchedAccount: { organizationId: orgId } },
          campaignNoteReaction: { note: { organizationId: orgId } },
        }[model] || { organizationId: orgId };
    return delegate.findMany({
      where,
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
  }

  async integrationWebhookPairs(orgId: string) {
    const webhooks = await this._prisma.webhooks.findMany({
      where: { organizationId: orgId },
      select: { id: true, integrations: { select: { id: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
    return webhooks.flatMap((webhook) => webhook.integrations.map((integration) => ({
      webhookId: webhook.id,
      integrationId: integration.id,
    })));
  }

  async relatedBatch(model: string, orgId: string, cursor?: string) {
    if (model === 'tagsPosts' || model === 'appRolePermission') {
      const first = model === 'tagsPosts' ? 'postId' : 'roleId';
      const second = model === 'tagsPosts' ? 'tagId' : 'permissionId';
      const relation = model === 'tagsPosts' ? { tag: { orgId } } : { role: { organizationId: orgId } };
      return (this._prisma as any)[model].findMany({
        where: relation,
        orderBy: [{ [first]: 'asc' }, { [second]: 'asc' }],
        take: ORG_PORTABILITY_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { [`${first}_${second}`]: JSON.parse(cursor) } } : {}),
      });
    }
    const relation = {
      postCommentRead: { post: { organizationId: orgId } },
      notificationRead: { notification: { organizationId: orgId } },
      notificationDelivery: { notification: { organizationId: orgId } },
    }[model];
    if (!relation) throw new Error(`Unsupported portability relation ${model}`);
    return (this._prisma as any)[model].findMany({
      where: relation,
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
  }

  files(orgId: string) {
    return this._prisma.file.findMany({
      where: orgPortabilityFileWhere(orgId),
      orderBy: { id: 'asc' },
    });
  }

  brandFonts(orgId: string) {
    return this._prisma.aIBrandProfile.findMany({
      where: { organizationId: orgId },
      select: { id: true, customFonts: true },
      orderBy: { id: 'asc' },
    });
  }
}
