import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { ORG_PORTABILITY_JOB_TTL_HOURS } from './org-portability.types';
import {
  lowerFirst,
  orgPortabilityModelNames,
  orgPortabilityTablesWithoutOrganizationForeignKey,
} from './org-portability.domains';

export type OrgImportTransaction = Prisma.TransactionClient;

@Injectable()
export class OrgImportRepository {
  constructor(private readonly _prisma: PrismaService) {}

  createUploadJob(organizationId: string, ownerId: string, spoolPath: string) {
    return this._prisma.orgPortabilityJob.create({
      data: {
        organizationId,
        ownerId,
        kind: 'import',
        status: 'uploading',
        spoolPath,
        expiresAt: new Date(Date.now() + ORG_PORTABILITY_JOB_TTL_HOURS * 3_600_000),
      },
    });
  }

  getJob(id: string) {
    return this._prisma.orgPortabilityJob.findUnique({ where: { id } });
  }

  completedImport(organizationId: string, archiveSha256: string) {
    return this._prisma.orgPortabilityJob.findFirst({
      where: { organizationId, archiveSha256, kind: 'import', status: 'completed' },
    });
  }

  startValidation(id: string, archiveKeyCiphertext: string, progress: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'uploading' },
      data: { status: 'validating', archiveKeyCiphertext, progress, error: null },
    });
  }

  completeValidation(id: string, archiveSha256: string, progress: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'validating' },
      data: { status: 'ready', archiveSha256, progress, error: null },
    });
  }

  prepareCommit(id: string, progress: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'ready', archiveSha256: { not: null } },
      data: { status: 'pending', progress, error: null },
    });
  }

  claimValidationJob(id: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'validating', archiveKeyCiphertext: { not: null } },
      data: { error: null },
    });
  }

  claimProcessingJob(id: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'processing', archiveKeyCiphertext: { not: null } },
      data: { error: null },
    });
  }

  claimPendingJob(id: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'pending', archiveKeyCiphertext: { not: null } },
      data: { status: 'processing', error: null },
    });
  }

  updateProgress(id: string, progress: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id },
      data: { progress },
    });
  }

  resetValidationJob(id: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'validating' },
      data: { status: 'uploading', archiveKeyCiphertext: null },
    });
  }

  retryValidationJob(id: string, error: string, progress: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'validating' },
      data: {
        status: 'uploading',
        error,
        archiveKeyCiphertext: null,
        archiveSha256: null,
        progress,
      },
    });
  }

  resetPendingJob(id: string) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'pending' },
      data: { status: 'ready' },
    });
  }

  // Conditional on the import still being claimed; count 0 means it expired or failed meanwhile.
  completeJobInTransaction(tx: OrgImportTransaction, id: string, progress: Prisma.InputJsonValue) {
    return tx.orgPortabilityJob.updateMany({
      where: { id, kind: 'import', status: 'processing' },
      data: { status: 'completed', progress, spoolPath: null, archiveKeyCiphertext: null, error: null },
    });
  }

  failJob(id: string, error: string, progress?: Prisma.InputJsonValue) {
    return this._prisma.orgPortabilityJob.updateMany({
      where: { id, status: { in: ['uploading', 'validating', 'ready', 'pending', 'processing'] } },
      data: {
        status: 'failed',
        error,
        archiveKeyCiphertext: null,
        archiveSha256: null,
        spoolPath: null,
        ...(progress ? { progress } : {}),
      },
    });
  }

  /**
   * Lock the destination for the rest of the import transaction. `FOR UPDATE`
   * on the Organization row conflicts with the foreign-key `FOR KEY SHARE` lock
   * every destination insert/update needs, so ordinary writes either commit
   * before the revalidation or wait until the import commits. Tables without a
   * direct foreign key to Organization are locked explicitly.
   */
  async lockDestination(tx: OrgImportTransaction, organizationId: string) {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`,
    );
    const tables = orgPortabilityTablesWithoutOrganizationForeignKey()
      .map((table) => `"${table.replace(/"/g, '""')}"`)
      .join(', ');
    if (tables) {
      await tx.$executeRawUnsafe(`LOCK TABLE ${tables} IN SHARE ROW EXCLUSIVE MODE`);
    }
    return this.destination(organizationId, tx);
  }

  /**
   * Recheck the importing user's owner/admin membership under a row lock. A
   * concurrent demotion, disable or removal waits for the import commit; one
   * that already committed is rejected by this query.
   */
  async lockImporterMembership(
    tx: OrgImportTransaction,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        SELECT uo."id"
        FROM "UserOrganization" uo
        JOIN "AppRole" r ON r."id" = uo."roleId"
        WHERE uo."organizationId" = ${organizationId}
          AND uo."userId" = ${userId}
          AND uo."disabled" = false
          AND r."isSystem" = true
          AND r."key" IN ('owner', 'admin')
        FOR SHARE OF uo
      `,
    );
    return rows.length === 1;
  }

  async destination(
    organizationId: string,
    client: PrismaService | OrgImportTransaction = this._prisma,
  ) {
    const db = client as any;
    const organization = await client.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        setupCompletedAt: true,
        updatedAt: true,
        localStorageQuotaBytes: true,
      },
    });
    const storageProviders = await db.storageProviderConfig.findMany({
      where: { organizationId },
      select: { id: true, type: true },
    });
    const hasOnlySignupStorage = storageProviders.length === 1 && storageProviders[0].type === 'LOCAL';
    const nonEmptyDomains: string[] = [];
    for (const model of orgPortabilityModelNames()) {
      if (model === 'StorageProviderConfig' && hasOnlySignupStorage) continue;
      const delegate = lowerFirst(model);
      const where = {
        tags: { orgId: organizationId },
        watchedAccountMetric: { watchedAccount: { organizationId } },
        campaignNoteReaction: { note: { organizationId } },
      }[delegate] || { organizationId };
      const count = await db[delegate].count({ where });
      if (count > 0) nonEmptyDomains.push(model);
    }
    const usage = await db.file.aggregate({
      where: { organizationId, deletedAt: null },
      _sum: { fileSize: true },
    });
    return { organization, nonEmptyDomains, usedBytes: usage._sum.fileSize || 0 };
  }

  transaction<T>(work: (tx: OrgImportTransaction) => Promise<T>): Promise<T> {
    return this._prisma.$transaction(work, { timeout: 1_800_000, maxWait: 15_000 });
  }

  userById(tx: OrgImportTransaction, id: string) {
    return tx.user.findUnique({ where: { id }, select: { id: true, email: true, isSuperAdmin: true } });
  }

  /** The destination organization's actual owner, used for imported ownership fallbacks. */
  organizationOwner(tx: OrgImportTransaction, organizationId: string) {
    return tx.userOrganization.findFirst({
      where: {
        organizationId,
        disabled: false,
        roleRef: { key: 'owner', isSystem: true },
      },
      select: { userId: true, user: { select: { email: true } } },
    });
  }

  systemRoles(tx: OrgImportTransaction) {
    return tx.appRole.findMany({
      where: { organizationId: null, isSystem: true },
      select: { id: true, key: true },
    });
  }

  permissions(tx: OrgImportTransaction) {
    return tx.permission.findMany({ select: { id: true, resource: true, action: true } });
  }

  updateOrganization(tx: OrgImportTransaction, id: string, data: Prisma.OrganizationUpdateInput) {
    return tx.organization.update({ where: { id }, data });
  }

  createManyModel(tx: OrgImportTransaction, model: string, data: Record<string, unknown>[]) {
    return (tx as any)[model].createMany({ data });
  }

  defaultLocalProvider(tx: OrgImportTransaction, organizationId: string) {
    return tx.storageProviderConfig.findFirst({
      where: { organizationId, type: 'LOCAL' },
      select: { id: true },
    });
  }

  connectIntegrationWebhooks(tx: OrgImportTransaction, webhookId: string, integrationIds: string[]) {
    return tx.webhooks.update({
      where: { id: webhookId },
      data: { integrations: { connect: integrationIds.map((id) => ({ id })) } },
    });
  }
}
