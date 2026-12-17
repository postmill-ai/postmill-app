import { describe, expect, it, vi, beforeEach } from 'vitest';
import { StorageCleanupRepository } from './storage-cleanup.repository';

function makePrisma() {
  return {
    file: { findMany: vi.fn() },
    templateStoreSubmission: { findMany: vi.fn() },
    storageCleanupTask: {
      createMany: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
      update: vi.fn(),
    },
  } as any;
}

describe('StorageCleanupRepository', () => {
  beforeEach(() => vi.clearAllMocks());

  it('orders due retries by attempts before nextAttemptAt so permanent failures do not starve new work', async () => {
    const prisma = makePrisma();
    const repository = new StorageCleanupRepository(prisma);
    const now = new Date('2026-12-12T00:00:00Z');

    await repository.findPending(now, 50);

    expect(prisma.storageCleanupTask.findMany).toHaveBeenCalledWith({
      where: { nextAttemptAt: { lte: now } },
      orderBy: [{ attempts: 'asc' }, { nextAttemptAt: 'asc' }],
      take: 50,
    });
  });

  it('writes tasks through the transaction client when one is supplied', async () => {
    const prisma = makePrisma();
    const repository = new StorageCleanupRepository(prisma);
    const tx = makePrisma();
    tx.storageCleanupTask.createMany.mockResolvedValue({ count: 1 });

    await repository.createTasks(
      [
        {
          organizationId: 'org-1',
          dedupeKey: 'key',
          path: 'a.png',
          providerType: 'LOCAL' as any,
        },
      ],
      tx
    );

    expect(tx.storageCleanupTask.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ organizationId: 'org-1', path: 'a.png' }),
      ],
      skipDuplicates: true,
    });
    expect(prisma.storageCleanupTask.createMany).not.toHaveBeenCalled();
  });

  it('reads organization rows through the transaction client when one is supplied', async () => {
    const prisma = makePrisma();
    const repository = new StorageCleanupRepository(prisma);
    const tx = makePrisma();
    tx.file.findMany.mockResolvedValue([]);
    tx.templateStoreSubmission.findMany.mockResolvedValue([]);

    await repository.findOrganizationFiles('org-1', tx);
    await repository.findOrganizationSubmissions('org-1', tx);

    expect(tx.file.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        metadata: true,
        storageProviderId: true,
      },
    });
    expect(tx.templateStoreSubmission.findMany).toHaveBeenCalled();
    expect(prisma.file.findMany).not.toHaveBeenCalled();
    expect(prisma.templateStoreSubmission.findMany).not.toHaveBeenCalled();
  });
});
