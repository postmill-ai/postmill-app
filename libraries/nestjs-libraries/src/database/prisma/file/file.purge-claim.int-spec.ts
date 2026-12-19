import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { FileRepository } from './file.repository';
import { FileService } from './file.service';

describe('File retention purge claim (integration)', () => {
  it('atomically refuses to restore a claimed row at the repository write', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `purge-claim-race-org-${suffix}`;
    const claimedId = `purge-claim-race-claimed-${suffix}`;
    const freeId = `purge-claim-race-free-${suffix}`;

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Purge claim race org' } });
      await prisma.file.createMany({
        data: [
          {
            id: claimedId,
            organizationId: orgId,
            name: 'claimed.png',
            path: `/uploads/${orgId}/claimed.png`,
            deletedAt: new Date('2026-08-01T00:00:00Z'),
            purgeClaimedAt: new Date('2026-09-02T00:00:00Z'),
          },
          {
            id: freeId,
            organizationId: orgId,
            name: 'free.png',
            path: `/uploads/${orgId}/free.png`,
            deletedAt: new Date('2026-08-01T00:00:00Z'),
          },
        ],
      });

      await expect(repository.restoreFile(orgId, claimedId)).resolves.toBeNull();
      const claimed = await prisma.file.findUnique({ where: { id: claimedId } });
      expect(claimed?.deletedAt).toEqual(new Date('2026-08-01T00:00:00Z'));

      const restored = await repository.restoreFile(orgId, freeId);
      expect(restored).toMatchObject({ id: freeId, deletedAt: null, purgeClaimedAt: null });

      // A claim update can only land while the row is still trashed.
      await expect(repository.claimExpiredTrashedFile(orgId, freeId, new Date())).resolves.toBe(false);
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('claims a manual delete before object removal so partial deletes cannot be restored', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `manual-delete-claim-org-${suffix}`;
    const fileId = `manual-delete-claim-file-${suffix}`;
    const primaryPath = `/uploads/${orgId}/video.mp4`;
    const thumbnailPath = `/uploads/${orgId}/video-thumb.jpg`;

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Manual delete claim org' } });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: orgId,
          name: 'video.mp4',
          path: primaryPath,
          thumbnail: thumbnailPath,
          deletedAt: new Date('2026-08-01T00:00:00Z'),
        },
      });

      const adapter = {
        type: 'LOCAL',
        removeFile: vi.fn(async (storagePath: string) => {
          if (storagePath === thumbnailPath) throw new Error('storage down');
        }),
      };
      const storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter, configId: null }),
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      };
      const service = new FileService(repository, storageService as any);

      // Primary object is removed, then the thumbnail delete fails: the row
      // stays trashed but must be durably claimed.
      await expect(service.deleteFile(orgId, fileId)).rejects.toMatchObject({ status: 502 });
      const partial = await prisma.file.findUnique({ where: { id: fileId } });
      expect(partial).toMatchObject({
        id: fileId,
        deletedAt: new Date('2026-08-01T00:00:00Z'),
      });
      expect(partial?.purgeClaimedAt).toBeInstanceOf(Date);
      expect(adapter.removeFile).toHaveBeenCalledWith(primaryPath);
      expect(adapter.removeFile).toHaveBeenCalledWith(thumbnailPath);

      // Restore must not turn the broken row live.
      await expect(service.restore(fileId, orgId)).rejects.toMatchObject({ status: 409 });
      const stillTrashed = await prisma.file.findUnique({ where: { id: fileId } });
      expect(stillTrashed?.deletedAt).toEqual(new Date('2026-08-01T00:00:00Z'));
      expect(stillTrashed?.purgeClaimedAt).toBeInstanceOf(Date);

      // Retrying the manual delete tolerates the already-absent primary,
      // removes the thumbnail, and hard-deletes the row.
      adapter.removeFile.mockImplementation(async (storagePath: string) => {
        if (storagePath === primaryPath) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
      });
      await expect(service.deleteFile(orgId, fileId)).resolves.toMatchObject({ id: fileId });
      await expect(prisma.file.findUnique({ where: { id: fileId } })).resolves.toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });

  it('keeps a partially deleted row non-restorable and finishes it on the next sweep', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new FileRepository(
      new PrismaRepository<'file'>(prisma as unknown as PrismaService),
      new PrismaRepository<'fileFolder'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgId = `purge-claim-org-${suffix}`;
    const fileId = `purge-claim-file-${suffix}`;
    const cutoff = new Date('2026-09-01T00:00:00Z');
    const primaryPath = `/uploads/${orgId}/video.mp4`;
    const thumbnailPath = `/uploads/${orgId}/video-thumb.jpg`;

    try {
      await prisma.organization.create({ data: { id: orgId, name: 'Purge claim org' } });
      await prisma.file.create({
        data: {
          id: fileId,
          organizationId: orgId,
          name: 'video.mp4',
          path: primaryPath,
          thumbnail: thumbnailPath,
          deletedAt: new Date('2026-08-01T00:00:00Z'),
        },
      });

      const adapter = {
        type: 'LOCAL',
        removeFile: vi.fn(async (storagePath: string) => {
          if (storagePath === thumbnailPath) throw new Error('storage down');
        }),
      };
      const storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter, configId: null }),
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      };
      const service = new FileService(repository, storageService as any);

      // Primary object is removed, then the thumbnail delete fails: the outer
      // catch keeps the trashed row, but its purge claim must persist.
      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
      const partial = await prisma.file.findUnique({ where: { id: fileId } });
      expect(partial).toMatchObject({
        id: fileId,
        deletedAt: new Date('2026-08-01T00:00:00Z'),
      });
      expect(partial?.purgeClaimedAt).toBeInstanceOf(Date);
      expect(adapter.removeFile).toHaveBeenCalledWith(primaryPath);
      expect(adapter.removeFile).toHaveBeenCalledWith(thumbnailPath);

      // Restore must not turn the broken row live.
      await expect(service.restore(fileId, orgId)).rejects.toMatchObject({ status: 409 });
      const stillTrashed = await prisma.file.findUnique({ where: { id: fileId } });
      expect(stillTrashed?.deletedAt).toEqual(new Date('2026-08-01T00:00:00Z'));
      expect(stillTrashed?.purgeClaimedAt).toBeInstanceOf(Date);

      // A later sweep retries the claimed row, tolerates the already-absent
      // primary, removes the thumbnail, and hard-deletes the row.
      adapter.removeFile.mockImplementation(async (storagePath: string) => {
        if (storagePath === primaryPath) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
      });
      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);
      await expect(prisma.file.findUnique({ where: { id: fileId } })).resolves.toBeNull();
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.$disconnect();
    }
  });
});
