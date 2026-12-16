import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { RagService } from '../../../ai/governance/rag.service';
import {
  RagHit,
  VectorSourceVersionFilter,
  VectorStoreAdapter,
  VectorStorePoint,
} from '../../../ai/rag/vector-store.adapter';
import { AiRagRepository } from './ai-rag.repository';

const formatVector = (values: number[]) => '[' + values.join(',') + ']';

// In-memory external store that records writes/removals and understands the
// version-range delete filter, so the worker interleaving can be exercised
// without a real Qdrant/Pinecone instance.
class RecordingVectorStoreAdapter implements VectorStoreAdapter {
  readonly type = 'qdrant' as const;
  readonly points = new Map<string, { organizationId: string; point: VectorStorePoint }>();

  async probe(): Promise<boolean> {
    return true;
  }

  async search(): Promise<RagHit[]> {
    return [];
  }

  async upsertBatch(organizationId: string, points: VectorStorePoint[]): Promise<void> {
    for (const point of points) {
      this.points.set(point.id, { organizationId, point });
    }
  }

  async hasSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    return [...this.points.values()].some(
      ({ organizationId: orgId, point }) =>
        orgId === organizationId &&
        point.sourceType === sourceType &&
        point.sourceId === sourceId,
    );
  }

  async removeSource(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    versionFilter?: VectorSourceVersionFilter,
  ): Promise<void> {
    for (const [id, entry] of this.points) {
      const { point } = entry;
      if (
        entry.organizationId !== organizationId ||
        point.sourceType !== sourceType ||
        point.sourceId !== sourceId
      ) {
        continue;
      }
      if (!versionFilter) {
        this.points.delete(id);
        continue;
      }
      const version = point.indexVersion;
      const below = versionFilter.below !== undefined ? Number(versionFilter.below) : undefined;
      const atOrBelow =
        versionFilter.atOrBelow !== undefined ? Number(versionFilter.atOrBelow) : undefined;
      if (
        version === undefined ||
        (below !== undefined && version < below) ||
        (atOrBelow !== undefined && version <= atOrBelow)
      ) {
        this.points.delete(id);
      }
    }
  }
}

