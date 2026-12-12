import { inject, vi } from 'vitest';
import { StorageProviderType } from '@prisma/client';

// ioRedis is only touched by the best-effort defaults-cache invalidation.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    keys: vi.fn().mockResolvedValue([]),
    del: vi.fn().mockResolvedValue(0),
  },
}));

import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OrgMediaProviderSettingsRepository } from './org-media-provider-settings.repository';
import { OrgMediaProviderSettingsService } from './org-media-provider-settings.service';
import { VIRTUAL_LOCAL_STORAGE_PROVIDER_ID } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';

function makeService(
  prisma: ReturnType<typeof getTestPrisma>,
  storageConfigs: Array<{ id: string }>,
) {
  const repository = new OrgMediaProviderSettingsRepository(
    new PrismaRepository<'mediaProviderConfig'>(
      prisma as unknown as PrismaService,
    ),
  );
  const encryption = {
    encrypt: vi.fn((value: string) => `enc(${value})`),
    decrypt: vi.fn((value: string) => value.replace(/^enc\((.*)\)$/, '$1')),
  };
  const resolution = {
    resolveMedia: vi.fn().mockReturnValue({}),
    latestActiveVersion: vi.fn().mockReturnValue('v1'),
    resolveWriteVersion: vi.fn(
      (_domain: string, _identifier: string, version?: string) => version ?? 'v1',
    ),
    invalidate: vi.fn(),
  };
  const fileService = {
    findFoldersByParent: vi.fn().mockResolvedValue([]),
    createFolder: vi.fn(),
    getFolder: vi.fn(),
  };
  const storageService = {
    getProviderConfigs: vi.fn().mockResolvedValue(storageConfigs),
  };
  const defaultsSeed = { seedUnset: vi.fn().mockResolvedValue(undefined) };
  const kernel = { listManifests: vi.fn().mockReturnValue([]) };

  return new OrgMediaProviderSettingsService(
    repository,
    encryption as never,
    resolution as never,
    fileService as never,
    storageService as never,
    defaultsSeed as never,
    kernel as never,
  );
}

describe('OrgMediaProviderSettingsService.setStorage (integration)', () => {
  it('persists a real provider id, then stores the synthetic LOCAL selection as null without an FK violation', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `media-storage-org-${suffix}`;
    const storageProviderId = `media-storage-sp-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Media storage test org' },
      });
      await prisma.storageProviderConfig.create({
        data: {
          id: storageProviderId,
          organizationId,
          type: StorageProviderType.S3,
          name: 'Test bucket',
        },
      });

      const service = makeService(prisma, [
        { id: storageProviderId },
        { id: VIRTUAL_LOCAL_STORAGE_PROVIDER_ID },
      ]);

      await service.setStorage(organizationId, 'openai', {
        storageProviderId,
      });
      expect(
        (
          await prisma.mediaProviderConfig.findUniqueOrThrow({
            where: {
              organizationId_identifier_version: {
                organizationId,
                identifier: 'openai',
                version: 'v1',
              },
            },
          })
        ).storageProviderId,
      ).toBe(storageProviderId);

      // Before the fix this threw Prisma P2003: the sentinel is not a
      // StorageProviderConfig row. LOCAL is represented by NULL in the schema.
      await service.setStorage(organizationId, 'openai', {
        storageProviderId: VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
      });

      const stored = await prisma.mediaProviderConfig.findUniqueOrThrow({
        where: {
          organizationId_identifier_version: {
            organizationId,
            identifier: 'openai',
            version: 'v1',
          },
        },
      });
      expect(stored.storageProviderId).toBeNull();
      expect(stored.storageRootFolderId).toBeNull();
      expect(
        await prisma.mediaProviderConfig.count({
          where: { storageProviderId: VIRTUAL_LOCAL_STORAGE_PROVIDER_ID },
        }),
      ).toBe(0);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});
