import { inject } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { StorageRepository } from './storage.repository';

// Regression coverage for KAN-2719: a LOCAL source on a local-disk platform
// owns platform-base files whose provenance is NULL as well as legacy rows
// stamped with the LOCAL config id. Prisma rejects NULL in an `in` list, and
// SQL `IN (NULL, id)` never matches NULL, so the predicate must use an OR.
describe('StorageRepository — LOCAL source media selection (integration)', () => {
  it('counts and pages NULL-provenance rows for a LOCAL source on a local-disk platform', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;
    const repo = new StorageRepository(
      new PrismaRepository<'storageProviderConfig'>(asService),
      new PrismaRepository<'fileFolder'>(asService),
      new PrismaRepository<'file'>(asService),
      new PrismaRepository<'organization'>(asService)
    );

    const previousStorageProvider = process.env.STORAGE_PROVIDER;
    delete process.env.STORAGE_PROVIDER;
    const org = await prisma.organization.create({
      data: { name: 'local-source-int' },
    });
    const otherOrg = await prisma.organization.create({
      data: { name: 'local-source-other-int' },
    });

    try {
      const local = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.LOCAL,
          name: 'Local',
        },
      });
      const cloud = await prisma.storageProviderConfig.create({
        data: {
          organizationId: org.id,
          type: StorageProviderType.S3,
          name: 'Cloud',
        },
      });

      const expectedIds = [
        'file-null-1',
        'file-null-2',
        'file-local-1',
        'file-local-trashed',
      ];
      await prisma.file.createMany({
        data: [
          {
            id: expectedIds[0],
            organizationId: org.id,
            name: 'null-1.png',
            path: '/uploads/null-1.png',
            fileSize: 100,
            storageProviderId: null,
          },
          {
            id: expectedIds[1],
            organizationId: org.id,
            name: 'null-2.png',
            path: '/uploads/null-2.png',
            fileSize: 200,
            storageProviderId: null,
          },
          {
            id: expectedIds[2],
            organizationId: org.id,
            name: 'local-1.png',
            path: '/uploads/local-1.png',
            fileSize: 300,
            storageProviderId: local.id,
          },
          {
            id: expectedIds[3],
            organizationId: org.id,
            name: 'local-trashed.png',
            path: '/uploads/local-trashed.png',
            fileSize: 400,
            storageProviderId: local.id,
            deletedAt: new Date(),
          },
          {
            id: 'file-cloud-1',
            organizationId: org.id,
            name: 'cloud-1.png',
            path: '/uploads/cloud-1.png',
            fileSize: 500,
            storageProviderId: cloud.id,
          },
          {
            id: 'file-other-org',
            organizationId: otherOrg.id,
            name: 'other-org.png',
            path: '/uploads/other-org.png',
            fileSize: 600,
            storageProviderId: null,
          },
        ],
      });

      const source = { id: local.id, type: StorageProviderType.LOCAL };

      await expect(repo.countSourceMedia(org.id, source)).resolves.toEqual({
        count: expectedIds.length,
        totalBytes: BigInt(1000),
      });

      const firstPage = await repo.findSourceMediaPage(
        org.id,
        source,
        undefined,
        2
      );
      expect(firstPage).toHaveLength(2);
      const secondPage = await repo.findSourceMediaPage(
        org.id,
        source,
        firstPage[firstPage.length - 1].id,
        10
      );
      expect(secondPage).toHaveLength(2);
      expect(
        [...firstPage, ...secondPage].map((file) => file.id).sort()
      ).toEqual([...expectedIds].sort());
    } finally {
      await prisma.organization.deleteMany({
        where: { id: { in: [org.id, otherOrg.id] } },
      });
      await prisma.$disconnect();
      if (previousStorageProvider === undefined) {
        delete process.env.STORAGE_PROVIDER;
      } else {
        process.env.STORAGE_PROVIDER = previousStorageProvider;
      }
    }
  });
});
