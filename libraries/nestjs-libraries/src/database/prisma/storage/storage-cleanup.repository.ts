import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

type CleanupDb = Prisma.TransactionClient | PrismaService;

type PageOptions = {
  cursor?: string;
  take: number;
};

/**
 * Data access for durable storage-object cleanup (KAN-1168).
 *
 * Like RetentionRepository / DeletionService this is a sanctioned cross-table
 * maintenance exception: the rows describe objects owned by an organization
 * that is about to disappear, so they cannot live behind a domain repository
 * that is scoped to that organization.
 */
@Injectable()
export class StorageCleanupRepository {
  constructor(private readonly _prisma: PrismaService) {}

  /**
   * One keyset page of organization File rows. Callers walk pages by passing
   * the previous page's last id as `cursor`; the transaction holds all rows
   * still, so this is a stable snapshot without loading the whole library at
   * once (KAN-2489).
   */
  findOrganizationFiles(
    orgId: string,
    db: CleanupDb = this._prisma,
    { cursor, take }: PageOptions = { take: 200 },
  ) {
    return db.file.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        metadata: true,
        storageProviderId: true,
      },
      orderBy: { id: 'asc' },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
  }

  findOrganizationSubmissions(
    orgId: string,
    db: CleanupDb = this._prisma,
    { cursor, take }: PageOptions = { take: 100 },
  ) {
    return db.templateStoreSubmission.findMany({
      where: { organizationId: orgId },
      select: { id: true, archivePath: true, renders: true },
      orderBy: { id: 'asc' },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
  }

  /**
   * Resolve which of a bounded page's render file ids still belong to this
   * organization. Avoids a full-organization file-id Set in memory when
   * TemplateStoreSubmission rows are paged.
   */
  async findExistingOrganizationFileIds(
    orgId: string,
    ids: string[],
    db: CleanupDb = this._prisma,
  ): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await db.file.findMany({
      where: { organizationId: orgId, id: { in: ids } },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async createTasks(
    tasks: Prisma.StorageCleanupTaskCreateManyInput[],
    db: CleanupDb = this._prisma,
  ): Promise<number> {
    if (!tasks.length) return 0;
    const result = await db.storageCleanupTask.createMany({
      data: tasks,
      skipDuplicates: true,
    });
    return result.count;
  }

  /**
   * Due retries, newest work first. Ordering by `attempts` puts never-attempted
   * rows ahead of rows that keep failing (revoked BYO credentials), so permanent
   * failures cannot crowd out fresh erasures for days.
   */
  findPending(now: Date, limit: number) {
    return this._prisma.storageCleanupTask.findMany({
      where: { nextAttemptAt: { lte: now } },
      orderBy: [{ attempts: 'asc' }, { nextAttemptAt: 'asc' }],
      take: limit,
    });
  }

  /**
   * A bounded batch of an organization's cleanup rows for immediate post-commit
   * processing. Anything beyond the batch stays queued for the retention sweep.
   */
  findOrganizationTasks(orgId: string, limit?: number) {
    return this._prisma.storageCleanupTask.findMany({
      where: { organizationId: orgId },
      orderBy: [{ attempts: 'asc' }, { nextAttemptAt: 'asc' }],
      ...(limit === undefined ? {} : { take: limit }),
    });
  }

  countOrganizationTasks(orgId: string) {
    return this._prisma.storageCleanupTask.count({
      where: { organizationId: orgId },
    });
  }

  countAll() {
    return this._prisma.storageCleanupTask.count();
  }

  /**
   * Delete only if the row still exists. Concurrent workers (an immediate
   * organization-deletion cleanup and the retention sweep, or two sweeps) can
   * select the same task; deleteMany returns count 0 instead of P2025 so an
   * already-completed task cannot abort the rest of the batch.
   */
  async deleteTask(id: string): Promise<number> {
    const result = await this._prisma.storageCleanupTask.deleteMany({
      where: { id },
    });
    return result.count;
  }

  /**
   * Update only if another worker has not already deleted the row. A count of
   * 0 means the task is already processed and no retry should be scheduled.
   */
  async markFailed(
    id: string,
    lastError: string,
    nextAttemptAt: Date,
  ): Promise<number> {
    const result = await this._prisma.storageCleanupTask.updateMany({
      where: { id },
      data: {
        attempts: { increment: 1 },
        lastError,
        nextAttemptAt,
      },
    });
    return result.count;
  }
}
