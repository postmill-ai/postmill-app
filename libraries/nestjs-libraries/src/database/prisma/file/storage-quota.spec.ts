import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { FileRepository } from './file.repository';
import { MEDIA_QUEUE_ARTIFACT_CAP_BYTES, StorageService } from '../storage/storage.service';
import { StorageProviderType } from '@prisma/client';

describe('Storage quota — aggregate, BYO waiver, add-on GB', () => {
  beforeEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    vi.clearAllMocks();
  });

  function buildFileRepository(
    aggregateResult: { _sum: { fileSize: number | null } },
  ) {
    const fileModel = {
      aggregate: vi.fn().mockResolvedValue(aggregateResult),
    };
    const repository = {
      model: { file: fileModel },
    } as any;
    return {
      repository: new FileRepository(repository, {
        model: { fileFolder: { findMany: vi.fn() } },
      } as any),
      fileModel,
    };
  }

  describe('FileRepository.getStorageBytes', () => {
    it('sums all live fileSize for an org without BYO entitlement', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 1234 },
      });

      const result = await repository.getStorageBytes('org-1', {
        byoEntitled: false,
      });

      expect(result).toBe(1234);
      expect(fileModel.aggregate).toHaveBeenCalledWith({
        _sum: { fileSize: true },
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          queueArtifactExpiresAt: null,
        },
      });
    });

    it('defaults to the unentitled count (all live bytes)', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 1234 },
      });

      await repository.getStorageBytes('org-1');

      expect(fileModel.aggregate).toHaveBeenCalledWith({
        _sum: { fileSize: true },
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          queueArtifactExpiresAt: null,
        },
      });
    });

    it('excludes one row when a migration discounts its own file (KAN-1900)', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 1234 },
      });

      const result = await repository.getStorageBytes('org-1', {
        excludeFileId: 'file-1',
      });

      expect(result).toBe(1234);
      expect(fileModel.aggregate).toHaveBeenCalledWith({
        _sum: { fileSize: true },
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          queueArtifactExpiresAt: null,
          id: { not: 'file-1' },
        },
      });
    });

    it('excludes soft-deleted files via deletedAt: null', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 0 },
      });

      await repository.getStorageBytes('org-1', { byoEntitled: true });

      const where = fileModel.aggregate.mock.calls[0][0].where;
      expect(where).toHaveProperty('deletedAt', null);
    });

    it('returns 0 when there are no files', async () => {
      const { repository } = buildFileRepository({
        _sum: { fileSize: null },
      });

      expect(
        await repository.getStorageBytes('org-1', { byoEntitled: true }),
      ).toBe(0);
    });

    it('excludes org-owned non-LOCAL provider files when BYO-entitled', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 1024 },
      });

      expect(
        await repository.getStorageBytes('org-1', {
          byoEntitled: true,
          excludeFileId: 'file-1',
        }),
      ).toBe(1024);

      expect(fileModel.aggregate).toHaveBeenCalledWith({
        _sum: { fileSize: true },
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          queueArtifactExpiresAt: null,
          id: { not: 'file-1' },
          OR: [
            { storageProviderId: null },
            {
              storageProvider: {
                is: { organizationId: { not: 'org-1' } },
              },
            },
            {
              storageProvider: {
                is: {
                  organizationId: 'org-1',
                  type: StorageProviderType.LOCAL,
                },
              },
            },
          ],
        },
      });
    });

    it('derives BYO provenance from File.storageProviderId, not folder ancestry (force folder delete)', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 512 },
      });

      await repository.getStorageBytes('org-1', { byoEntitled: true });

      const where = fileModel.aggregate.mock.calls[0][0].where;
      // A forced folder delete unfiles the row (folderId = null) while the
      // bytes remain in the BYO bucket; the filter must not look at folderId.
      expect(where).not.toHaveProperty('folderId');
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { storageProviderId: null },
          {
            storageProvider: {
              is: {
                organizationId: 'org-1',
                type: StorageProviderType.LOCAL,
              },
            },
          },
        ]),
      );
    });

    it('counts all bytes including provider-backed files when BYO entitlement lapses', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 4096 },
      });

      expect(
        await repository.getStorageBytes('org-1', { byoEntitled: false }),
      ).toBe(4096);
      expect(fileModel.aggregate.mock.calls[0][0].where).toEqual({
        organizationId: 'org-1',
        deletedAt: null,
          queueArtifactExpiresAt: null,
      });
    });
  });

  function buildStorageService(overrides: Record<string, unknown> = {}) {
    const subscriptionService = {
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 0,
      }),
      ...((overrides.subscriptionService as any) || {}),
    };
    const fileRepository = {
      getStorageBytes: vi.fn().mockResolvedValue(0),
      getMediaQueueArtifactBytes: vi.fn().mockResolvedValue(0),
      lockOrgQuota: vi.fn().mockResolvedValue(undefined),
      withOrgQuotaLock: vi
        .fn()
        .mockImplementation(async (_org: string, fn: (tx?: unknown) => Promise<unknown>) =>
          fn({})
        ),
      ...((overrides.fileRepository as any) || {}),
    };
    const storageRepository = {
      findMountedByOrg: vi.fn().mockResolvedValue([]),
      findById: vi.fn().mockResolvedValue(undefined),
      ...((overrides.storageRepository as any) || {}),
    };
    const service = new StorageService(
      storageRepository as any,
      {} as any,
      {} as any,
      {} as any,
      subscriptionService as any,
      fileRepository as any,
      { clearStorageBindings: vi.fn() } as any
    );
    return { service, subscriptionService, fileRepository, storageRepository };
  }

  describe('StorageService.withMediaQueueArtifactCapacity', () => {
    it('refuses queue writes above the per-org operational cap', async () => {
      const { service, fileRepository } = buildStorageService();
      fileRepository.getMediaQueueArtifactBytes.mockResolvedValue(
        MEDIA_QUEUE_ARTIFACT_CAP_BYTES - 10,
      );
      const write = vi.fn();

      await expect(
        service.withMediaQueueArtifactCapacity('org-1', 11, write),
      ).rejects.toThrow('Hosted storage limit reached');
      expect(write).not.toHaveBeenCalled();
      expect(fileRepository.withOrgQuotaLock).toHaveBeenCalledWith(
        'org-1',
        expect.any(Function),
      );
    });

    it('writes within the operational cap without charging library quota', async () => {
      const { service, fileRepository } = buildStorageService();
      fileRepository.getMediaQueueArtifactBytes.mockResolvedValue(10);
      const write = vi.fn().mockResolvedValue('saved');

      await expect(
        service.withMediaQueueArtifactCapacity('org-1', 10, write),
      ).resolves.toBe('saved');
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
      expect(fileRepository.getMediaQueueArtifactBytes).toHaveBeenCalled();
    });
  });

  describe('StorageService.assertWithinQuota', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it('passes when usage is under the plan cap', async () => {
      const { service, fileRepository } = buildStorageService();
      fileRepository.getStorageBytes.mockResolvedValue(0);

      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();
    });

    it('throws 402 when usage plus incoming exceeds the plan cap', async () => {
      const { service, fileRepository } = buildStorageService();
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        HttpException
      );
      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('meters a non-entitled (STARTER) org even with a non-LOCAL provider mounted (F2)', async () => {
      const { service, storageRepository, fileRepository } = buildStorageService();
      storageRepository.findMountedByOrg.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      // STARTER has byo_storage:false — the mount no longer waives the meter.
      await expect(service.assertWithinQuota('org-1', gb)).rejects.toThrow(
        HttpException
      );
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', {
        byoEntitled: false,
      });
    });

    it('does NOT waive a platform/root write just because a BYO provider is mounted', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findMountedByOrg.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      // configId null/omitted = platform/root destination: the hosted cap holds
      // even though an unrelated BYO bucket is mounted.
      await expect(
        service.assertWithinQuota('org-1', gb, null)
      ).rejects.toThrow(HttpException);
      expect(storageRepository.findById).not.toHaveBeenCalled();
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', {
        byoEntitled: true,
      });
    });

    it('waives the hosted cap for a write actually destined to an entitled BYO provider', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      await expect(
        service.assertWithinQuota('org-1', gb, 's3-1')
      ).resolves.toBeUndefined();
      expect(storageRepository.findById).toHaveBeenCalledWith('org-1', 's3-1');
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });

    it('meters a BYO-config write when the plan does not entitle BYO storage (F2)', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      await expect(
        service.assertWithinQuota('org-1', gb, 's3-1')
      ).rejects.toThrow(HttpException);
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
    });

    it.each([
      { label: 'the LOCAL provider', config: { type: StorageProviderType.LOCAL } },
      { label: 'a foreign org config', config: { organizationId: 'org-2' } },
      { label: 'a config that no longer exists', config: null },
    ])('meters a BYO-config write destined to $label', async ({ config }) => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue(
        config
          ? {
              id: 's3-1',
              organizationId: 'org-1',
              type: StorageProviderType.S3,
              mounted: true,
              ...config,
            }
          : undefined,
      );
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      await expect(
        service.assertWithinQuota('org-1', gb, 's3-1')
      ).rejects.toThrow(HttpException);
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
    });

    it('raises the cap by extraStorageGb add-on packs', async () => {
      const { service, subscriptionService, fileRepository } = buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 5,
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(5 * gb + 1 * gb - 1);

      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();

      fileRepository.getStorageBytes.mockResolvedValue(5 * gb + 1 * gb);
      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        HttpException
      );
    });

    it('refuses the generation pre-flight once a TEAM grace window has lapsed', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        gracePeriodEnd: new Date(Date.now() - 60_000),
      });
      const gb = 1024 * 1024 * 1024;

      // The pre-flight admits one byte (KAN-1695). 2 GB is below TEAM's raw
      // 20 GB cap but above the effective STARTER cap the billing gates use.
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('keeps the paid storage cap while the grace window is open', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        gracePeriodEnd: new Date(Date.now() + 60_000),
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();
    });

    it('lapses a TEAM row more than a day past cancelAt', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        cancelAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('keeps the paid cap inside the cancelAt slack window', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        cancelAt: new Date(Date.now() - 60_000),
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();
    });

    it('a storage_gb limitOverride beats base + add-on packs on the upload path', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 5,
        limitOverrides: { storage_gb: 10 },
      });
      const gb = 1024 * 1024 * 1024;

      // Base + add-on would cap at 6GB; the override raises it to 10GB.
      fileRepository.getStorageBytes.mockResolvedValue(10 * gb - 1);
      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();

      fileRepository.getStorageBytes.mockResolvedValue(10 * gb);
      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        HttpException
      );
    });

    it('is always waived in self-host mode without Stripe', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const { service, fileRepository } = buildStorageService();
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(1000 * gb);

      await expect(service.assertWithinQuota('org-1', gb)).resolves.toBeUndefined();
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });

    // KAN-1388: the hosted meter must use the effective (live) plan, not the
    // raw Subscription tier left behind by a lapsed entitlement.
    it('limits a PRO org whose grace window lapsed to the STARTER cap', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'PRO',
        extraStorageGb: 0,
        gracePeriodEnd: new Date(Date.now() - 60 * 60 * 1000),
      });
      const gb = 1024 * 1024 * 1024;
      // 2GB fits PRO (5GB) but not the lapsed org's STARTER cap (1GB).
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
    });

    it('limits a PRO org more than a day past cancelAt to the STARTER cap', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'PRO',
        extraStorageGb: 0,
        cancelAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('drops add-ons and limitOverrides once the entitlement lapsed', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'PRO',
        extraStorageGb: 10,
        limitOverrides: { storage_gb: 50 },
        gracePeriodEnd: new Date(Date.now() - 60 * 60 * 1000),
      });
      const gb = 1024 * 1024 * 1024;
      // The raw plan + add-on + override would allow 50GB; the STARTER
      // fallback caps at 1GB.
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('loses the BYO-storage waiver when a TEAM grace window lapsed', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        gracePeriodEnd: new Date(Date.now() - 60 * 60 * 1000),
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(
        service.assertWithinQuota('org-1', gb, 's3-1')
      ).rejects.toThrow('Hosted storage limit reached');
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', {
        byoEntitled: false,
      });
    });

    it('keeps the paid cap and BYO waiver for a cancellation inside the 24h slack window', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
        cancelAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      await expect(
        service.assertWithinQuota('org-1', gb, 's3-1')
      ).resolves.toBeUndefined();
      expect(storageRepository.findById).toHaveBeenCalledWith('org-1', 's3-1');
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });

    it('keeps the paid PRO cap while a grace window is still open', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'PRO',
        extraStorageGb: 0,
        gracePeriodEnd: new Date(Date.now() + 60 * 60 * 1000),
      });
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(2 * gb);

      await expect(service.assertWithinQuota('org-1', 1)).resolves.toBeUndefined();
    });
  });

  describe('StorageService.assertHostedStorageHeadroom', () => {
    const gb = 1024 * 1024 * 1024;

    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it('refuses a platform/root destination with no hosted headroom', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      fileRepository.getStorageBytes.mockResolvedValue(1000 * gb);

      await expect(
        service.assertHostedStorageHeadroom('org-1', null)
      ).rejects.toMatchObject({ status: 402 });
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', {
        byoEntitled: true,
      });
    });

    it('admits a platform destination while hosted usage is below the cap', async () => {
      const { service, subscriptionService, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      fileRepository.getStorageBytes.mockResolvedValue(1 * gb);

      await expect(
        service.assertHostedStorageHeadroom('org-1')
      ).resolves.toBeUndefined();
    });

    it('passes an entitled BYO destination even when the hosted meter is full', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      fileRepository.getStorageBytes.mockResolvedValue(1000 * gb);

      await expect(
        service.assertHostedStorageHeadroom('org-1', 's3-1')
      ).resolves.toBeUndefined();
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });

    it('meters a BYO destination on a plan that is not entitled to BYO storage', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      fileRepository.getStorageBytes.mockResolvedValue(1000 * gb);

      await expect(
        service.assertHostedStorageHeadroom('org-1', 's3-1')
      ).rejects.toMatchObject({ status: 402 });
    });

    it('is always waived in self-host mode without Stripe', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const { service, fileRepository } = buildStorageService();
      fileRepository.getStorageBytes.mockResolvedValue(1000 * gb);

      await expect(
        service.assertHostedStorageHeadroom('org-1', null)
      ).resolves.toBeUndefined();
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });
  });

  describe('StorageService.withHostedStorageQuota', () => {
    const gb = 1024 * 1024 * 1024;

    it('runs the write without taking the lock when billing is disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const { service, fileRepository } = buildStorageService();
      const write = vi.fn().mockResolvedValue('saved');

      await expect(
        service.withHostedStorageQuota('org-1', gb, write)
      ).resolves.toBe('saved');

      expect(write).toHaveBeenCalledWith();
      expect(fileRepository.withOrgQuotaLock).not.toHaveBeenCalled();
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });

    it('re-reads usage inside the org lock and hands the tx client to the write', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, fileRepository } = buildStorageService();
      const tx = { file: {} };
      fileRepository.withOrgQuotaLock.mockImplementation(
        async (_org: string, fn: (t: unknown) => Promise<unknown>) => fn(tx)
      );
      fileRepository.getStorageBytes.mockResolvedValue(gb - 1);
      const write = vi.fn(async () => 'saved');

      await expect(
        service.withHostedStorageQuota('org-1', 1, write)
      ).resolves.toBe('saved');

      expect(fileRepository.withOrgQuotaLock).toHaveBeenCalledWith(
        'org-1',
        expect.any(Function)
      );
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith(
        'org-1',
        tx,
        { byoEntitled: false }
      );
      expect(write).toHaveBeenCalledWith(tx);
    });

    it('throws the existing 402 and never inserts when usage already fills the cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, fileRepository } = buildStorageService();
      fileRepository.getStorageBytes.mockResolvedValue(gb);
      const write = vi.fn();

      const err = await service
        .withHostedStorageQuota('org-1', 1, write)
        .catch((e) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(402);
      expect(err.message).toBe(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'
      );
      expect(write).not.toHaveBeenCalled();
    });

    it('skips the lock when the write is destined to an entitled BYO config', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findById.mockResolvedValue({
        id: 's3-1',
        organizationId: 'org-1',
        type: StorageProviderType.S3,
        mounted: true,
      });
      const write = vi.fn().mockResolvedValue('saved');

      await expect(
        service.withHostedStorageQuota('org-1', gb, write, 's3-1')
      ).resolves.toBe('saved');

      expect(storageRepository.findById).toHaveBeenCalledWith('org-1', 's3-1');
      expect(write).toHaveBeenCalledWith();
      expect(fileRepository.withOrgQuotaLock).not.toHaveBeenCalled();
    });

    it('still locks and returns 402 for a root write while a BYO bucket is mounted', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findMountedByOrg.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);
      const write = vi.fn();

      const err = await service
        .withHostedStorageQuota('org-1', gb, write)
        .catch((e) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(402);
      expect(fileRepository.withOrgQuotaLock).toHaveBeenCalled();
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith(
        'org-1',
        expect.anything(),
        { byoEntitled: true }
      );
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('StorageService hosted quota in an existing transaction', () => {
    const gb = 1024 * 1024 * 1024;

    it('hands out the same per-org lock inside the caller transaction', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, fileRepository } = buildStorageService();
      const tx = { file: {} } as any;

      await expect(
        service.lockHostedStorageQuotaInTransaction(tx, 'org-1')
      ).resolves.toBeUndefined();

      expect(fileRepository.lockOrgQuota).toHaveBeenCalledWith(tx, 'org-1');
    });

    it('re-reads usage through the caller transaction and throws 402 over the cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, fileRepository } = buildStorageService();
      const tx = { file: {} } as any;
      fileRepository.getStorageBytes.mockResolvedValue(gb);

      const err = await service
        .assertHostedStorageQuotaInTransaction(tx, 'org-1', 1)
        .catch((e) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(402);
      expect(fileRepository.lockOrgQuota).toHaveBeenCalledWith(tx, 'org-1');
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', tx, {
        byoEntitled: false,
      });
    });

    it('passes when usage plus incoming bytes fits under the cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, fileRepository } = buildStorageService();
      const tx = { file: {} } as any;
      fileRepository.getStorageBytes.mockResolvedValue(gb - 10);

      await expect(
        service.assertHostedStorageQuotaInTransaction(tx, 'org-1', 10)
      ).resolves.toBeUndefined();
      expect(fileRepository.lockOrgQuota).toHaveBeenCalledWith(tx, 'org-1');
      expect(fileRepository.getStorageBytes).toHaveBeenCalledWith('org-1', tx, {
        byoEntitled: false,
      });
    });

    it('skips the lock and usage read when billing is disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const { service, fileRepository } = buildStorageService();
      const tx = { file: {} } as any;

      await expect(
        service.lockHostedStorageQuotaInTransaction(tx, 'org-1')
      ).resolves.toBeUndefined();
      await expect(
        service.assertHostedStorageQuotaInTransaction(tx, 'org-1', gb)
      ).resolves.toBeUndefined();

      expect(fileRepository.lockOrgQuota).not.toHaveBeenCalled();
      expect(fileRepository.getStorageBytes).not.toHaveBeenCalled();
    });
  });

  describe('StorageService.assertStorageHeadroom', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it('admits an org with any hosted headroom left', async () => {
      const { service, fileRepository } = buildStorageService();
      const gb = 1024 * 1024 * 1024;
      // One byte below the STARTER cap is still admitted; the artifact-size
      // check runs again at save time.
      fileRepository.getStorageBytes.mockResolvedValue(gb - 1);

      await expect(service.assertStorageHeadroom('org-1')).resolves.toBeUndefined();
    });

    it('refuses an org exactly at its hosted cap (the STORAGE policy boundary)', async () => {
      const { service, fileRepository } = buildStorageService();
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(gb);

      await expect(service.assertStorageHeadroom('org-1')).rejects.toThrow(
        HttpException
      );
      await expect(service.assertStorageHeadroom('org-1')).rejects.toThrow(
        'Hosted storage limit reached'
      );
    });

    it('refuses an org above its hosted cap', async () => {
      const { service, fileRepository } = buildStorageService();
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(gb + 1);

      await expect(service.assertStorageHeadroom('org-1')).rejects.toMatchObject({
        status: 402,
      });
    });

    it('stays metered for a platform write on a BYO-entitled mounted org, but is waived in self-host mode', async () => {
      const { service, subscriptionService, storageRepository, fileRepository } =
        buildStorageService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue({
        subscriptionTier: 'TEAM',
        extraStorageGb: 0,
      });
      storageRepository.findMountedByOrg.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(100 * gb);

      await expect(service.assertStorageHeadroom('org-1')).rejects.toMatchObject({
        status: 402,
      });
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();

      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const selfHost = buildStorageService();
      selfHost.fileRepository.getStorageBytes.mockResolvedValue(100 * gb);
      await expect(selfHost.service.assertStorageHeadroom('org-1')).resolves.toBeUndefined();
    });
  });
});
