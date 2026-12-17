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

  deleteTask(id: string) {
    return this._prisma.storageCleanupTask.delete({ where: { id } });
  }

  markFailed(id: string, lastError: string, nextAttemptAt: Date) {
    return this._prisma.storageCleanupTask.update({
      where: { id },
      data: {
        attempts: { increment: 1 },
        lastError,
        nextAttemptAt,
      },
    });
  }
}
