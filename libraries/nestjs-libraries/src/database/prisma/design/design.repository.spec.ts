import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DesignRepository } from './design.repository';

function makeModel() {
  const model = {
    design: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    designTemplate: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    designerRecentOpen: {
      upsert: vi.fn(),
    },
    designTemplateFolder: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    designVersion: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
    },
    file: {
      findFirst: vi.fn(),
    },
    designBatch: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      deleteMany: vi.fn(),
    },
    designShare: {
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(async (operations) =>
      typeof operations === 'function' ? operations(model) : Promise.all(operations)
    ),
  };
  return model;
}

function makeRepo(model = makeModel()) {
  return {
    repo: new DesignRepository(
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any,
      { model } as any
    ),
    model,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DesignRepository — template folders', () => {
  it('getFolderTree fetches org folders once and nests them in memory', async () => {
    const { repo, model } = makeRepo();
    model.designTemplateFolder.findMany.mockResolvedValue([
      { id: 'a', name: 'Ads', parentId: null, _count: { templates: 2, children: 1 } },
      { id: 'b', name: 'Black Friday', parentId: 'a', _count: { templates: 1, children: 0 } },
      { id: 'c', name: 'Organic', parentId: null, _count: { templates: 0, children: 0 } },
    ]);

    const tree = await repo.getFolderTree('org-1');

    expect(model.designTemplateFolder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1' },
        orderBy: { name: 'asc' },
      })
    );
    expect(tree).toHaveLength(2);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].id).toBe('b');
    expect(tree[1].children).toEqual([]);
  });

  it('createFolder defaults a missing parentId to root (null)', async () => {
    const { repo, model } = makeRepo();
    model.designTemplateFolder.create.mockResolvedValue({ id: 'f1' });

    await repo.createFolder('org-1', { name: 'Ads' });

    expect(model.designTemplateFolder.create).toHaveBeenCalledWith({
      data: { organizationId: 'org-1', name: 'Ads', parentId: null },
    });
  });

  it('deleteFolder deletes the row — the FKs unfile its contents', async () => {
    // Both FKs (templates.folderId, folders.parentId) are ON DELETE SET NULL:
    // deleting the row unfiles templates and re-parents children to root. The
    // emptiness guard lives in the service.
    const { repo, model } = makeRepo();
    model.designTemplateFolder.findUnique.mockResolvedValue({ id: 'f1' });
    model.designTemplateFolder.delete.mockResolvedValue({ id: 'f1' });

    const result = await repo.deleteFolder('org-1', 'f1');

    expect(result).toEqual({ id: 'f1' });
    expect(model.designTemplateFolder.delete).toHaveBeenCalledWith({
      where: { id: 'f1', organizationId: 'org-1' },
    });
  });

  it('countFolderActiveContents counts live templates and child folders', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.count.mockResolvedValue(2);
    model.designTemplateFolder.count.mockResolvedValue(1);

    const result = await repo.countFolderActiveContents('org-1', 'f1');

    expect(result).toEqual({ templates: 2, children: 1 });
    // Soft-deleted templates are excluded: a folder holding only trashed
    // templates counts as empty.
    expect(model.designTemplate.count).toHaveBeenCalledWith({
      where: { folderId: 'f1', organizationId: 'org-1', deletedAt: null },
    });
    expect(model.designTemplateFolder.count).toHaveBeenCalledWith({
      where: { parentId: 'f1', organizationId: 'org-1' },
    });
  });

  it('deleteFolder returns null for a missing folder', async () => {
    const { repo, model } = makeRepo();
    model.designTemplateFolder.findUnique.mockResolvedValue(null);

    expect(await repo.deleteFolder('org-1', 'nope')).toBeNull();
    expect(model.designTemplateFolder.delete).not.toHaveBeenCalled();
  });

  it('moveTemplate updates folderId org-scoped (null = root)', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.update.mockResolvedValue({ id: 't1', folderId: null });

    await repo.moveTemplate('org-1', 't1', null);

    expect(model.designTemplate.update).toHaveBeenCalledWith({
      where: { id: 't1', organizationId: 'org-1' },
      data: { folderId: null },
    });
  });
});

