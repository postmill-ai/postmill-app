import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

type CleanupDb = Prisma.TransactionClient | PrismaService;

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

  findOrganizationFiles(orgId: string, db: CleanupDb = this._prisma) {
    return db.file.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        metadata: true,
        storageProviderId: true,
      },
    });
  }

  findOrganizationSubmissions(orgId: string, db: CleanupDb = this._prisma) {
    return db.templateStoreSubmission.findMany({
      where: { organizationId: orgId },
      select: { id: true, archivePath: true, renders: true },
    });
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

  findOrganizationTasks(orgId: string) {
    return this._prisma.storageCleanupTask.findMany({
      where: { organizationId: orgId },
      orderBy: [{ attempts: 'asc' }, { nextAttemptAt: 'asc' }],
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
