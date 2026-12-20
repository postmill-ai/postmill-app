import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AiRagRepository } from './ai-rag.repository';

describe('AiRagRepository Brand Kit scoping (integration)', () => {
  it('keeps legacy rows and identical public source ids isolated across brands', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-org-${suffix}`;
    const brandAId = `rag-brand-a-${suffix}`;
    const brandBId = `rag-brand-b-${suffix}`;
    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG test org' } });
      await prisma.aIBrandProfile.createMany({
        data: [
          { id: brandAId, organizationId, name: 'Brand A' },
          { id: brandBId, organizationId, name: 'Brand B' },
        ],
      });
      await prisma.aIContentIndex.createMany({
        data: [
          { organizationId, sourceType: 'text', sourceId: 'shared', contentHash: 'legacy', chunk: 'Legacy' },
          { organizationId, sourceType: 'text', sourceId: `brand:${brandAId}:shared`, brandProfileId: brandAId, contentHash: 'a', chunk: 'A' },
          { organizationId, sourceType: 'text', sourceId: `brand:${brandBId}:shared`, brandProfileId: brandBId, contentHash: 'b', chunk: 'B' },
        ],
      });

      expect(await repository.getOrgContentIndexEntries(organizationId, undefined, true))
        .toHaveLength(1);
      expect(await repository.getOrgContentIndexEntries(organizationId, brandAId))
        .toHaveLength(1);
      expect(await repository.getOrgContentIndexEntries(organizationId))
        .toHaveLength(3);

      await repository.deleteContentIndexEntries(organizationId, 'text', 'shared', undefined, true);
      expect(await repository.getOrgContentIndexEntries(organizationId)).toHaveLength(2);
      await repository.deleteContentIndexEntries(organizationId, 'text', `brand:${brandAId}:shared`, brandAId);
      const remaining = await repository.getOrgContentIndexEntries(organizationId);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].brandProfileId).toBe(brandBId);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('aggregates status counts and latest timestamp per org, brand, and legacy scope', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-status-org-${suffix}`;
    const otherOrganizationId = `rag-status-other-${suffix}`;
    const brandId = `rag-status-brand-${suffix}`;
    try {
      await prisma.organization.createMany({
        data: [
          { id: organizationId, name: 'RAG status org' },
          { id: otherOrganizationId, name: 'RAG status other org' },
        ],
      });
      await prisma.aIBrandProfile.create({ data: { id: brandId, organizationId, name: 'Brand' } });
      await prisma.aIContentIndex.createMany({
        data: [
          {
            organizationId, sourceType: 'text', sourceId: `brand:${brandId}:a`, brandProfileId: brandId,
            contentHash: 'a1', chunk: 'First chunk', chunkIndex: 0,
            updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          },
          {
            organizationId, sourceType: 'text', sourceId: `brand:${brandId}:a`, brandProfileId: brandId,
            contentHash: 'a2', chunk: 'Second chunk', chunkIndex: 1,
            updatedAt: new Date('2026-01-05T00:00:00.000Z'),
          },
          {
            organizationId, sourceType: 'url', sourceId: `brand:${brandId}:b`, brandProfileId: brandId,
            contentHash: 'b1', chunk: 'Page', chunkIndex: 0,
            updatedAt: new Date('2026-01-03T00:00:00.000Z'),
          },
          {
            organizationId, sourceType: 'text', sourceId: 'legacy', contentHash: 'l1', chunk: 'Legacy',
            chunkIndex: 0, updatedAt: new Date('2026-01-04T00:00:00.000Z'),
          },
          {
            organizationId: otherOrganizationId, sourceType: 'text', sourceId: 'foreign',
            contentHash: 'f1', chunk: 'Foreign', chunkIndex: 0,
            updatedAt: new Date('2026-01-09T00:00:00.000Z'),
          },
        ],
      });

      await expect(repository.getOrgContentIndexStatus(organizationId, brandId)).resolves.toEqual({
        indexedItems: 2,
        lastIndexed: new Date('2026-01-05T00:00:00.000Z'),
      });
      await expect(repository.getOrgContentIndexStatus(organizationId, undefined, true)).resolves.toEqual({
        indexedItems: 1,
        lastIndexed: new Date('2026-01-04T00:00:00.000Z'),
      });
      await expect(repository.getOrgContentIndexStatus(organizationId)).resolves.toEqual({
        indexedItems: 3,
        lastIndexed: new Date('2026-01-05T00:00:00.000Z'),
      });
      await expect(repository.getOrgContentIndexStatus(organizationId, 'missing-brand')).resolves.toEqual({
        indexedItems: 0,
        lastIndexed: null,
      });
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: { in: [organizationId, otherOrganizationId] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('groups and paginates items in the database, returning only the requested page', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-org-${suffix}`;
    const otherOrganizationId = `rag-org-other-${suffix}`;
    const brandId = `rag-brand-${suffix}`;
    try {
      await prisma.organization.createMany({
        data: [
          { id: organizationId, name: 'RAG items org' },
          { id: otherOrganizationId, name: 'RAG other org' },
        ],
      });
      await prisma.aIBrandProfile.create({ data: { id: brandId, organizationId, name: 'Brand' } });
      await prisma.aIContentIndex.createMany({
        data: [
          { organizationId, sourceType: 'text', sourceId: `brand:${brandId}:a`, brandProfileId: brandId, contentHash: 'a1', chunk: 'Hello', chunkIndex: 0, createdAt: new Date('2026-01-01T00:00:00Z') },
          { organizationId, sourceType: 'text', sourceId: `brand:${brandId}:a`, brandProfileId: brandId, contentHash: 'a2', chunk: 'World!', chunkIndex: 1, createdAt: new Date('2026-01-02T00:00:00Z') },
          { organizationId, sourceType: 'url', sourceId: `brand:${brandId}:b`, brandProfileId: brandId, contentHash: 'b1', chunk: 'Page', chunkIndex: 0, createdAt: new Date('2026-01-03T00:00:00Z') },
          { organizationId, sourceType: 'text', sourceId: 'legacy', contentHash: 'l1', chunk: 'Legacy', chunkIndex: 0, createdAt: new Date('2026-01-04T00:00:00Z') },
          { organizationId: otherOrganizationId, sourceType: 'text', sourceId: 'foreign', contentHash: 'f1', chunk: 'Foreign', chunkIndex: 0, createdAt: new Date('2026-01-05T00:00:00Z') },
        ],
      });

      const page = await repository.getOrgContentIndexItemsPage(organizationId, {
        brandProfileId: brandId,
        offset: 0,
        limit: 1,
      });
      expect(page).toHaveLength(1);
      expect(page[0]).toEqual({
        sourceType: 'url',
        sourceId: `brand:${brandId}:b`,
        indexedDate: new Date('2026-01-03T00:00:00Z'),
        chunkCount: 1,
        charCount: 4,
      });
      expect(await repository.countOrgContentIndexItems(organizationId, { brandProfileId: brandId })).toBe(2);

      const secondPage = await repository.getOrgContentIndexItemsPage(organizationId, {
        brandProfileId: brandId,
        offset: 1,
        limit: 1,
      });
      expect(secondPage).toEqual([{
        sourceType: 'text',
        sourceId: `brand:${brandId}:a`,
        indexedDate: new Date('2026-01-02T00:00:00Z'),
        chunkCount: 2,
        charCount: 11,
      }]);

      const filtered = await repository.getOrgContentIndexItemsPage(organizationId, {
        brandProfileId: brandId,
        sourceType: 'text',
        offset: 0,
        limit: 20,
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].sourceId).toBe(`brand:${brandId}:a`);
      expect(await repository.countOrgContentIndexItems(organizationId, { brandProfileId: brandId, sourceType: 'text' })).toBe(1);

      expect(await repository.countOrgContentIndexItems(organizationId, { unassigned: true })).toBe(1);
      expect(await repository.countOrgContentIndexItems(organizationId)).toBe(3);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [organizationId, otherOrganizationId] } } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