describe('DesignRepository — design versions', () => {
  it('listVersions strips the doc column (metadata only)', async () => {
    const { repo, model } = makeRepo();
    model.designVersion.findMany.mockResolvedValue([]);

    await repo.listVersions('org-1', 'd1');

    expect(model.designVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { designId: 'd1', organizationId: 'org-1' },
        orderBy: { createdAt: 'desc' },
      })
    );
    const select = model.designVersion.findMany.mock.calls[0][0].select;
    expect(select).not.toHaveProperty('doc');
    expect(select).toHaveProperty('id');
    expect(select).toHaveProperty('auto');
  });

  it('findVersion is scoped by org AND design', async () => {
    const { repo, model } = makeRepo();
    model.designVersion.findFirst.mockResolvedValue({ id: 'v1' });

    await repo.findVersion('org-1', 'd1', 'v1');

    expect(model.designVersion.findFirst).toHaveBeenCalledWith({
      where: { id: 'v1', designId: 'd1', organizationId: 'org-1' },
    });
  });

  it('trimVersions deletes everything past the newest `keep` of its class', async () => {
    const { repo, model } = makeRepo();
    model.designVersion.findMany.mockResolvedValue([{ id: 'v3' }, { id: 'v4' }]);
    model.designVersion.deleteMany.mockResolvedValue({ count: 2 });

    const removed = await repo.trimVersions('d1', false, 2);

    expect(model.designVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { designId: 'd1', auto: false },
        orderBy: { createdAt: 'desc' },
        skip: 2,
      })
    );
    expect(model.designVersion.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['v3', 'v4'] } },
    });
    expect(removed).toBe(2);
  });

  it('trimVersions is a no-op inside the cap', async () => {
    const { repo, model } = makeRepo();
    model.designVersion.findMany.mockResolvedValue([]);

    expect(await repo.trimVersions('d1', true, 10)).toBe(0);
    expect(model.designVersion.deleteMany).not.toHaveBeenCalled();
  });
});

