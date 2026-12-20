import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function () {
    return { model: {} };
  }),
  PrismaTransaction: vi.fn(function () {
    return { model: {} };
  }),
}));

import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OrgMediaProviderSettingsRepository } from './org-media-provider-settings.repository';

describe('OrgMediaProviderSettingsRepository', () => {
  let repository: OrgMediaProviderSettingsRepository;
  let mediaProviderConfig: Record<string, ReturnType<typeof vi.fn>>;
  let queryRaw: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mediaProviderConfig = {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({}),
    };
    const pc = new (PrismaRepository as any)();
    pc.model = { mediaProviderConfig };
    queryRaw = vi.fn().mockResolvedValue([]);
    const transaction = new (PrismaTransaction as any)();
    transaction.model = {
      $transaction: vi.fn(async (cb: any) =>
        cb({ mediaProviderConfig, $queryRaw: queryRaw }),
      ),
    };
    repository = new OrgMediaProviderSettingsRepository(pc, transaction);
  });

  it('setActive locks the org, clears prior actives, then activates the target', async () => {
    await repository.setActive('org1', 'openai', 'v2');

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(mediaProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', isActive: true },
      data: { isActive: false },
    });
    expect(mediaProviderConfig.update).toHaveBeenCalledWith({
      where: {
        organizationId_identifier_version: {
          organizationId: 'org1',
          identifier: 'openai',
          version: 'v2',
        },
      },
      data: { isActive: true, enabled: true },
    });
  });

  it('clearStorageBindings clears the storage provider and root folder for the org only', async () => {
    mediaProviderConfig.updateMany.mockResolvedValue({ count: 2 });
    const result = await repository.clearStorageBindings('org1', 'r2-1');
    expect(result).toEqual({ count: 2 });
    expect(mediaProviderConfig.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org1', storageProviderId: 'r2-1' },
      data: { storageProviderId: null, storageRootFolderId: null },
    });
  });
});
