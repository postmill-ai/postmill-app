import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RetentionRepository } from './retention.repository';

const makePrisma = () => ({
  aiDesignerSession: {
    findMany: vi.fn(),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  design: { findMany: vi.fn().mockResolvedValue([]) },
  file: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('RetentionRepository — AI Designer session purge intermediates', () => {
  const oneOldSession = {
    id: 's1',
    activeDesignIds: ['d1'],
    config: { referenceFileIds: ['ref-1', 'lib-1'] },
  };

  const prime = (prisma: ReturnType<typeof makePrisma>) => {
    prisma.aiDesignerSession.findMany
      .mockResolvedValueOnce([oneOldSession])
      .mockResolvedValue([]);
    // First file.findMany call = session-stamped assets; second = references.
    prisma.file.findMany
      .mockResolvedValueOnce([{ id: 'keep-1' }, { id: 'old-1' }])
      .mockResolvedValueOnce([{ id: 'ref-1' }]);
    prisma.design.findMany.mockResolvedValue([
      {
        doc: {
          outputs: [
            { children: [{ type: 'image', fileId: 'keep-1' }] },
          ],
        },
      },
    ]);
    prisma.file.updateMany.mockResolvedValue({ count: 2 });
  };

  it('soft-deletes session intermediates but keeps delivered-referenced files', async () => {
    const prisma = makePrisma();
    prime(prisma);
    const repo = new RetentionRepository(prisma as any);

    const purged = await repo.purgeAiDesignerSessionsOlderThan(new Date());

    expect(purged).toBe(1);
    expect(prisma.aiDesignerSession.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['s1'] } },
    });
    const update = prisma.file.updateMany.mock.calls[0][0];
    expect(update.where.id.in.sort()).toEqual(['old-1', 'ref-1']);
    expect(update.where.deletedAt).toBeNull();
    expect(update.data.deletedAt).toBeInstanceOf(Date);
  });

  it('scopes the reference lookup to rows actually stamped as references', async () => {
    const prisma = makePrisma();
    prime(prisma);
    const repo = new RetentionRepository(prisma as any);

    await repo.purgeAiDesignerSessionsOlderThan(new Date());

    const referenceQuery = prisma.file.findMany.mock.calls[1][0];
    expect(referenceQuery.where.id.in).toEqual(['ref-1', 'lib-1']);
    expect(referenceQuery.where.metadata).toEqual({
      path: ['aiDesigner'],
      equals: 'reference',
    });
  });

  it('still purges the sessions when the intermediate sweep fails', async () => {
    const prisma = makePrisma();
    prisma.aiDesignerSession.findMany
      .mockResolvedValueOnce([oneOldSession])
      .mockResolvedValue([]);
    prisma.design.findMany.mockRejectedValue(new Error('db down'));
    const repo = new RetentionRepository(prisma as any);

    const purged = await repo.purgeAiDesignerSessionsOlderThan(new Date());

    expect(purged).toBe(1);
    expect(prisma.aiDesignerSession.deleteMany).toHaveBeenCalled();
  });

  it('skips the file sweep entirely when no candidates match', async () => {
    const prisma = makePrisma();
    prisma.aiDesignerSession.findMany
      .mockResolvedValueOnce([{ id: 's1', activeDesignIds: null, config: null }])
      .mockResolvedValue([]);
    const repo = new RetentionRepository(prisma as any);

    await repo.purgeAiDesignerSessionsOlderThan(new Date());

    expect(prisma.file.updateMany).not.toHaveBeenCalled();
    expect(prisma.design.findMany).not.toHaveBeenCalled();
  });
});

