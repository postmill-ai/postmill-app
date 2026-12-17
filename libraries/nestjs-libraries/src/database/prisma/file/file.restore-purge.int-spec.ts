import { inject, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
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
// had just been removed. Restore and purge now share the File row lock.
describe('File restore during retention purge (integration)', () => {
  const cutoff = new Date('2026-09-01T00:00:00Z');

  function makeService(removeFile: ReturnType<typeof vi.fn>) {
    const prisma = getTestPrisma(inject('dbUrl'));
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

  it('blocks a restore until an in-flight purge commits, then returns 404 instead of resurrecting the row', async () => {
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
      // removeFile only runs after the purge transaction has locked the row.
      await removalStarted;

      const restoreOutcome = service.restore(fileId, orgId).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );
      let restoreSettled = false;
      restoreOutcome.then(() => {
        restoreSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(restoreSettled).toBe(false);

      releaseRemoval();
      await expect(purge).resolves.toBe(1);
      const outcome = await restoreOutcome;

      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toBeInstanceOf(HttpException);
        expect((outcome.reason as HttpException).getStatus()).toBe(404);
      }
      expect(removeFile).toHaveBeenCalledTimes(1);
      expect(removeFile).toHaveBeenCalledWith(`/uploads/${orgId}/expired.png`);
      expect(await prisma.file.findUnique({ where: { id: fileId } })).toBeNull();
    } finally {
      releaseRemoval();
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('skips the object delete when a restore commits before the purge locks the row', async () => {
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
      expect(await prisma.file.findUnique({ where: { id: fileId } })).toMatchObject({
        id: fileId,
        deletedAt: null,
      });
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
