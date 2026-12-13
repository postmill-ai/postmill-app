import { Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { libraryVisibilityClauses } from './file.repository';

export type FileUsageAction = 'insert' | 'replace' | 'open_in_designer';
export type FileUsageRecordResult = 'recorded' | 'replayed' | 'missing' | 'conflict';

@Injectable()
export class FileUsageRepository {
  constructor(
    private _file: PrismaRepository<'file'>,
    private _fileUsageEvent: PrismaRepository<'fileUsageEvent'>,
    private _transaction: PrismaTransaction
  ) {}

  private async _existingResult(
    org: string,
    fileId: string,
    action: FileUsageAction,
    actionId: string
  ): Promise<FileUsageRecordResult | null> {
    const existing = await this._fileUsageEvent.model.fileUsageEvent.findUnique({
      where: { organizationId_actionId: { organizationId: org, actionId } },
      select: { fileId: true, action: true },
    });
    if (!existing) return null;
    return existing.fileId === fileId && existing.action === action ? 'replayed' : 'conflict';
  }

  async record(
    org: string,
    fileId: string,
    action: FileUsageAction,
    actionId: string
  ): Promise<FileUsageRecordResult> {
    const existing = await this._existingResult(org, fileId, action, actionId);
    if (existing) return existing;

    const usedAt = new Date();
    try {
      return await this._transaction.model.$transaction(async (tx) => {
        const file = await tx.file.findFirst({
          where: {
            id: fileId,
            organizationId: org,
            deletedAt: null,
            AND: libraryVisibilityClauses(),
          },
          select: { id: true },
        });
        if (!file) return 'missing';

        await tx.fileUsageEvent.create({
          data: { organizationId: org, fileId, action, actionId, usedAt },
        });
        await tx.file.updateMany({
          where: { id: fileId, organizationId: org },
          data: { usageCount: { increment: 1 } },
        });
        await tx.file.updateMany({
          where: {
            id: fileId,
            organizationId: org,
            OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: usedAt } }],
          },
          data: { lastUsedAt: usedAt },
        });
        return 'recorded';
      });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      return (await this._existingResult(org, fileId, action, actionId)) || 'conflict';
    }
  }
}
