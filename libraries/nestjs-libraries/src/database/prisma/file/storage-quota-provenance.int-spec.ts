import { inject } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { FileRepository } from './file.repository';
import { FileService } from './file.service';

// Regression coverage for KAN-2357: hosted quota provenance must come from
// File.storageProviderId (not folder ancestry), and only an org with current
// BYO entitlement can exclude provider-backed bytes.
describe('Storage quota — BYO provenance and entitlement (integration)', () => {
  it('keeps BYO bytes excluded after a forced folder delete while entitled, and counts them after downgrade', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;

    const fileRepository = new FileRepository(
      new PrismaRepository<'file'>(asService),
      new PrismaRepository<'fileFolder' | 'design'>(asService),
      new PrismaTransaction(asService)
    );
    const fileService = new FileService(fileRepository, {} as never);

    const org = await prisma.organization.create({
      data: { name: 'quota-provenance-int' },
    });

    try {
      const local = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.LOCAL,
          name: 'Local',
        },
      });
      const byo = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.S3,
          name: 'BYO',
        },
      });

      const byoRoot = await prisma.fileFolder.create({
        data: {
          organizationId: org.id,
          name: 'BYO root',
          storageProviderId: byo.id,
        },
      });
      const byoChild = await prisma.fileFolder.create({
        data: {
          organizationId: org.id,
          parentId: byoRoot.id,
          name: 'BYO child',
        },
      });

      await prisma.file.createMany({
        data: [
          {
            organizationId: org.id,
            name: 'byo-root.png',
            path: 'byo-root.png',
            fileSize: 300,
            folderId: byoRoot.id,
            storageProviderId: byo.id,
          },
          {
            organizationId: org.id,
            name: 'byo-child.png',
            path: 'byo-child.png',
            fileSize: 200,
            folderId: byoChild.id,
            storageProviderId: byo.id,
          },
          {
            organizationId: org.id,
            name: 'platform.png',
            path: 'platform.png',
            fileSize: 100,
            folderId: null,
            storageProviderId: null,
          },
          {
            organizationId: org.id,
            name: 'local.png',
            path: 'local.png',
            fileSize: 50,
            folderId: null,
            storageProviderId: local.id,
          },
          {
            organizationId: org.id,
            name: 'trashed-byo.png',
            path: 'trashed-byo.png',
            fileSize: 999,
            folderId: byoRoot.id,
            storageProviderId: byo.id,
            deletedAt: new Date(),
          },
        ],
      });

      await expect(
        fileRepository.getStorageBytes(org.id, { byoEntitled: true })
      ).resolves.toBe(150);
      await expect(
        fileRepository.getStorageBytes(org.id, { byoEntitled: false })
      ).resolves.toBe(650);

      // Force-deleting the mount root and its (now re-parented) child unfiles
      // both BYO rows (folderId -> NULL), but their storageProviderId stays on BYO.
      await fileService.deleteFolder(org.id, byoRoot.id, true);
      await fileService.deleteFolder(org.id, byoChild.id, true);

      const byoRows = await prisma.file.findMany({
        where: {
          organizationId: org.id,
          name: { in: ['byo-root.png', 'byo-child.png'] },
        },
        select: { folderId: true, storageProviderId: true },
      });
      expect(byoRows).toHaveLength(2);
      expect(byoRows.every((row) => row.folderId === null)).toBe(true);
      expect(byoRows.every((row) => row.storageProviderId === byo.id)).toBe(
        true
      );

      // Entitled: still hosted-only (150), not inflated by the unfiled BYO bytes.
      await expect(
        fileRepository.getStorageBytes(org.id, { byoEntitled: true })
      ).resolves.toBe(150);
      // Downgraded/unentitled: every live byte counts against the hosted cap.
      await expect(
        fileRepository.getStorageBytes(org.id, { byoEntitled: false })
      ).resolves.toBe(650);
    } finally {
      await prisma.organization.deleteMany({ where: { id: org.id } });
      await prisma.$disconnect();
    }
  });
});