describe('RetentionRepository — soft-deleted file purge', () => {
  it('re-asserts the soft-delete cutoff in the destructive write', async () => {
    const prisma = {
      file: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'stale-file' }])
          .mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const repo = new RetentionRepository(prisma as any);
    const cutoff = new Date('2026-11-08T00:00:00Z');

    expect(await repo.purgeSoftDeletedFiles(cutoff)).toBe(1);
    expect(prisma.file.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['stale-file'] },
        // A row restored after the candidate read has deletedAt = null, so the
        // database must exclude it from this delete rather than trusting the
        // id snapshot.
        deletedAt: { not: null, lt: cutoff },
      },
    });
  });

  it('does not count a file restored between selection and the delete', async () => {
    const prisma = {
      file: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'restored-file' }])
          .mockResolvedValue([]),
        // The database matched zero rows because the owner restored the file
        // before this statement ran.
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const repo = new RetentionRepository(prisma as any);

    expect(
      await repo.purgeSoftDeletedFiles(new Date('2026-11-08T00:00:00Z'))
    ).toBe(0);
  });

  it('is a no-op when nothing matches', async () => {
    const prisma = {
      file: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
      },
    };
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeSoftDeletedFiles(new Date())).toBe(0);
    expect(prisma.file.deleteMany).not.toHaveBeenCalled();
  });
});

describe('RetentionRepository — design version purge', () => {
  it('hard-deletes versions of designs soft-deleted past the window, batched', async () => {
    const prisma = {
      designVersion: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'v1' }, { id: 'v2' }])
          .mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const repo = new RetentionRepository(prisma as any);
    const cutoff = new Date('2026-09-01T00:00:00Z');

    const purged = await repo.purgeSoftDeletedDesignVersions(cutoff);

    expect(purged).toBe(2);
    expect(prisma.designVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { design: { deletedAt: { not: null, lt: cutoff } } },
      })
    );
    expect(prisma.designVersion.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['v1', 'v2'] } },
    });
  });

  it('is a no-op when nothing matches', async () => {
    const prisma = {
      designVersion: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
      },
    };
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeSoftDeletedDesignVersions(new Date())).toBe(0);
    expect(prisma.designVersion.deleteMany).not.toHaveBeenCalled();
  });
});

describe('RetentionRepository — file usage event purge', () => {
  it('hard-deletes usage events older than the window', async () => {
    const prisma = {
      fileUsageEvent: {
        deleteMany: vi.fn().mockResolvedValue({ count: 3 }),
      },
    };
    const repo = new RetentionRepository(prisma as any);
    const cutoff = new Date('2026-11-08T00:00:00Z');

    const purged = await repo.deleteFileUsageEventsOlderThan(cutoff);

    expect(purged).toBe(3);
    expect(prisma.fileUsageEvent.deleteMany).toHaveBeenCalledWith({
      where: { usedAt: { lt: cutoff } },
    });
  });

  it('reports zero when nothing is stale', async () => {
    const prisma = {
      fileUsageEvent: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.deleteFileUsageEventsOlderThan(new Date())).toBe(0);
  });
});

