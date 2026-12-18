import { describe, expect, inject, it, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { FileRepository } from './file.repository';
import { FileService } from './file.service';

// Regression test for KAN-2355: the retention sweep used to check the row,
// delete the storage object and only then conditionally delete the row, so a
// restore committing in that window could leave a live File row whose bytes
// had just been removed. KAN-2400 persists a purge claim before any object is
// removed and restore refuses claimed rows, so an in-flight purge always wins
// over a concurrent restore for the same row.
describe('File restore during retention purge (integration)', () => {
  const cutoff = new Date('2026-09-01T00:00:00Z');

  function makeService(removeFile: ReturnType<typeof vi.fn>) {
    const dbUrl = (inject as unknown as (key: string) => string)('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const asService = prisma as unknown as PrismaService;
    const repository = new FileRepository(
      new PrismaRepository<'file'>(asService),
      new PrismaRepository<'fileFolder' | 'design'>(asService),
      new PrismaTransaction(asService),
    );
    const storageService = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { type: 'S3', removeFile },
        configId: 'byo-config',
      }),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    };
    const service = new FileService(repository, storageService as never);
    return { prisma, service };
  }

  it('refuses a restore while the purge claim is in flight, then completes the purge without leaving a live row', async () => {
    let signalRemovalStarted!: () => void;
    const removalStarted = new Promise<void>((resolve) => {
      signalRemovalStarted = resolve;
    });
    let releaseRemoval!: () => void;
    const removalReleased = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    const removeFile = vi.fn(async () => {
      signalRemovalStarted();
      await removalReleased;
    });
    const { prisma, service } = makeService(removeFile);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `restore-purge-org-${suffix}`;
    const fileId = `restore-purge-file-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: orgId, name: 'Restore purge org' },
      });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: orgId,
          name: 'expired.png',
          path: `/uploads/${orgId}/expired.png`,
          deletedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });

      const purge = service.purgeSoftDeletedFiles(cutoff);
      // removeFile only runs after the purge has persisted its claim.
      await removalStarted;

      // The claim is already durable while the object delete is still in
      // flight, so restore is refused instead of resurrecting the row.
      const restoreError = await service.restore(fileId, orgId).catch((err) => err);
      expect(restoreError).toBeInstanceOf(ConflictException);
      expect(restoreError).toMatchObject({
        status: 409,
        message: 'This file is being permanently deleted and can no longer be restored',
      });

      releaseRemoval();
      await expect(purge).resolves.toBe(1);

      expect(removeFile).toHaveBeenCalledTimes(1);
      expect(removeFile).toHaveBeenCalledWith(`/uploads/${orgId}/expired.png`);
      expect(await prisma.file.findUnique({ where: { id: fileId } })).toBeNull();
    } finally {
      releaseRemoval();
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('skips the object delete when a restore commits before the purge claims the row', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { prisma, service } = makeService(removeFile);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `restore-first-org-${suffix}`;
    const fileId = `restore-first-file-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: orgId, name: 'Restore first org' },
      });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: orgId,
          name: 'restored.png',
          path: `/uploads/${orgId}/restored.png`,
          deletedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });

      await expect(service.restore(fileId, orgId)).resolves.toMatchObject({
        id: fileId,
        deletedAt: null,
      });
      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

      expect(removeFile).not.toHaveBeenCalled();
      const row = await prisma.file.findUnique({ where: { id: fileId } });
      expect(row).toMatchObject({ id: fileId, deletedAt: null });
      expect(row?.purgeClaimedAt).toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
