import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockModel = {
  mediaProviderConfig: {
    updateMany: vi.fn(),
  },
};

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: class {
    get model() {
      return mockModel;
    }
  },
}));

import { OrgMediaProviderSettingsRepository } from './org-media-provider-settings.repository';

function makeRepo() {
  return new OrgMediaProviderSettingsRepository({ model: mockModel } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('OrgMediaProviderSettingsRepository', () => {
  describe('clearStorageBindings', () => {
    it('clears the storage provider and root folder for the org only', async () => {
      mockModel.mediaProviderConfig.updateMany.mockResolvedValue({ count: 2 });
      const repo = makeRepo();

      const result = await repo.clearStorageBindings('org-1', 'r2-1');

      expect(result).toEqual({ count: 2 });
      expect(mockModel.mediaProviderConfig.updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', storageProviderId: 'r2-1' },
        data: { storageProviderId: null, storageRootFolderId: null },
      });
    });
  });
});
