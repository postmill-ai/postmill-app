import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AiRagRepository } from './ai-rag.repository';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function() { return { model: {} }; }),
}));

const model: any = {
  aIContentIndex: {
    findMany: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn(),
    create: vi.fn(),
  },
  aIRagSourceVersion: {
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  $queryRawUnsafe: vi.fn().mockResolvedValue([]),
  $executeRawUnsafe: vi.fn(),
  $transaction: vi.fn(async (fn: any) => fn(model)),
};
const repository = new AiRagRepository({ model } as any);

describe('AiRagRepository Brand Kit filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    model.aIContentIndex.create.mockImplementation(({ data }: any) => ({ id: 'chunk-1', ...data }));
  });

  it('filters BM25 rows by org and brand', async () => {
    await repository.findChunksForBm25('org-1', 'brand-1');
    expect(model.aIContentIndex.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', brandProfileId: 'brand-1', chunk: { not: null } },
      select: { id: true, chunk: true, sourceType: true, sourceId: true },
      take: 500,
    });
  });

  it('parameterizes the brand in vector and text searches', async () => {
    await repository.vectorSearch('org-1', '[0.1]', 5, 'brand-1');
    expect(model.$queryRawUnsafe.mock.calls[0][0]).toContain('ci."brandProfileId" = $4');
    expect(model.$queryRawUnsafe.mock.calls[0].slice(1)).toEqual(['[0.1]', 'org-1', 5, 'brand-1']);

    await repository.textSearchTerms('org-1', ['fact'], 5, 'brand-1');
    expect(model.$queryRawUnsafe.mock.calls[1][0]).toContain('ci."brandProfileId" = $4');
    expect(model.$queryRawUnsafe.mock.calls[1].slice(1)).toEqual(['fact', 'org-1', 5, 'brand-1']);
  });

  it('stores the brand on replacement chunks and scopes deletion', async () => {
    await repository.replaceSourceChunks({
      organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', contentHash: 'hash',
      indexVersion: 1n,
      chunks: ['Fact'], embeddings: [], pgvectorAvailable: false, brandProfileId: 'brand-1',
      formatVector: (values) => values.join(','),
    });
    expect(model.aIContentIndex.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ brandProfileId: 'brand-1' }),
    });
    await repository.deleteContentIndexEntries('org-1', 'text', 'source-1', 'brand-1');
    expect(model.aIContentIndex.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', brandProfileId: 'brand-1' },
    });
  });

  it('isolates legacy unassigned rows for listing and deletion', async () => {
    await repository.getOrgContentIndexEntries('org-1', undefined, true);
    expect(model.aIContentIndex.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: 'org-1', brandProfileId: null },
    }));
    await repository.deleteContentIndexEntries('org-1', 'text', 'legacy-1', undefined, true);
    expect(model.aIContentIndex.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', sourceType: 'text', sourceId: 'legacy-1', brandProfileId: null },
    });
  });

  it('aggregates status with a grouped count and max updatedAt without selecting chunk text', async () => {
    model.$queryRawUnsafe.mockResolvedValueOnce([{
      indexedItems: 2n,
      lastIndexed: '2026-01-02T03:04:05.000Z',
    }]);

    await expect(repository.getOrgContentIndexStatus('org-1', 'brand-1')).resolves.toEqual({
      indexedItems: 2,
      lastIndexed: new Date('2026-01-02T03:04:05.000Z'),
    });
    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('COUNT(*)::int AS "indexedItems"');
    expect(sql).toContain('MAX(grouped."lastIndexedAt") AS "lastIndexed"');
    expect(sql).toContain('MAX(ci."updatedAt") AS "lastIndexedAt"');
    expect(sql).toContain('WHERE ci."organizationId" = $1 AND ci."brandProfileId" = $2');
    expect(sql).toContain('GROUP BY ci."sourceType", ci."sourceId"');
    expect(sql).not.toContain('ci.chunk');
    expect(params).toEqual(['org-1', 'brand-1']);
    expect(model.aIContentIndex.findMany).not.toHaveBeenCalled();
  });

  it('scopes status to unassigned legacy rows and handles an empty index', async () => {
    model.$queryRawUnsafe.mockResolvedValueOnce([]);

    await expect(repository.getOrgContentIndexStatus('org-1', undefined, true)).resolves.toEqual({
      indexedItems: 0,
      lastIndexed: null,
    });
    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WHERE ci."organizationId" = $1 AND ci."brandProfileId" IS NULL');
    expect(params).toEqual(['org-1']);
  });

  it('groups, counts, and paginates items in SQL without selecting chunk contents', async () => {
    model.$queryRawUnsafe
      .mockResolvedValueOnce([
        {
          sourceType: 'text',
          sourceId: 'brand:brand-1:shared',
          indexedDate: new Date('2026-01-02T00:00:00.000Z'),
          chunkCount: 2,
          charCount: 9,
        },
      ])
      .mockResolvedValueOnce([{ total: 3 }]);

    const rows = await repository.getOrgContentIndexItemsPage('org-1', {
      sourceType: 'text',
      brandProfileId: 'brand-1',
      offset: 20,
      limit: 1,
    });

    expect(rows).toEqual([{
      sourceType: 'text',
      sourceId: 'brand:brand-1:shared',
      indexedDate: new Date('2026-01-02T00:00:00.000Z'),
      chunkCount: 2,
      charCount: 9,
    }]);
    const [pageSql, ...pageParams] = model.$queryRawUnsafe.mock.calls[0];
    expect(pageSql).toContain('WHERE ci."organizationId" = $1 AND ci."brandProfileId" = $2 AND ci."sourceType" = $3');
    expect(pageSql).toContain('GROUP BY ci."sourceType", ci."sourceId"');
    expect(pageSql).toContain('COALESCE(SUM(CHAR_LENGTH(ci.chunk)), 0)::int AS "charCount"');
    expect(pageSql).toContain('LIMIT $4 OFFSET $5');
    expect(pageSql).not.toContain('ci.chunk AS');
    expect(pageSql).not.toContain('ci.chunk,');
    expect(pageParams).toEqual(['org-1', 'brand-1', 'text', 1, 20]);

    await expect(repository.countOrgContentIndexItems('org-1', {
      sourceType: 'text',
      brandProfileId: 'brand-1',
    })).resolves.toBe(3);
    const [countSql, ...countParams] = model.$queryRawUnsafe.mock.calls[1];
    expect(countSql).toContain('SELECT COUNT(*)::int AS "total"');
    expect(countSql).toContain('GROUP BY ci."sourceType", ci."sourceId"');
    expect(countParams).toEqual(['org-1', 'brand-1', 'text']);
  });

  it('scopes item pages to legacy unassigned rows and validates pagination bounds', async () => {
    model.$queryRawUnsafe.mockResolvedValue([]);
    await repository.getOrgContentIndexItemsPage('org-1', { unassigned: true, offset: 0, limit: 20 });
    const [sql, ...params] = model.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WHERE ci."organizationId" = $1 AND ci."brandProfileId" IS NULL');
    expect(params).toEqual(['org-1', 20, 0]);

    await expect(repository.getOrgContentIndexItemsPage('org-1', { offset: -1, limit: 20 }))
      .rejects.toThrow('Invalid offset');
    await expect(repository.getOrgContentIndexItemsPage('org-1', { offset: 0, limit: 0 }))
      .rejects.toThrow('Invalid limit');
  });
});