describe('RetentionRepository — blank design purge', () => {
  const makeBlankPrisma = () => {
    const prisma = {
      design: {
        findMany: vi.fn(),
        updateManyAndReturn: vi.fn().mockResolvedValue([]),
      },
      file: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: vi.fn((arg: ((tx: any) => Promise<unknown>) | Promise<unknown>[]) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg)
      ),
    };
    return prisma;
  };

  it('soft-deletes blank untouched rows with legacy or generated names and their preview files', async () => {
    const prisma = makeBlankPrisma();
    const cutoff = new Date('2026-10-17T00:00:00Z');
    const blankImageDoc = { mode: 'image', outputs: [{ children: [], pages: [{ children: [] }] }] };
    const blankVideoDoc = { mode: 'video', outputs: [{ tracks: [{ clips: [] }] }] };
    prisma.design.findMany.mockResolvedValueOnce([
      // Blank image canvas → purged (with its preview file).
      { id: 'd1', doc: blankImageDoc, previewFileId: 'f1' },
      // Blank video canvas (clip-less tracks) → purged, no preview file.
      { id: 'd2', doc: blankVideoDoc, previewFileId: null },
      // Content on page 2 → NOT blank, survives.
      {
        id: 'd3',
        doc: { mode: 'image', outputs: [{ children: [], pages: [{ children: [{ type: 'text' }] }] }] },
        previewFileId: 'f3',
      },
      // Video with a clip → survives.
      {
        id: 'd4',
        doc: { mode: 'video', outputs: [{ tracks: [{ clips: [{ id: 'c1' }] }] }] },
        previewFileId: 'f4',
      },
    ]).mockResolvedValue([]);
    prisma.design.updateManyAndReturn.mockResolvedValue([
      { id: 'd1', previewFileId: 'f1' },
      { id: 'd2', previewFileId: null },
    ]);
    const repo = new RetentionRepository(prisma as any);

    const purged = await repo.purgeBlankDesigns(cutoff);

    expect(purged).toBe(2);
    // Candidate filter uses the database-side user-named marker (plus the
    // legacy literal for rows that predate it) so renamed/generated defaults
    // do not escape retention.
    expect(prisma.design.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: null,
          updatedAt: { lt: cutoff },
          OR: [{ isUserNamed: false }, { name: 'Untitled Design' }],
        },
      })
    );
    // One CAS update for the classified blank rows.
    expect(prisma.design.updateManyAndReturn).toHaveBeenCalledTimes(1);
    const designUpdate = prisma.design.updateManyAndReturn.mock.calls[0][0];
    expect(designUpdate.where.deletedAt).toBeNull();
    expect(designUpdate.where.updatedAt).toEqual({ lt: cutoff });
    expect(designUpdate.where.AND[0]).toEqual({
      OR: [{ isUserNamed: false }, { name: 'Untitled Design' }],
    });
    const branches = designUpdate.where.AND[1].OR;
    expect(branches.map((branch: any) => branch.id).sort()).toEqual(['d1', 'd2']);
    expect(branches.find((branch: any) => branch.id === 'd1')).toEqual({
      id: 'd1',
      doc: { equals: blankImageDoc },
      previewFileId: 'f1',
    });
    expect(branches.find((branch: any) => branch.id === 'd2')).toEqual({
      id: 'd2',
      doc: { equals: blankVideoDoc },
      previewFileId: null,
    });
    expect(designUpdate.data.deletedAt).toBeInstanceOf(Date);
    // Only the actually deleted designs' preview files are trashed (f3/f4 survive).
    const fileUpdate = prisma.file.updateMany.mock.calls[0][0];
    expect(fileUpdate.where.id.in).toEqual(['f1']);
    expect(fileUpdate.where.deletedAt).toBeNull();
    expect(fileUpdate.where.designPreviews).toEqual({
      some: { id: { in: ['d1', 'd2'] } },
      every: { deletedAt: { not: null } },
    });
    expect(fileUpdate.data.deletedAt).toBe(designUpdate.data.deletedAt);
  });

  it('excludes a design saved after the candidate read from the sweep and its preview', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany.mockResolvedValueOnce([
      {
        id: 'saved',
        doc: { mode: 'image', outputs: [{ children: [] }] },
        previewFileId: 'f-saved',
      },
      {
        id: 'still-blank',
        doc: { mode: 'image', outputs: [{ children: [] }] },
        previewFileId: 'f-blank',
      },
    ]).mockResolvedValue([]);
    // The database matched nothing for the saved row: its doc/updatedAt moved
    // past the CAS predicate after the snapshot was read.
    prisma.design.updateManyAndReturn.mockResolvedValue([
      { id: 'still-blank', previewFileId: 'f-blank' },
    ]);
    const repo = new RetentionRepository(prisma as any);

    const purged = await repo.purgeBlankDesigns(new Date());

    // Only the row the CAS actually deleted counts.
    expect(purged).toBe(1);
    // Both snapshot previews are in the CAS predicate; only the returned row's
    // preview is offered to the file update.
    const designUpdate = prisma.design.updateManyAndReturn.mock.calls[0][0];
    expect(
      designUpdate.where.AND[1].OR.map((branch: any) => branch.id).sort()
    ).toEqual(['saved', 'still-blank']);
    const fileUpdate = prisma.file.updateMany.mock.calls[0][0];
    expect(fileUpdate.where.id.in).toEqual(['f-blank']);
    expect(fileUpdate.where.designPreviews).toEqual({
      some: { id: { in: ['still-blank'] } },
      every: { deletedAt: { not: null } },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('does not trash previews when no classified design was actually deleted', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany
      .mockResolvedValueOnce([
        {
          id: 'gone',
          doc: { mode: 'image', outputs: [{ children: [] }] },
          previewFileId: 'f-gone',
        },
      ])
      .mockResolvedValue([]);
    // Another writer got there first: the CAS returned no rows.
    prisma.design.updateManyAndReturn.mockResolvedValue([]);
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeBlankDesigns(new Date())).toBe(0);
    expect(prisma.file.updateMany).not.toHaveBeenCalled();
  });

  it('pages past examined non-blank rows with skip', async () => {
    const prisma = makeBlankPrisma();
    const full = Array.from({ length: 500 }, (_, i) => ({
      id: `keep-${i}`,
      doc: { mode: 'image', outputs: [{ children: [{ type: 'text' }] }] },
      previewFileId: null,
    }));
    prisma.design.findMany
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce([
        { id: 'blank-1', doc: { mode: 'image', outputs: [{ children: [] }] }, previewFileId: null },
      ])
      .mockResolvedValue([]);
    prisma.design.updateManyAndReturn.mockResolvedValue([
      { id: 'blank-1', previewFileId: null },
    ]);
    const repo = new RetentionRepository(prisma as any);

    const purged = await repo.purgeBlankDesigns(new Date());

    expect(purged).toBe(1);
    expect(prisma.design.findMany).toHaveBeenCalledTimes(2);
    // Second fetch skips the 500 already-examined non-blank rows.
    expect(prisma.design.findMany.mock.calls[1][0].skip).toBe(500);
  });

  it('does not sweep a blank design that the user has named', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany.mockImplementation((args: any) => {
      expect(args.where.OR).toEqual([
        { isUserNamed: false },
        { name: 'Untitled Design' },
      ]);
      return Promise.resolve([]);
    });
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeBlankDesigns(new Date())).toBe(0);
    expect(prisma.design.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('still sweeps legacy rows whose name is the old default literal', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany
      .mockResolvedValueOnce([
        {
          id: 'legacy-blank',
          doc: { mode: 'image', outputs: [{ children: [] }] },
          previewFileId: null,
        },
      ])
      .mockResolvedValue([]);
    prisma.design.updateManyAndReturn.mockResolvedValue([
      { id: 'legacy-blank', previewFileId: null },
    ]);
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeBlankDesigns(new Date())).toBe(1);
    expect(prisma.design.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          deletedAt: null,
          AND: expect.arrayContaining([
            { OR: [{ isUserNamed: false }, { name: 'Untitled Design' }] },
            expect.objectContaining({
              OR: [
                expect.objectContaining({
                  id: 'legacy-blank',
                  previewFileId: null,
                }),
              ],
            }),
          ]),
        }),
      })
    );
  });

  it('does not sweep a background-only design', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany.mockResolvedValueOnce([
      {
        id: 'bg-only',
        doc: {
          mode: 'image',
          outputs: [{ children: [], bg: { type: 'image', src: '/uploads/bg.png' } }],
        },
        previewFileId: null,
      },
    ]).mockResolvedValue([]);
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeBlankDesigns(new Date())).toBe(0);
    expect(prisma.design.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('is a no-op when no candidates match', async () => {
    const prisma = makeBlankPrisma();
    prisma.design.findMany.mockResolvedValue([]);
    const repo = new RetentionRepository(prisma as any);

    expect(await repo.purgeBlankDesigns(new Date())).toBe(0);
    expect(prisma.design.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.file.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
