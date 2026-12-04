import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { DataExportService } from './data-export.service';

describe('DataExportService', () => {
  it('exports files with null metadata or no internal marker while excluding internal artifacts', async () => {
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue({ id: 'user-1' }) },
      post: { findMany: vi.fn().mockResolvedValue([]) },
      comments: { findMany: vi.fn().mockResolvedValue([]) },
      file: { findMany: vi.fn().mockResolvedValue([{ id: 'file-1' }]) },
    };
    const audit = { create: vi.fn().mockResolvedValue({}) };
    const service = new DataExportService(prisma as any, audit as any);

    const result = await service.exportUserData('user-1', 'org-1');

    expect(prisma.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          NOT: { metadata: { path: ['internal'], not: Prisma.AnyNull } },
        },
      }),
    );
    expect(result.organizationData).toEqual({ posts: [], comments: [], files: [{ id: 'file-1' }] });
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        action: 'user.data-export',
      }),
    );
  });
});