describe('DesignRepository — soft delete', () => {
  it('stamps deletedAt only on a live design in the caller organization', async () => {
    const { repo, model } = makeRepo();
    model.design.update.mockResolvedValue({ id: 'd1' });

    await repo.softDelete('d1', 'org-1');

    expect(model.design.update).toHaveBeenCalledWith({
      where: { id: 'd1', organizationId: 'org-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it('propagates not-found for an already deleted or foreign design without re-stamping it', async () => {
    const { repo, model } = makeRepo();
    const notFound = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    model.design.update.mockRejectedValue(notFound);

    await expect(repo.softDelete('gone', 'org-1')).rejects.toBe(notFound);
    expect(model.design.update).toHaveBeenCalledWith({
      where: { id: 'gone', organizationId: 'org-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });
});

describe('DesignRepository — template soft delete', () => {
  it('updateTemplate scopes writes to a live template and propagates not-found', async () => {
    const { repo, model } = makeRepo();
    const notFound = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    model.designTemplate.update.mockRejectedValue(notFound);

    await expect(
      repo.updateTemplate('t1', 'org-1', { name: 'Renamed' })
    ).rejects.toBe(notFound);

    expect(model.designTemplate.update).toHaveBeenCalledWith({
      where: { id: 't1', organizationId: 'org-1', deletedAt: null },
      data: { name: 'Renamed' },
    });
  });

  it('deleteTemplate stamps deletedAt only while the template is live', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.update.mockResolvedValue({ id: 't1' });

    await repo.deleteTemplate('t1', 'org-1');

    expect(model.designTemplate.update).toHaveBeenCalledWith({
      where: { id: 't1', organizationId: 'org-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it('deleteTemplate propagates not-found for an already deleted or foreign template', async () => {
    const { repo, model } = makeRepo();
    const notFound = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    model.designTemplate.update.mockRejectedValue(notFound);

    await expect(repo.deleteTemplate('gone', 'org-1')).rejects.toBe(notFound);
  });
});

describe('DesignRepository — templates pagination', () => {
  it('findTemplatesByOrg without pagination returns the full list (no LIMIT/OFFSET)', async () => {
    const { repo, model } = makeRepo();

    await repo.findTemplatesByOrg('org-1');

    const [sql, orgId] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('(t."organizationId" = $1 OR t."isSystem" = true)');
    expect(sql).not.toContain('LIMIT');
    expect(sql).not.toContain('OFFSET');
    expect(orgId).toBe('org-1');
  });

  it('findTemplatesByOrg with page/limit applies bounded SQL pagination', async () => {
    const { repo, model } = makeRepo();

    await repo.findTemplatesByOrg('org-1', 3, 24);

    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(params).toEqual(['org-1', 24, 48]);
  });

  it('prioritizes the selected brand in SQL before applying pagination', async () => {
    const { repo, model } = makeRepo();
    model.$queryRawUnsafe.mockResolvedValue([{ id: 'brand-template' }, { id: 'shared-template' }]);
    model.designTemplate.findMany.mockResolvedValue([
      { id: 'shared-template', name: 'Shared' },
      { id: 'brand-template', name: 'Brand' },
    ]);

    const result = await repo.findTemplatesByOrg('org-1', 1, 24, 'brand-1');

    expect(model.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('CASE WHEN t."brandProfileId" = $2 THEN 0 ELSE 1 END'),
      'org-1', 'brand-1', 24, 0,
    );
    expect(result.map((template) => template.id)).toEqual(['brand-template', 'shared-template']);
  });

  it('countTemplatesByOrg counts the same org/system scope and filters as the list', async () => {
    const { repo, model } = makeRepo();
    model.$queryRawUnsafe.mockResolvedValue([{ total: 7 }]);

    expect(await repo.countTemplatesByOrg('org-1', undefined, { query: 'Launch' })).toBe(7);
    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('SELECT COUNT(*)::int AS total');
    expect(sql).toContain('(t."organizationId" = $1 OR t."isSystem" = true)');
    expect(sql).toContain('POSITION');
    expect(params).toEqual(['org-1', 'Launch', 'Launch']);
  });

  it('uses per-user history for recent design ordering and stable name ordering', async () => {
    const { repo, model } = makeRepo();
    model.$queryRawUnsafe.mockResolvedValue([{ id: 'd1' }]);
    model.design.findMany.mockResolvedValue([{ id: 'd1', name: 'One' }]);

    await repo.findByOrg('org-1', 1, 24, { sort: 'recent', userId: 'user-1', query: 'one' });
    const [recentSql, ...recentParams] = model.$queryRawUnsafe.mock.calls[0];
    expect(recentSql).toContain('LEFT JOIN "DesignerRecentOpen"');
    expect(recentSql).toContain('r."openedAt" DESC NULLS LAST');
    expect(recentSql).toContain('d."id" ASC');
    expect(recentParams).toContain('user-1');

    await repo.findByOrg('org-1', 1, 24, { sort: 'name' });
    expect(model.$queryRawUnsafe.mock.calls[1][0]).toContain('LOWER(d."name") ASC');
  });

  it('filters templates by no folder and canonical category without system rows', async () => {
    const { repo, model } = makeRepo();

    await repo.findTemplatesByOrg('org-1', 1, 24, undefined, undefined, {
      folderId: null,
      category: 'ig-post',
      sort: 'newest',
    });

    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('t."organizationId" = $1');
    expect(sql).toContain('t."folderId" IS NULL');
    expect(params).toEqual(expect.arrayContaining(['ig-post', 'instagram-post', 'instagram post', 'ig post']));
    expect(sql).toContain('t."createdAt" DESC');
  });

  it('reads document mode only for uncategorized facet and video/other filter rows', async () => {
    const { repo, model } = makeRepo();

    await repo.listTemplateCategories('org-1');
    await repo.findTemplatesByOrg('org-1', 1, 24, undefined, undefined, { category: 'video' });
    await repo.countTemplatesByOrg('org-1', undefined, { category: 'other' });

    const guardedMode = "CASE WHEN TRIM(COALESCE(t.\"category\", '')) = '' THEN COALESCE(t.doc->>'mode', 'image') ELSE 'image' END";
    for (const [sql] of model.$queryRawUnsafe.mock.calls) {
      expect(sql).toContain(guardedMode);
    }
    expect(model.$queryRawUnsafe.mock.calls[0][0]).toContain(`${guardedMode} AS mode`);
  });
});


describe('DesignRepository — Bulk Create batches', () => {
  it('keeps batch lists, counts, and lookups scoped to the organization', async () => {
    const { repo, model } = makeRepo();
    model.designBatch.findMany.mockResolvedValue([]);
    model.designBatch.findFirst.mockResolvedValue(null);
    model.designBatch.count.mockResolvedValue(0);

    await repo.findBatchesByOrg('org-1', 2, 25);
    await repo.countBatchesByOrg('org-1');
    await repo.findBatchByJobId('org-1', 'job-1');

    const where = { organizationId: 'org-1', designs: { some: { deletedAt: null } } };
    expect(model.designBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where,
      skip: 25,
      take: 25,
    }));
    expect(model.designBatch.count).toHaveBeenCalledWith({ where });
    expect(model.designBatch.findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', jobId: 'job-1' },
    });
  });

  it('loads only live member metadata and includes batch identity on a full design', async () => {
    const { repo, model } = makeRepo();
    model.designBatch.findFirst.mockResolvedValue(null);
    model.design.findFirst.mockResolvedValue(null);

    await repo.findBatchById('org-1', 'batch-1');
    await repo.findById('org-1', 'design-1');

    expect(model.designBatch.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'batch-1', organizationId: 'org-1' },
    }));
    const memberQuery = model.designBatch.findFirst.mock.calls[0][0].include.designs;
    expect(memberQuery.where).toEqual({ deletedAt: null });
    expect(memberQuery.select).toEqual({
      id: true,
      name: true,
      updatedAt: true,
      previewFile: { select: { path: true } },
    });
    expect(memberQuery.select).not.toHaveProperty('doc');
    expect(memberQuery.select).not.toHaveProperty('previewDataUrl');
    expect(model.design.findFirst).toHaveBeenCalledWith({
      where: { id: 'design-1', organizationId: 'org-1', deletedAt: null },
      include: {
        batch: { select: { id: true, name: true } },
        folder: { select: { id: true, name: true } },
      },
    });
  });

  it('filters batched variations only for the opt-in root listing', async () => {
    const { repo, model } = makeRepo();

    await repo.findByOrg('org-1', 1, 50, {}, true);
    await repo.countByOrg('org-1', undefined, true);

    expect(model.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    for (const [sql, orgId] of model.$queryRawUnsafe.mock.calls) {
      expect(sql).toContain('d."organizationId" = $1');
      expect(sql).toContain('d."deletedAt" IS NULL');
      expect(sql).toContain('d."batchId" IS NULL');
      expect(orgId).toBe('org-1');
    }
  });

  it('deletes failed batch metadata with an org-scoped mutation', async () => {
    const { repo, model } = makeRepo();
    model.designBatch.deleteMany.mockResolvedValue({ count: 1 });

    await repo.deleteBatch('org-1', 'batch-1');

    expect(model.designBatch.deleteMany).toHaveBeenCalledWith({
      where: { id: 'batch-1', organizationId: 'org-1' },
    });
  });
});


describe('DesignRepository — design updates', () => {
  it('scopes updates to live designs and propagates not-found for a deleted row', async () => {
    const { repo, model } = makeRepo();
    const notFound = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    model.design.update.mockRejectedValue(notFound);

    await expect(repo.update('deleted-design', 'org-1', { name: 'Changed' })).rejects.toBe(notFound);

    expect(model.design.update).toHaveBeenCalledWith({
      where: { id: 'deleted-design', organizationId: 'org-1', deletedAt: null },
      data: { name: 'Changed' },
    });
    expect(model.$transaction).not.toHaveBeenCalled();
    expect(model.designShare.updateMany).not.toHaveBeenCalled();
  });
});

describe('DesignRepository — share approval invalidation', () => {
  it('updates a document and resets its share approval in one transaction', async () => {
    const { repo, model } = makeRepo();
    const doc = { mode: 'image', outputs: [] };

    await repo.update('design-1', 'org-1', { doc });

    expect(model.$transaction).toHaveBeenCalledTimes(1);
    expect(model.design.update).toHaveBeenCalledWith({
      where: { id: 'design-1', organizationId: 'org-1', deletedAt: null },
      data: { doc },
    });
    expect(model.designShare.updateMany).toHaveBeenCalledWith({
      where: { designId: 'design-1', organizationId: 'org-1' },
      data: { approvedAt: null, approvedBy: null },
    });
  });

  it('atomically guards a document update by the loaded updatedAt revision', async () => {
    const { repo, model } = makeRepo();
    const doc = { mode: 'image', outputs: [] };
    const expected = new Date('2026-12-10T12:00:00.000Z');
    model.design.updateMany.mockResolvedValue({ count: 1 });
    model.design.findFirst.mockResolvedValue({ id: 'design-1', doc });

    await repo.update('design-1', 'org-1', { doc }, expected);

    expect(model.design.updateMany).toHaveBeenCalledWith({
      where: { id: 'design-1', organizationId: 'org-1', updatedAt: expected, deletedAt: null },
      data: { doc },
    });
    expect(model.design.update).not.toHaveBeenCalled();
    expect(model.$transaction).toHaveBeenCalledTimes(1);
  });

  it('excludes soft-deleted designs from a guarded name/preview update', async () => {
    const { repo, model } = makeRepo();
    const expected = new Date('2026-12-10T12:00:00.000Z');
    model.design.updateMany.mockResolvedValue({ count: 1 });
    model.design.findFirst.mockResolvedValue({ id: 'design-1' });

    await repo.update('design-1', 'org-1', { name: 'Renamed' }, expected);

    expect(model.design.updateMany).toHaveBeenCalledWith({
      where: { id: 'design-1', organizationId: 'org-1', updatedAt: expected, deletedAt: null },
      data: { name: 'Renamed' },
    });
    expect(model.designShare.updateMany).not.toHaveBeenCalled();
  });

  it('returns null when the updatedAt revision is stale', async () => {
    const { repo, model } = makeRepo();
    model.design.updateMany.mockResolvedValue({ count: 0 });

    await expect(repo.update(
      'design-1',
      'org-1',
      { name: 'Stale save' },
      new Date('2026-12-10T12:00:00.000Z'),
    )).resolves.toBeNull();
    expect(model.design.update).not.toHaveBeenCalled();
    expect(model.designShare.updateMany).not.toHaveBeenCalled();
  });

  it('does not clear share approval when a document revision is stale', async () => {
    const { repo, model } = makeRepo();
    model.design.updateMany.mockResolvedValue({ count: 0 });

    await expect(repo.update(
      'design-1',
      'org-1',
      { doc: { mode: 'image', outputs: [] } },
      new Date('2026-12-10T12:00:00.000Z'),
    )).resolves.toBeNull();
    expect(model.designShare.updateMany).not.toHaveBeenCalled();
  });

  it('preserves approval for name, preview, folder, and user-named updates', async () => {
    const { repo, model } = makeRepo();

    await repo.update('design-1', 'org-1', {
      name: 'Renamed', previewFileId: 'preview-1', folderId: 'folder-1', isUserNamed: true,
    });

    expect(model.$transaction).not.toHaveBeenCalled();
    expect(model.designShare.updateMany).not.toHaveBeenCalled();
    expect(model.design.update).toHaveBeenCalledWith({
      where: { id: 'design-1', organizationId: 'org-1', deletedAt: null },
      data: { name: 'Renamed', previewFileId: 'preview-1', folderId: 'folder-1', isUserNamed: true },
    });
  });
});

describe('DesignRepository — targeted template preview regeneration', () => {
  it('keeps targeted runs scoped to the caller organization by default', async () => {
    const { repo, model } = makeRepo();

    await repo.findTemplatesForPreviewRegen('org-1', ['system-template']);

    expect(model.designTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        deletedAt: null,
        id: { in: ['system-template'] },
        organizationId: 'org-1',
      },
    }));
  });

  it('includes system rows only through the explicit maintenance opt-in', async () => {
    const { repo, model } = makeRepo();

    await repo.findTemplatesForPreviewRegen('org-1', ['system-template'], true);

    expect(model.designTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        deletedAt: null,
        id: { in: ['system-template'] },
        OR: [{ organizationId: 'org-1' }, { isSystem: true }],
      },
    }));
  });
});

