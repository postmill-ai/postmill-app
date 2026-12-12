import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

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

  findOrganizationFiles(orgId: string) {
    return this._prisma.file.findMany({
      where: { organizationId: orgId },
      select: { id: true, path: true, folderId: true },
    });
  }

  findOrganizationSubmissions(orgId: string) {
    return this._prisma.templateStoreSubmission.findMany({
      where: { organizationId: orgId },
      select: { id: true, archivePath: true, renders: true },
    });
  }

  async createTasks(
    tasks: Prisma.StorageCleanupTaskCreateManyInput[],
  ): Promise<number> {
    if (!tasks.length) return 0;
    const result = await this._prisma.storageCleanupTask.createMany({
      data: tasks,
      skipDuplicates: true,
    });
    return result.count;
  }

  findPending(now: Date, limit: number) {
    return this._prisma.storageCleanupTask.findMany({
      where: { nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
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
