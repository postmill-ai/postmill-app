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
      deleteMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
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

  it('deletes tasks with deleteMany so a concurrently completed task is not a P2025 error', async () => {
    const prisma = makePrisma();
    const repository = new StorageCleanupRepository(prisma);
    prisma.storageCleanupTask.deleteMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(repository.deleteTask('already-gone')).resolves.toBe(0);
    await expect(repository.deleteTask('still-present')).resolves.toBe(1);

    expect(prisma.storageCleanupTask.delete).not.toHaveBeenCalled();
    expect(prisma.storageCleanupTask.deleteMany).toHaveBeenCalledWith({
      where: { id: 'already-gone' },
    });
    expect(prisma.storageCleanupTask.deleteMany).toHaveBeenCalledWith({
      where: { id: 'still-present' },
    });
  });

  it('marks failures with updateMany and reports a missing row as already processed', async () => {
    const prisma = makePrisma();
    const repository = new StorageCleanupRepository(prisma);
    const nextAttemptAt = new Date('2026-12-13T00:00:00Z');
    prisma.storageCleanupTask.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(
      repository.markFailed('already-gone', 'timeout', nextAttemptAt),
    ).resolves.toBe(0);
    await expect(
      repository.markFailed('still-present', 'timeout', nextAttemptAt),
    ).resolves.toBe(1);

    expect(prisma.storageCleanupTask.update).not.toHaveBeenCalled();
    expect(prisma.storageCleanupTask.updateMany).toHaveBeenCalledWith({
      where: { id: 'already-gone' },
      data: {
        attempts: { increment: 1 },
        lastError: 'timeout',
        nextAttemptAt,
      },
    });
  });
});
