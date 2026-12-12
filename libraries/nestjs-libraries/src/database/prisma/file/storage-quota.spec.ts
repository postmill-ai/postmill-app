import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { FileRepository } from './file.repository';
import { StorageService } from '../storage/storage.service';
import { StorageProviderType } from '@prisma/client';

describe('Storage quota — aggregate, BYO waiver, add-on GB', () => {
  beforeEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    vi.clearAllMocks();
  });

  function buildFileRepository(aggregateResult: { _sum: { fileSize: number | null } }) {
    const fileModel = {
      aggregate: vi.fn().mockResolvedValue(aggregateResult),
    };
    const repository = {
      model: { file: fileModel },
    } as any;
    return { repository: new FileRepository(repository), fileModel };
  }

  describe('FileRepository.getStorageBytes', () => {
    it('sums fileSize for non-deleted files in the org', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 1234 },
      });

      const result = await repository.getStorageBytes('org-1');

      expect(result).toBe(1234);
      expect(fileModel.aggregate).toHaveBeenCalledWith({
        _sum: { fileSize: true },
        where: {
          organizationId: 'org-1',
          deletedAt: null,
        },
      });
    });

    it('excludes soft-deleted files via deletedAt: null', async () => {
      const { repository, fileModel } = buildFileRepository({
        _sum: { fileSize: 0 },
      });

      await repository.getStorageBytes('org-1');

      const where = fileModel.aggregate.mock.calls[0][0].where;
      expect(where).toHaveProperty('deletedAt', null);
    });

    it('returns 0 when there are no files', async () => {
      const { repository } = buildFileRepository({
        _sum: { fileSize: null },
      });

      expect(await repository.getStorageBytes('org-1')).toBe(0);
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
      fileRepository as any
    );
    return { service, subscriptionService, fileRepository, storageRepository };
  }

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
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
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
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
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
      expect(fileRepository.getStorageBytes).toHaveBeenCalled();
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
});