describe('DesignRepository — animated preview linking', () => {
  it('writes the thumbnail only while the captured revision is still current', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.findFirst.mockResolvedValue({
      thumbnailFileId: 'static-jpeg',
      previewRevision: 4,
    });
    model.designTemplate.updateMany.mockResolvedValue({ count: 1 });

    const result = await repo.linkTemplatePreview('tpl-1', 'org-1', 4, 'anim-webp');

    expect(model.designTemplate.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'tpl-1',
        organizationId: 'org-1',
        deletedAt: null,
        previewRevision: 4,
      },
      data: { thumbnailFileId: 'anim-webp' },
    });
    expect(result).toEqual({
      linked: true,
      currentThumbnailFileId: 'static-jpeg',
      previousThumbnailFileId: 'static-jpeg',
    });
  });

  it('reports a stale render and never writes when the revision moved on', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.findFirst.mockResolvedValue({
      thumbnailFileId: 'newer-webp',
      previewRevision: 5,
    });
    model.designTemplate.updateMany.mockResolvedValue({ count: 0 });

    const result = await repo.linkTemplatePreview('tpl-1', 'org-1', 4, 'older-webp');

    expect(result).toEqual({
      linked: false,
      currentThumbnailFileId: 'newer-webp',
      previousThumbnailFileId: null,
    });
  });

  it('loses the revision race when a save bumps it between the read and the write', async () => {
    const { repo, model } = makeRepo();
    // The read still sees the old revision, but the guarded UPDATE matches 0 rows
    // because a concurrent save already bumped it.
    model.designTemplate.findFirst.mockResolvedValue({
      thumbnailFileId: 'static-jpeg',
      previewRevision: 4,
    });
    model.designTemplate.updateMany.mockResolvedValue({ count: 0 });

    const result = await repo.linkTemplatePreview('tpl-1', 'org-1', 4, 'anim-webp');

    expect(result.linked).toBe(false);
    expect(result.previousThumbnailFileId).toBeNull();
  });

  it('reports a missing template without writing', async () => {
    const { repo, model } = makeRepo();
    model.designTemplate.findFirst.mockResolvedValue(null);
    model.designTemplate.updateMany.mockResolvedValue({ count: 0 });

    const result = await repo.linkTemplatePreview('tpl-1', 'org-1', 4, 'anim-webp');

    expect(result).toEqual({
      linked: false,
      currentThumbnailFileId: null,
      previousThumbnailFileId: null,
    });
  });
});

describe('DesignRepository — animated preview linking (legacy payloads)', () => {
  it('refuses a payload with no revision instead of dropping the WHERE clause', async () => {
    const { repo, model } = makeRepo();

    const result = await repo.linkTemplatePreview('tpl-1', 'org-1', undefined as any, 'anim-webp');

    expect(model.$transaction).not.toHaveBeenCalled();
    expect(model.designTemplate.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({
      linked: false,
      currentThumbnailFileId: null,
      previousThumbnailFileId: null,
    });
  });
});
