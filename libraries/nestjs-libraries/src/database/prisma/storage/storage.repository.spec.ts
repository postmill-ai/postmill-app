import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StorageProviderType } from '@prisma/client';

const mockModel = {
  storageProviderConfig: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  fileFolder: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  file: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
    update: vi.fn(),
  },
  organization: {
    findUnique: vi.fn(),
  },
};

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: class {
    get model() {
      return mockModel;
    }
  },
}));

import { StorageRepository } from './storage.repository';

function makeRepo() {
  const storage = { model: mockModel } as any;
  const folder = { model: mockModel } as any;
  const media = { model: mockModel } as any;
  const org = { model: mockModel } as any;
  return new StorageRepository(storage, folder, media, org);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('StorageRepository', () => {
  describe('findByOrg', () => {
    it('returns all configs for an org, ordered by creation', async () => {
      mockModel.storageProviderConfig.findMany.mockResolvedValue([
        { id: '1', organizationId: 'org-1', type: 'LOCAL' },
      ]);
      const repo = makeRepo();

      const result = await repo.findByOrg('org-1');

      expect(result).toHaveLength(1);
      expect(mockModel.storageProviderConfig.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1' },
        orderBy: { createdAt: 'desc' },
      });
    });
  });

  describe('countSourceMedia', () => {
    it('counts LOCAL unfoldered media and sums their size', async () => {
      mockModel.file.count.mockResolvedValue(5);
      mockModel.file.aggregate.mockResolvedValue({
        _sum: { fileSize: 1024 },
      });
      const repo = makeRepo();

      const result = await repo.countSourceMedia('org-1', {
        id: 'src',
        type: StorageProviderType.LOCAL,
      });

      expect(result.count).toBe(5);
      expect(result.totalBytes).toBe(BigInt(1024));
      expect(mockModel.file.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: 'org-1' }),
        })
      );
    });

    it('counts cloud-mounted media for a specific provider', async () => {
      mockModel.file.count.mockResolvedValue(3);
      mockModel.file.aggregate.mockResolvedValue({
        _sum: { fileSize: 2048 },
      });
      const repo = makeRepo();

      const result = await repo.countSourceMedia('org-1', {
        id: 'cloud-1',
        type: StorageProviderType.S3,
      });

      expect(result.count).toBe(3);
      expect(result.totalBytes).toBe(BigInt(2048));
    });

    // KAN-1244: a descendant folder inherits its mount root's provider. The
    // File row records that backend, so selecting by `Folder.storageProviderId`
    // would omit every nested file and silently finish the migration early.
    it('selects a cloud source by the File provenance, not the folder relation', async () => {
      mockModel.file.count.mockResolvedValue(2);
      mockModel.file.aggregate.mockResolvedValue({ _sum: { fileSize: 20 } });
      const repo = makeRepo();

      await repo.countSourceMedia('org-1', {
        id: 'cloud-1',
        type: StorageProviderType.S3,
      });

      expect(mockModel.file.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          storageProviderId: 'cloud-1',
        },
      });
    });
  });

  describe('LOCAL source selection (KAN-1171)', () => {
    const envKeys = [
      'STORAGE_PROVIDER',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_BUCKET',
      'S3_REGION',
      'S3_PUBLIC_URL',
    ] as const;
    const saved = new Map<string, string | undefined>();

    beforeEach(() => {
      for (const key of envKeys) saved.set(key, process.env[key]);
    });

    afterEach(() => {
      for (const key of envKeys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      saved.clear();
    });

    it('selects null and the LOCAL id when local disk is the platform base', async () => {
      for (const key of envKeys) delete process.env[key];
      mockModel.file.count.mockResolvedValue(1);
      mockModel.file.aggregate.mockResolvedValue({ _sum: { fileSize: 0 } });

      await makeRepo().countSourceMedia('org-1', {
        id: 'local-1',
        type: StorageProviderType.LOCAL,
      });

      expect(mockModel.file.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          OR: [
            { storageProviderId: null },
            { storageProviderId: 'local-1' },
          ],
        },
      });
    });

    it('selects only the LOCAL id when the platform base is S3', async () => {
      process.env.STORAGE_PROVIDER = 's3';
      process.env.S3_ACCESS_KEY_ID = 'key';
      process.env.S3_SECRET_ACCESS_KEY = 'secret';
      process.env.S3_BUCKET = 'bucket';
      process.env.S3_REGION = 'us-east-1';
      process.env.S3_PUBLIC_URL = 'https://bucket.example.com';
      mockModel.file.count.mockResolvedValue(1);
      mockModel.file.aggregate.mockResolvedValue({ _sum: { fileSize: 0 } });

      await makeRepo().countSourceMedia('org-1', {
        id: 'local-1',
        type: StorageProviderType.LOCAL,
      });

      expect(mockModel.file.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          storageProviderId: 'local-1',
        },
      });
    });
  });

  describe('findSourceMediaPage', () => {
    it('pages by id greater than the cursor without skip', async () => {
      mockModel.file.findMany.mockResolvedValue([
        { id: 'm1', name: 'a.png', path: 'p1', type: 'image', fileSize: 10 },
      ]);
      const repo = makeRepo();

      const result = await repo.findSourceMediaPage('org-1', {
        id: 'src',
        type: StorageProviderType.LOCAL,
      }, 'cursor-1', 25);

      expect(result).toHaveLength(1);
      expect(mockModel.file.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org-1',
            id: { gt: 'cursor-1' },
          }),
          take: 25,
        })
      );
      const call = mockModel.file.findMany.mock.calls[0][0];
      expect(call).not.toHaveProperty('cursor');
      expect(call).not.toHaveProperty('skip');
    });

    it('starts from the beginning without a cursor', async () => {
      mockModel.file.findMany.mockResolvedValue([]);
      const repo = makeRepo();

      await repo.findSourceMediaPage('org-1', {
        id: 'src',
        type: StorageProviderType.LOCAL,
      }, undefined, 10);

      const call = mockModel.file.findMany.mock.calls[0][0];
      expect(call).not.toHaveProperty('cursor');
      expect(call).not.toHaveProperty('skip');
      expect(call.where).not.toHaveProperty('id');
    });

    // KAN-1244: nested folders are not part of the predicate, so a file in a
    // descendant folder is paged as long as its File row carries the source id.
    it('pages a cloud source by File provenance without a folder filter', async () => {
      mockModel.file.findMany.mockResolvedValue([]);
      const repo = makeRepo();

      await repo.findSourceMediaPage('org-1', {
        id: 'cloud-1',
        type: StorageProviderType.S3,
      }, undefined, 25);

      const call = mockModel.file.findMany.mock.calls[0][0];
      expect(call.where).toEqual({
        organizationId: 'org-1',
        storageProviderId: 'cloud-1',
      });
      expect(call.where).not.toHaveProperty('folder');
      // KAN-2276: trashed rows still hold bytes on the source and must migrate.
      expect(call.where).not.toHaveProperty('deletedAt');
    });
  });

  describe('findMediaLocation', () => {
    it('reads the current file path scoped to the org', async () => {
      mockModel.file.findUnique.mockResolvedValue({ path: 'new-path' });
      const repo = makeRepo();

      const result = await repo.findMediaLocation('org-1', 'm1');

      expect(result).toEqual({ path: 'new-path' });
      expect(mockModel.file.findUnique).toHaveBeenCalledWith({
        where: { id: 'm1', organizationId: 'org-1' },
        select: { path: true },
      });
    });
  });

  describe('updateMediaLocation', () => {
    it('stamps the destination provider on the migrated file', async () => {
      mockModel.file.update.mockResolvedValue({ id: 'm1' });
      const repo = makeRepo();

      await repo.updateMediaLocation(
        'org-1',
        'm1',
        'new-path',
        'folder-1',
        'target-provider'
      );

      expect(mockModel.file.update).toHaveBeenCalledWith({
        where: { id: 'm1', organizationId: 'org-1' },
        data: {
          path: 'new-path',
          folderId: 'folder-1',
          storageProviderId: 'target-provider',
        },
      });
    });

    it('resolves the configured provider and persists bucket-scoped identities (KAN-2559)', async () => {
      mockModel.file.findFirst.mockResolvedValueOnce({
        path: 'https://acct.r2.cloudflarestorage.com/bucket-a/org-1/old/file.png',
        thumbnail: null,
        metadata: null,
        storageProviderId: 'prov-1',
        storageIdentityKeys: [],
      });
      mockModel.storageProviderConfig.findUnique.mockResolvedValue({
        id: 'prov-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        bucket: 'bucket-a',
        endpoint: 'https://acct.r2.cloudflarestorage.com',
        publicUrl: null,
        region: null,
      });
      mockModel.file.update.mockResolvedValue({ id: 'm1' });
      const repo = makeRepo();

      await repo.updateMediaLocation(
        'org-1',
        'm1',
        'https://acct.r2.cloudflarestorage.com/bucket-a/org-1/new/file.png',
        'folder-1',
        'prov-1'
      );

      expect(mockModel.storageProviderConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'prov-1', organizationId: 'org-1' },
      });
      const keys = mockModel.file.update.mock.calls[0][0].data.storageIdentityKeys;
      expect(keys).toContain('storage-identity:v4');
      expect(keys).toContain(
        'flat:provider:prov-1|file.png'
      );
      expect(keys).toContain(
        'flat:bucket:s3:https%3A%2F%2Facct.r2.cloudflarestorage.com:bucket-a|file.png'
      );
    });

    it('fails closed with the unresolved guard when the provider config cannot be resolved', async () => {
      mockModel.file.findFirst.mockResolvedValueOnce({
        path: 'https://acct.r2.cloudflarestorage.com/bucket-a/org-1/old/file.png',
        thumbnail: null,
        metadata: null,
        storageProviderId: 'prov-missing',
        storageIdentityKeys: [],
      });
      mockModel.storageProviderConfig.findUnique.mockResolvedValue(null);
      mockModel.file.update.mockResolvedValue({ id: 'm1' });
      const repo = makeRepo();

      await repo.updateMediaLocation(
        'org-1',
        'm1',
        'https://acct.r2.cloudflarestorage.com/bucket-a/org-1/new/file.png',
        'folder-1',
        'prov-missing'
      );

      expect(mockModel.storageProviderConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'prov-missing', organizationId: 'org-1' },
      });
      expect(mockModel.file.update.mock.calls[0][0].data.storageIdentityKeys).toEqual([
        'unresolved',
      ]);
    });

    it('does not touch deletedAt so migrated trashed rows stay trashed', async () => {
      mockModel.file.findFirst.mockResolvedValueOnce({
        thumbnail: 'thumb-path',
      });
      mockModel.file.update.mockResolvedValue({ id: 'm1' });
      const repo = makeRepo();

      await repo.updateMediaLocation(
        'org-1',
        'm1',
        'new-path',
        'folder-1',
        'target-provider'
      );

      const data = mockModel.file.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('deletedAt');
    });
  });

  describe('findMountFolder', () => {
    it('finds the root folder for a mounted provider', async () => {
      mockModel.fileFolder.findFirst.mockResolvedValue({
        id: 'folder-1',
        storageProviderId: 'provider-1',
      });
      const repo = makeRepo();

      const result = await repo.findMountFolder('org-1', 'provider-1');

      expect(result).toEqual({ id: 'folder-1', storageProviderId: 'provider-1' });
    });
  });

  describe('removeEmptyMountFolders', () => {
    it('deletes empty mount folders in one batch scoped to org', async () => {
      mockModel.fileFolder.findMany.mockResolvedValue([
        {
          id: 'folder-1',
          storageProviderId: 'provider-1',
          organizationId: 'org-1',
          _count: { files: 0, children: 0 },
        },
        {
          id: 'folder-2',
          storageProviderId: 'provider-1',
          organizationId: 'org-1',
          _count: { files: 0, children: 0 },
        },
      ]);
      mockModel.fileFolder.deleteMany = vi.fn().mockResolvedValue({ count: 2 });
      const repo = makeRepo();

      await repo.removeEmptyMountFolders('org-1', 'provider-1');

      expect(mockModel.fileFolder.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', storageProviderId: 'provider-1' },
        include: { _count: { select: { files: true, children: true } } },
      });
      expect(mockModel.fileFolder.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['folder-1', 'folder-2'] }, organizationId: 'org-1' },
      });
    });

    it('keeps non-empty folders attached so their files keep resolving to the provider', async () => {
      mockModel.fileFolder.findMany.mockResolvedValue([
        {
          id: 'folder-1',
          storageProviderId: 'provider-1',
          organizationId: 'org-1',
          _count: { files: 5, children: 0 },
        },
        {
          id: 'folder-2',
          storageProviderId: 'provider-1',
          organizationId: 'org-1',
          _count: { files: 0, children: 1 },
        },
      ]);
      mockModel.fileFolder.updateMany = vi.fn();
      mockModel.fileFolder.deleteMany = vi.fn();
      const repo = makeRepo();

      await repo.removeEmptyMountFolders('org-1', 'provider-1');

      expect(mockModel.fileFolder.updateMany).not.toHaveBeenCalled();
      expect(mockModel.fileFolder.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('getOrgQuota', () => {
    it('returns the org quota or default', async () => {
      mockModel.organization.findUnique.mockResolvedValue({
        localStorageQuotaBytes: BigInt(1000),
      });
      const repo = makeRepo();

      const result = await repo.getOrgQuota('org-1');

      expect(result).toBe(BigInt(1000));
    });

    it('defaults to 5GB when org not found', async () => {
      mockModel.organization.findUnique.mockResolvedValue(null);
      const repo = makeRepo();

      const result = await repo.getOrgQuota('org-1');

      expect(result).toBe(BigInt(5368709120));
    });
  });

  describe('getStorageUsedByOrg', () => {
    it('returns sum of file sizes for an org', async () => {
      mockModel.file.aggregate.mockResolvedValue({
        _sum: { fileSize: 1000 },
      });
      const repo = makeRepo();

      const result = await repo.getStorageUsedByOrg('org-1');

      expect(result).toBe(BigInt(1000));
    });

    it('returns 0 when no media', async () => {
      mockModel.file.aggregate.mockResolvedValue({
        _sum: { fileSize: null },
      });
      const repo = makeRepo();

      const result = await repo.getStorageUsedByOrg('org-1');

      expect(result).toBe(BigInt(0));
    });
  });

  describe('getUsageByFolder — bounded Prisma queries (#67)', () => {
    it('uses only one groupBy and one batched folder lookup for many folders', async () => {
      mockModel.file.groupBy.mockResolvedValue([
        { folderId: 'f1', _sum: { fileSize: 100 } },
        { folderId: 'f2', _sum: { fileSize: 200 } },
        { folderId: 'f3', _sum: { fileSize: 300 } },
      ]);
      mockModel.fileFolder.findMany.mockResolvedValue([
        { id: 'f1', name: 'A' },
        { id: 'f2', name: 'B' },
        { id: 'f3', name: 'C' },
      ]);
      const repo = makeRepo();

      const result = await repo.getUsageByFolder('org-1');

      expect(result).toHaveLength(3);
      expect(mockModel.file.groupBy).toHaveBeenCalledTimes(1);
      expect(mockModel.fileFolder.findMany).toHaveBeenCalledTimes(1);
      expect(mockModel.fileFolder.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: ['f1', 'f2', 'f3'] } }),
        }),
      );
    });
  });

  describe('getUsageByProvider — bounded Prisma queries (#67)', () => {
    it('uses one groupBy, one batched folder lookup, and one provider lookup', async () => {
      mockModel.file.groupBy.mockResolvedValue([
        { folderId: 'f1', _sum: { fileSize: 100 } },
        { folderId: 'f2', _sum: { fileSize: 200 } },
        { folderId: 'f3', _sum: { fileSize: 300 } },
        { folderId: null, _sum: { fileSize: 50 } },
      ]);
      mockModel.fileFolder.findMany.mockResolvedValue([
        { id: 'f1', storageProviderId: 's3-1' },
        { id: 'f2', storageProviderId: 's3-1' },
        { id: 'f3', storageProviderId: 'r2-1' },
      ]);
      mockModel.storageProviderConfig.findMany.mockResolvedValue([
        { id: 's3-1', name: 'S3' },
        { id: 'r2-1', name: 'R2' },
      ]);
      const repo = makeRepo();

      const result = await repo.getUsageByProvider('org-1');

      expect(result).toHaveLength(3);
      expect(result.map((r) => r.providerId)).toEqual(
        expect.arrayContaining(['s3-1', 'r2-1', 'local']),
      );
      expect(mockModel.file.groupBy).toHaveBeenCalledTimes(1);
      expect(mockModel.fileFolder.findMany).toHaveBeenCalledTimes(1);
      expect(mockModel.storageProviderConfig.findMany).toHaveBeenCalledTimes(1);
      expect(mockModel.storageProviderConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org-1' } }),
      );
    });
  });

  describe('updateHealthCheck', () => {
    it('sets lastHealthCheck on success scoped by org', async () => {
      mockModel.storageProviderConfig.update.mockResolvedValue({
        id: 'p1',
        lastHealthCheck: new Date(),
        lastHealthError: null,
      });
      const repo = makeRepo();

      await repo.updateHealthCheck('org-1', 'p1', true);

      expect(mockModel.storageProviderConfig.update).toHaveBeenCalledWith({
        where: { id: 'p1', organizationId: 'org-1' },
        data: { lastHealthCheck: expect.any(Date), lastHealthError: null },
      });
    });

    it('sets lastHealthError on failure scoped by org', async () => {
      mockModel.storageProviderConfig.update.mockResolvedValue({
        id: 'p1',
        lastHealthError: 'Connection failed',
      });
      const repo = makeRepo();

      await repo.updateHealthCheck('org-1', 'p1', false, 'Connection failed');

      expect(mockModel.storageProviderConfig.update).toHaveBeenCalledWith({
        where: { id: 'p1', organizationId: 'org-1' },
        data: { lastHealthError: 'Connection failed' },
      });
    });
  });
});
