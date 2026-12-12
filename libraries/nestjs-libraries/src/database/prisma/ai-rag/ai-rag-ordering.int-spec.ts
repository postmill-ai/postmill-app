import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AiRagRepository } from './ai-rag.repository';

const formatVector = (values: number[]) => '[' + values.join(',') + ']';

describe('AiRagRepository index ordering (integration)', () => {
  it('never lets an older job replace content committed by a newer job', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'ordering-source';

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });

      const oldVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      const newVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      expect(newVersion).toBeGreaterThan(oldVersion);

      // Newer content commits first.
      const newer = await repository.replaceSourceChunks({
        organizationId,
        sourceType,
        sourceId,
        contentHash: 'new-hash',
        indexVersion: newVersion,
        chunks: ['The new pricing is 20 dollars.'],
        embeddings: [],
        pgvectorAvailable: false,
        formatVector,
      });
      expect(newer.applied).toBe(true);

      // The slow older job finishes afterwards and must become a no-op.
      const stale = await repository.replaceSourceChunks({
        organizationId,
        sourceType,
        sourceId,
        contentHash: 'old-hash',
        indexVersion: oldVersion,
        chunks: ['The old pricing is 10 dollars.'],
        embeddings: [],
        pgvectorAvailable: false,
        formatVector,
      });
      expect(stale).toEqual({ applied: false, rows: [] });

      expect(await repository.findContentHash(organizationId, sourceType, sourceId))
        .toEqual({ contentHash: 'new-hash' });
      await expect(repository.textSearchTerms(organizationId, ['new'], 5))
        .resolves.toEqual([
          { text: 'The new pricing is 20 dollars.', sourceType, sourceId, score: 1 },
        ]);
      await expect(repository.textSearchTerms(organizationId, ['old'], 5))
        .resolves.toEqual([]);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('converges on the newest submitted version under concurrent replacements', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'concurrent-source';

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });

      const oldVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      const newVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);

      const replace = (version: bigint, hash: string, chunk: string) =>
        repository.replaceSourceChunks({
          organizationId,
          sourceType,
          sourceId,
          contentHash: hash,
          indexVersion: version,
          chunks: [chunk],
          embeddings: [],
          pgvectorAvailable: false,
          formatVector,
        });

      await Promise.all([
        replace(oldVersion, 'old-hash', 'Old concurrent content.'),
        replace(newVersion, 'new-hash', 'New concurrent content.'),
      ]);

      expect(await repository.findContentHash(organizationId, sourceType, sourceId))
        .toEqual({ contentHash: 'new-hash' });
      await expect(repository.textSearchTerms(organizationId, ['new'], 5))
        .resolves.toEqual([
          { text: 'New concurrent content.', sourceType, sourceId, score: 1 },
        ]);
      await expect(repository.textSearchTerms(organizationId, ['old'], 5))
        .resolves.toEqual([]);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
