import { describe, expect, it, vi } from 'vitest';
import { TemplateStoreRepository } from './template-store.repository';

describe('TemplateStoreRepository active submission dedupe', () => {
  it('matches only unfinished pipeline states', async () => {
    const findFirst = vi.fn(async () => null);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findFirst } } } as any
    );

    await repository.activeSubmissionForDesign('org-1', 'design-1');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        designId: 'design-1',
        status: { in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('excludes terminal outcomes from media-jobs-poll redispatch', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findMany } } } as any
    );

    await repository.pendingSubmissions();

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: {
          in: ['queued', 'rendering', 'packaging', 'ready', 'uploading', 'uncertain', 'awaiting_credits'],
        },
      }),
    }));
    const statuses = findMany.mock.calls[0][0].where.status.in;
    expect(statuses).not.toContain('pending_review');
    expect(statuses).not.toContain('live');
    expect(statuses).not.toContain('failed');
  });

  it('retries the oldest cleanup-pending submissions first', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findMany } } } as any
    );

    await repository.cleanupPendingSubmissions();

    expect(findMany).toHaveBeenCalledWith({
      where: { errorCode: 'cleanup_pending' },
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });
  });

  it('expires only known-refusal reconciliation rows with preserved artifacts', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findMany } } } as any
    );
    const now = new Date();

    await repository.expiredSubmissions(now);

    expect(findMany.mock.calls[0][0].where.OR[1]).toEqual({
      status: 'needs_reconciliation',
      errorCode: 'store_validation_unknown',
      expiresAt: { not: null, lte: now },
    });
  });

  it('selects queued and rendering submissions older than the handler-progress cutoff', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findMany } } } as any
    );
    const cutoff = new Date(Date.now() - 30 * 60_000);

    await repository.stalledSubmissions(cutoff);

    expect(findMany).toHaveBeenCalledWith({
      where: { status: { in: ['queued', 'rendering'] }, updatedAt: { lte: cutoff } },
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });
  });

  it('reads reservations and the stored document for active artifact accounting', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new TemplateStoreRepository(
      {} as any,
      {} as any,
      { model: { templateStoreSubmission: { findMany } } } as any
    );

    await repository.activeArtifactSubmissions('org-1');
    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        storeTemplateId: null,
        OR: [
          { status: { notIn: ['failed', 'cancelled', 'needs_reconciliation'] } },
          { status: 'needs_reconciliation', archivePath: { not: null } },
        ],
      },
      select: { archiveBytes: true, renders: true, reservedBytes: true, sourceDoc: true, mode: true },
    });
  });
});