function createExternalService(repository: AiRagRepository, adapter: VectorStoreAdapter) {
  const embeddingModel = {
    doEmbed: async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => [0.1, 0.2, 0.3]),
    }),
  };
  // Object.create avoids RagService's constructor, which opens the worker Redis
  // client; these specs only exercise _doIndex's DB + external-store coordination.
  const service = Object.create(RagService.prototype) as any;
  Object.assign(service, {
    _aiRagRepository: repository,
    _aiModelProvider: {
      embeddingModel: async () => embeddingModel,
      resolveConfigForScope: async () => ({}),
    },
    _aiSettingsManager: {
      getSettings: async () => ({ ragSettings: { enabled: true, embeddingDimension: 3, vectorStore: 'qdrant' } }),
    },
    _budget: { recordSpend: async () => undefined },
    _ragSettingsCache: null,
    _logger: { debug() {}, log() {}, warn() {}, error() {} },
    _resolveStore: async () => ({ kind: 'external', adapter }),
  });
  return service;
}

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

  it('applies a legacy version-0 job while no newer submission exists, then drops it', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'legacy-source';

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });

      // A pre-deploy job carries no version and must keep working when it is
      // the only work for the source.
      const legacy = await repository.replaceSourceChunks({
        organizationId,
        sourceType,
        sourceId,
        contentHash: 'legacy-hash',
        indexVersion: BigInt(0),
        chunks: ['Legacy content.'],
        embeddings: [],
        pgvectorAvailable: false,
        formatVector,
      });
      expect(legacy.applied).toBe(true);
      expect(await repository.findContentHash(organizationId, sourceType, sourceId))
        .toEqual({ contentHash: 'legacy-hash' });

      // Once a post-upgrade submission allocates a version, the legacy job is
      // stale and cannot replace the newer content.
      const newVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      expect(newVersion).toBeGreaterThan(BigInt(0));
      const newer = await repository.replaceSourceChunks({
        organizationId,
        sourceType,
        sourceId,
        contentHash: 'new-hash',
        indexVersion: newVersion,
        chunks: ['New content.'],
        embeddings: [],
        pgvectorAvailable: false,
        formatVector,
      });
      expect(newer.applied).toBe(true);

      const staleLegacy = await repository.replaceSourceChunks({
        organizationId,
        sourceType,
        sourceId,
        contentHash: 'legacy-hash',
        indexVersion: BigInt(0),
        chunks: ['Legacy content.'],
        embeddings: [],
        pgvectorAvailable: false,
        formatVector,
      });
      expect(staleLegacy).toEqual({ applied: false, rows: [] });
      expect(await repository.findContentHash(organizationId, sourceType, sourceId))
        .toEqual({ contentHash: 'new-hash' });
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('allocates distinct versions for concurrent first submissions of a new source', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'fresh-source';

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });

      // Two workers submitting the first version of a never-indexed source at
      // the same time must both get a slot; neither may fail the unique key.
      const [a, b] = await Promise.all([
        repository.allocateSourceVersion(organizationId, sourceType, sourceId),
        repository.allocateSourceVersion(organizationId, sourceType, sourceId),
      ]);

      expect([a, b].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))).toEqual([BigInt(1), BigInt(2)]);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('converges the external store on the newest generation when a slow worker writes after a newer prune', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'interleaved-source';
    const adapter = new RecordingVectorStoreAdapter();
    let gatedVersion: number | undefined;
    let releaseSlowWrite!: () => void;
    let slowWriteEntered!: () => void;
    const waitForSlowWrite = new Promise<void>((resolve) => {
      slowWriteEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve;
    });
    const baseUpsert = adapter.upsertBatch.bind(adapter);
    adapter.upsertBatch = async (org, points) => {
      if (points[0]?.indexVersion === gatedVersion) {
        slowWriteEntered();
        await release;
      }
      await baseUpsert(org, points);
    };

    const embeddingModel = {
      doEmbed: async ({ values }: { values: string[] }) => ({
        embeddings: values.map(() => [0.1, 0.2, 0.3]),
      }),
    };
    // Object.create avoids RagService's constructor, which opens the worker Redis
    // client; this spec only exercises _doIndex's DB + external-store coordination.
    const service = Object.create(RagService.prototype) as any;
    Object.assign(service, {
      _aiRagRepository: repository,
      _aiModelProvider: {
        embeddingModel: async () => embeddingModel,
        resolveConfigForScope: async () => ({}),
      },
      _aiSettingsManager: {
        getSettings: async () => ({
          ragSettings: { enabled: true, embeddingDimension: 3, vectorStore: 'qdrant' },
        }),
      },
      _budget: { recordSpend: async () => undefined },
      _ragSettingsCache: null,
      _logger: { debug() {}, log() {}, warn() {}, error() {} },
      _resolveStore: async () => ({ kind: 'external', adapter }),
    });

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });
      const slowVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      gatedVersion = Number(slowVersion);

      const slow = (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Slow content.'],
        'slow-hash',
        slowVersion,
      );
      // The slow job has committed its local replacement and is paused just
      // before writing its external points.
      await waitForSlowWrite;

      // A newer submission now writes and prunes while the slow worker is paused.
      // The slow write then lands and must remove itself.
      const fastVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Fast content.'],
        'fast-hash',
        fastVersion,
      );
      releaseSlowWrite();
      await slow;

      const points = Array.from(adapter.points.values()).map((entry) => entry.point);
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        text: 'Fast content.',
        sourceId,
        indexVersion: Number(fastVersion),
      });
    } finally {
      releaseSlowWrite();
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('keeps the live generation when an unchanged re-save allocates a newer version mid-write', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'unchanged-resave-source';
    const adapter = new RecordingVectorStoreAdapter();
    let gatedVersion: number | undefined;
    let releaseWrite!: () => void;
    let writeEntered!: () => void;
    const waitForWrite = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const baseUpsert = adapter.upsertBatch.bind(adapter);
    adapter.upsertBatch = async (org, points) => {
      if (points[0]?.indexVersion === gatedVersion) {
        writeEntered();
        await release;
      }
      await baseUpsert(org, points);
    };
    const service = createExternalService(repository, adapter);

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });
      const liveVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      gatedVersion = Number(liveVersion);

      const indexing = (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Live content.'],
        'live-hash',
        liveVersion,
      );
      // The job has committed its local replacement and is paused before writing
      // its external points.
      await waitForWrite;

      // An unchanged re-save allocates a newer version before the hash check and
      // then queues nothing, so the live job's local rows are still current.
      const skippedVersion = await repository.allocateSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      );
      expect(skippedVersion).toBeGreaterThan(liveVersion);
      releaseWrite();
      await indexing;

      const points = Array.from(adapter.points.values()).map((entry) => entry.point);
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        text: 'Live content.',
        sourceId,
        indexVersion: Number(liveVersion),
      });
    } finally {
      releaseWrite();
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('completes a stale retry whose content is still the stored generation', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'failed-retry-source';
    const adapter = new RecordingVectorStoreAdapter();
    let failingVersion: number | undefined;
    let failed = false;
    const baseUpsert = adapter.upsertBatch.bind(adapter);
    adapter.upsertBatch = async (org, points) => {
      await baseUpsert(org, points);
      if (points[0]?.indexVersion === failingVersion && !failed) {
        failed = true;
        throw new Error('partial write');
      }
    };
    const service = createExternalService(repository, adapter);

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });
      const oldVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Old content.'],
        'old-hash',
        oldVersion,
      );

      const liveVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      failingVersion = Number(liveVersion);
      await expect(
        (service as any)._doIndex(
          organizationId,
          sourceType,
          sourceId,
          ['Stored content.'],
          'stored-hash',
          liveVersion,
        ),
      ).rejects.toThrow('partial write');

      // An unchanged re-save allocates the next version and is skipped, so the
      // retry is stale by version but still owns the live local rows.
      const skippedVersion = await repository.allocateSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      );
      expect(skippedVersion).toBeGreaterThan(liveVersion);

      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Stored content.'],
        'stored-hash',
        liveVersion,
      );

      const points = Array.from(adapter.points.values()).map((entry) => entry.point);
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        text: 'Stored content.',
        sourceId,
        indexVersion: Number(liveVersion),
      });
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('a stale retry leaves only the newer generation when that has the same content', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'same-content-retry-source';
    const adapter = new RecordingVectorStoreAdapter();
    let failingVersion: number | undefined;
    let failed = false;
    const baseUpsert = adapter.upsertBatch.bind(adapter);
    adapter.upsertBatch = async (org, points) => {
      await baseUpsert(org, points);
      if (points[0]?.indexVersion === failingVersion && !failed) {
        failed = true;
        throw new Error('store blip');
      }
    };
    const service = createExternalService(repository, adapter);

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });
      // v3 (content A) commits locally, then its external write fails.
      await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      const failing = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      failingVersion = Number(failing);
      await expect(
        (service as any)._doIndex(
          organizationId,
          sourceType,
          sourceId,
          ['A.'],
          'hash-a',
          failing,
        ),
      ).rejects.toThrow('store blip');

      // v4 (B) then v5 (A) both apply and write; v5 prunes below its version.
      const bVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['B.'],
        'hash-b',
        bVersion,
      );
      const aVersion = await repository.allocateSourceVersion(organizationId, sourceType, sourceId);
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['A.'],
        'hash-a',
        aVersion,
      );

      // The v3 retry is stale, and its own rows are gone even though the stored
      // content hash matches. It must not write a second generation.
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['A.'],
        'hash-a',
        failing,
      );

      const points = Array.from(adapter.points.values()).map((entry) => entry.point);
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        text: 'A.',
        sourceId,
        indexVersion: Number(aVersion),
      });
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('does not recreate a deleted source when a queued or in-flight index job completes', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiRagRepository(
      new PrismaRepository<'aIContentIndex'>(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `rag-order-org-${suffix}`;
    const sourceType = 'text';
    const sourceId = 'deleted-before-index-source';
    const adapter = new RecordingVectorStoreAdapter();
    const service = createExternalService(repository, adapter);
    // The external removal job is #1520's concern; this case only exercises the
    // local tombstone, so skip the Redis enqueue.
    (service as any)._enqueueSourceRemoval = async () => undefined;

    const countRows = () =>
      prisma.aIContentIndex.count({ where: { organizationId, sourceType, sourceId } });

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'RAG ordering org' } });

      // Queued job: the index route captured v1 but the worker has not run when
      // the Knowledge item is deleted.
      const queuedVersion = await repository.allocateSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      );
      await service.deleteItem(organizationId, sourceType, sourceId);
      expect(await countRows()).toBe(0);

      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Deleted content.'],
        'deleted-hash',
        queuedVersion,
      );
      expect(await countRows()).toBe(0);
      await expect(repository.findContentHash(organizationId, sourceType, sourceId))
        .resolves.toBeNull();

      // In-flight job: v3 is committed, v4 is submitted and still processing,
      // then the item is deleted (v5) before v4 completes.
      const liveVersion = await repository.allocateSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      );
      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Live content.'],
        'live-hash',
        liveVersion,
      );
      expect(await countRows()).toBe(1);

      const inFlightVersion = await repository.allocateSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      );
      await service.deleteItem(organizationId, sourceType, sourceId);
      expect(await countRows()).toBe(0);

      await (service as any)._doIndex(
        organizationId,
        sourceType,
        sourceId,
        ['Live content.'],
        'live-hash',
        inFlightVersion,
      );
      expect(await countRows()).toBe(0);
      await expect(repository.textSearchTerms(organizationId, ['Live'], 5))
        .resolves.toEqual([]);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
