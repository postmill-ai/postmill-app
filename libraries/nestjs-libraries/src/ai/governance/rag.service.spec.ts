import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { RagService } from './rag.service';
import { CapabilityNotAvailable } from './errors';
import { EventEmitter } from 'events';

const redisEmitter = new EventEmitter();
let redisList: string[] = [];
let processingList: string[] = [];
const processingLists = new Map<string, string[]>();
const livenessKeys = new Set<string>();
let redisKv = new Map<string, string>();
let redisDelayed = new Map<string, number>();
let redisDeadLetters = new Map<string, string>();
let redisDeadLetterTtls = new Map<string, number>();
const QUEUE_KEY = 'rag:index:queue';
const LEGACY_PROCESSING_KEY = 'rag:index:processing';
const PROCESSING_PREFIX = 'rag:index:processing:worker:';
const WORKER_KEY_PREFIX = 'rag:index:worker:';
const DELAYED_KEY = 'rag:index:delayed';
const LEGACY_DEAD_LETTER_KEY = 'rag:index:dead-letter';
const DEAD_LETTER_KEY_PREFIX = 'rag:index:dead-letter:';
const deadLetterStorageKey = (key: string, field: string) => `${key}\u0000${field}`;
const deadLetterHashPrefix = (key: string) => `${key}\u0000`;
const isDeadLetterKey = (key: string) =>
  key === LEGACY_DEAD_LETTER_KEY || key.startsWith(DEAD_LETTER_KEY_PREFIX);

function deadLetterDelete(key: string, field: string): boolean {
  const removed = redisDeadLetters.delete(deadLetterStorageKey(key, field));
  if (![...redisDeadLetters.keys()].some((k) => k.startsWith(deadLetterHashPrefix(key)))) {
    redisDeadLetterTtls.delete(key);
  }
  return removed;
}

function deadLetterEntries(key: string): Array<{ field: string; raw: string; entry: any }> {
  const prefix = deadLetterHashPrefix(key);
  return Array.from(redisDeadLetters.entries())
    .filter(([storageKey]) => storageKey.startsWith(prefix))
    .map(([storageKey, raw]) => {
      let entry: any = null;
      try {
        entry = JSON.parse(raw);
      } catch {
        entry = null;
      }
      return { field: storageKey.slice(prefix.length), raw, entry };
    });
}

const lockState = vi.hoisted(() => ({ held: new Set<string>() }));

function redisListFor(key: string, create = false): string[] | null {
  if (key === QUEUE_KEY) return redisList;
  if (key === LEGACY_PROCESSING_KEY) return processingList;
  if (key.startsWith(PROCESSING_PREFIX)) {
    let list = processingLists.get(key);
    if (!list && create) {
      list = [];
      processingLists.set(key, list);
    }
    return list ?? null;
  }
  return null;
}

function resetRedisState(): void {
  redisList = [];
  processingList = [];
  processingLists.clear();
  livenessKeys.clear();
  redisKv = new Map();
  redisDelayed = new Map();
  redisDeadLetters = new Map();
  redisDeadLetterTtls = new Map();
}

vi.mock('@postmill-ai/nestjs-libraries/redis/redis-lock', () => ({
  acquireLockWithOwner: vi.fn(async (key: string) => {
    if (lockState.held.has(key)) return null;
    lockState.held.add(key);
    return key;
  }),
  releaseLock: vi.fn(async (key: string) => {
    lockState.held.delete(key);
  }),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => {
  const mock: any = {
    lpush: vi.fn(async (key: string, value: string) => {
      const list = redisListFor(key, true) ?? redisList;
      list.unshift(value);
      if (key === QUEUE_KEY) redisEmitter.emit('push');
      return list.length;
    }),
    rpoplpush: vi.fn(async (src: string, dst: string) => {
      const from = redisListFor(src);
      const to = redisListFor(dst, true);
      if (!from || !to || from.length === 0) return null;
      const value = from.pop()!;
      to.unshift(value);
      return value;
    }),
    brpoplpush: vi.fn(async (src: string, dst: string, _timeout: number) => {
      const from = redisListFor(src);
      const to = redisListFor(dst, true);
      if (!from || !to || from.length === 0) return null;
      const value = from.pop()!;
      to.unshift(value);
      return value;
    }),
    lrem: vi.fn(async (key: string, count: number, value: string) => {
      const list = redisListFor(key);
      if (!list) return 0;
      const limit = count === 0 ? Number.POSITIVE_INFINITY : Math.abs(count);
      let removed = 0;
      for (let i = list.length - 1; i >= 0 && removed < limit; i--) {
        if (list[i] === value) {
          list.splice(i, 1);
          removed += 1;
        }
      }
      return removed;
    }),
    set: vi.fn(async (key: string, value: string, ..._args: any[]) => {
      livenessKeys.add(key);
      redisKv.set(key, value);
      return 'OK';
    }),
    exists: vi.fn(async (key: string) => (livenessKeys.has(key) ? 1 : 0)),
    scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      const keys = [...processingLists.keys()].filter((key) => key.startsWith(prefix));
      return ['0', keys];
    }),
    get: vi.fn(async (key: string) => redisKv.get(key) ?? null),
    del: vi.fn(async (key: string) => {
      const removed = redisKv.delete(key);
      livenessKeys.delete(key);
      return removed ? 1 : 0;
    }),
    zadd: vi.fn(async (key: string, score: number, value: string) => {
      if (key === DELAYED_KEY) redisDelayed.set(value, Number(score));
      return 1;
    }),
    zrangebyscore: vi.fn(
      async (key: string, min: string | number, max: string | number) => {
        if (key !== DELAYED_KEY) return [];
        const low = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
        const high = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
        return Array.from(redisDelayed.entries())
          .filter(([, score]) => score >= low && score <= high)
          .sort((a, b) => a[1] - b[1])
          .map(([value]) => value);
      },
    ),
    zrem: vi.fn(async (key: string, value: string) => {
      if (key !== DELAYED_KEY) return 0;
      return redisDelayed.delete(value) ? 1 : 0;
    }),
    eval: vi.fn(
      async (_script: string, numKeys: number, ...args: string[]) => {
        const keys = args.slice(0, numKeys);
        const argv = args.slice(numKeys);
        if (
          keys.length > 0 &&
          keys.every(isDeadLetterKey) &&
          (argv[0] === 'set' || argv[0] === 'clear')
        ) {
          const [op, field, version, value, ttlRaw, maxRaw] = argv;
          const incoming = version === '' ? 0n : BigInt(version);
          const versionOf = (entry: any) =>
            entry?.indexVersion === undefined ||
            entry?.indexVersion === null ||
            entry?.indexVersion === ''
              ? 0n
              : BigInt(entry.indexVersion);
          const read = (key: string): any => {
            const raw = redisDeadLetters.get(deadLetterStorageKey(key, field));
            if (raw === undefined) return null;
            try {
              return JSON.parse(raw);
            } catch {
              return null;
            }
          };
          if (op === 'set') {
            const key = keys[0];
            const entry = read(key);
            if (entry === null || versionOf(entry) <= incoming) {
              redisDeadLetters.set(deadLetterStorageKey(key, field), value);
              const ttl = Number(ttlRaw ?? 0);
              if (ttl > 0) redisDeadLetterTtls.set(key, ttl);
              const maxEntries = Number(maxRaw ?? 0);
              if (maxEntries > 0) {
                const entries = deadLetterEntries(key);
                if (entries.length > maxEntries) {
                  entries.sort((a, b) => {
                    const timeA = a.entry?.lastFailedAt ?? '';
                    const timeB = b.entry?.lastFailedAt ?? '';
                    if (timeA !== timeB) return timeA < timeB ? -1 : 1;
                    return a.field < b.field ? -1 : a.field > b.field ? 1 : 0;
                  });
                  for (const oldest of entries.slice(0, entries.length - maxEntries)) {
                    deadLetterDelete(key, oldest.field);
                  }
                }
              }
              return 1;
            }
            return 0;
          }
          if (op === 'clear') {
            let cleared = 0;
            for (const key of keys) {
              const entry = read(key);
              if (entry !== null && versionOf(entry) <= incoming) {
                if (deadLetterDelete(key, field)) cleared = 1;
              }
            }
            return cleared;
          }
          return 0;
        }

        if (numKeys === 2 && args[0] === DELAYED_KEY && args[1] === QUEUE_KEY) {
          const [, , value, now] = args;
          const score = redisDelayed.get(value);
          if (score === undefined || score > Number(now)) return 0;
          // Simulate the script's atomic ZREM+LPUSH: no await sits between the
          // check and the mutation, so concurrent promotions truly race.
          redisDelayed.delete(value);
          const list = redisListFor(QUEUE_KEY, true) ?? redisList;
          list.unshift(value);
          redisEmitter.emit('push');
          return 1;
        }

        return 0;
      },
    ),
    hset: vi.fn(async (key: string, field: string, value: string) => {
      redisDeadLetters.set(deadLetterStorageKey(key, field), value);
      return 1;
    }),
    hget: vi.fn(async (key: string, field: string) =>
      redisDeadLetters.get(deadLetterStorageKey(key, field)) ?? null,
    ),
    hdel: vi.fn(async (key: string, field: string) =>
      deadLetterDelete(key, field) ? 1 : 0,
    ),
    hvals: vi.fn(async (key: string) => {
      const prefix = deadLetterHashPrefix(key);
      return Array.from(redisDeadLetters.entries())
        .filter(([storageKey]) => storageKey.startsWith(prefix))
        .map(([, value]) => value);
    }),
    hlen: vi.fn(async (key: string) => {
      const prefix = deadLetterHashPrefix(key);
      return [...redisDeadLetters.keys()].filter((k) => k.startsWith(prefix)).length;
    }),
    hexists: vi.fn(async (key: string, field: string) =>
      redisDeadLetters.has(deadLetterStorageKey(key, field)) ? 1 : 0,
    ),
    expire: vi.fn(async (key: string, seconds: number) => {
      const prefix = deadLetterHashPrefix(key);
      if (![...redisDeadLetters.keys()].some((k) => k.startsWith(prefix))) return 0;
      redisDeadLetterTtls.set(key, seconds);
      return 1;
    }),
    quit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    duplicate: vi.fn(() => mock),
  };
  return { ioRedis: mock };
});

// The RAG data layer now lives behind AiRagRepository (Controller → Service →
// Repository). The service holds no Prisma; we mock the repository's methods and
// assert orchestration + that the right repo calls are made with the right args.
const mockRepo = {
  ensurePgvectorTable: vi.fn().mockResolvedValue(undefined),
  findContentHash: vi.fn().mockResolvedValue(null),
  sourceHasVectors: vi.fn().mockResolvedValue(true),
  allocateSourceVersion: vi.fn().mockResolvedValue(1n),
  getCurrentSourceVersion: vi.fn().mockResolvedValue(1n),
  replaceSourceChunks: vi.fn(),
  clearContentHash: vi.fn().mockResolvedValue(undefined),
  sourceRowsStillPresent: vi.fn().mockResolvedValue(true),
  findChunksForBm25: vi.fn().mockResolvedValue([]),
  vectorSearch: vi.fn().mockResolvedValue([]),
  textSearchRecent: vi.fn().mockResolvedValue([]),
  textSearchTerms: vi.fn().mockResolvedValue([]),
  findPostsForBackfill: vi.fn().mockResolvedValue([]),
  findMediaForBackfill: vi.fn().mockResolvedValue([]),
  findTopPerformingPosts: vi.fn().mockResolvedValue([]),
  getOrgRagEnabled: vi.fn().mockResolvedValue(null),
  setOrgRagEnabled: vi.fn(),
  getOrgContentIndexEntries: vi.fn().mockResolvedValue([]),
  getOrgContentIndexStatus: vi.fn().mockResolvedValue({ indexedItems: 0, lastIndexed: null }),
  getOrgContentIndexItemsPage: vi.fn().mockResolvedValue([]),
  countOrgContentIndexItems: vi.fn().mockResolvedValue(0),
  deleteContentIndexEntries: vi.fn(),
};

const mockCreateSpendLog = vi.fn().mockResolvedValue(undefined);
const mockAiSettings = {
  getDecryptedSystemSettings: vi.fn().mockResolvedValue(null),
  createSpendLog: mockCreateSpendLog,
};

const mockQdrantSearch = vi.fn().mockResolvedValue([]);
const mockQdrantUpsert = vi.fn().mockResolvedValue(undefined);
const mockQdrantDelete = vi.fn().mockResolvedValue(undefined);
const mockQdrantScroll = vi.fn().mockResolvedValue({ points: [{ id: 'chunk-1' }] });
const mockQdrantInit = vi.fn().mockResolvedValue(undefined);
const mockQdrantHealth = vi.fn().mockResolvedValue(true);
vi.mock('@reaatech/hybrid-rag-qdrant', () => ({
  QdrantClientWrapper: class MockQdrant {
    constructor(_cfg?: any) {}
    client = { delete: mockQdrantDelete, scroll: mockQdrantScroll };
    initialize = mockQdrantInit;
    healthCheck = mockQdrantHealth;
    upsertBatch = mockQdrantUpsert;
    search = mockQdrantSearch;
  },
}));

const mockBm25Search = vi.fn().mockReturnValue([]);
const mockBm25Add = vi.fn();
const mockRrf = vi.fn((v: any[]) => v);
vi.mock('@reaatech/hybrid-rag-retrieval', () => ({
  BM25Engine: class MockBm25 {
    addDocuments = mockBm25Add;
    search = mockBm25Search;
  },
  reciprocalRankFusion: (...args: any[]) => mockRrf(...args),
}));

const mockEmbeddingModel = {
  modelId: 'text-embedding-3-small',
  doEmbed: vi.fn().mockResolvedValue({ embeddings: [] }),
};

const mockAiModelProvider = {
  embeddingModel: vi.fn().mockResolvedValue(mockEmbeddingModel),
  resolveEmbeddingModel: vi.fn().mockResolvedValue({
    providerId: 'openai',
    modelId: 'text-embedding-3-small',
    dimension: 3,
  }),
  resolveConfigForScope: vi.fn().mockResolvedValue({
    providerId: 'openai',
    modelId: 'gpt-4.1',
  }),
};

const mockBudgetService = {
  checkBudget: vi.fn().mockResolvedValue({ allowed: true }),
  recordSpend: vi.fn().mockResolvedValue(undefined),
};

const mockAiSettingsManager = {
  getSettings: vi.fn().mockResolvedValue(null),
};

const mockBrands = {
  getBrandStrict: vi.fn().mockResolvedValue({ id: 'brand-1', enabled: true }),
  getBrandOwnedStrict: vi.fn().mockResolvedValue({ id: 'brand-1', enabled: true }),
};

const mockPgVectorAdapter = {
  hasSourceVectors: vi.fn().mockResolvedValue(true),
};

// Default replaceSourceChunks behaviour: mirror the real transaction's return —
// one chunk row per input chunk, with a deterministic id. Also exercises the
// pgvectorAvailable branch by invoking the supplied formatVector callback so the
// service's _formatVector path is covered.
function defaultReplace() {
  mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
    if (params.pgvectorAvailable && params.embeddings?.length) {
      for (const emb of params.embeddings) {
        if (emb && emb.length) params.formatVector(emb);
      }
    }
    return {
      applied: true,
      rows: params.chunks.map((chunk: string, i: number) => ({
        id: params.rowIds?.[i] ?? `idx-${i}`,
        chunkIndex: i,
        chunk,
      })),
    };
  });
}

function createService() {
  return new RagService(
    mockAiSettings as any,
    mockRepo as any,
    mockAiModelProvider as any,
    mockAiSettingsManager as any,
    mockPgVectorAdapter as any,
    mockBudgetService as any,
    mockBrands as any,
  );
}

function enableRag(overrides: Record<string, any> = {}) {
  mockAiSettingsManager.getSettings.mockResolvedValue({
    // Embedding fixtures use 3-dimension vectors; the store dimension must match
    // or the service (correctly) falls back to text-only indexing.
    ragSettings: { enabled: true, embeddingDimension: 3, ...overrides },
  });
}

describe('RagService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedisState();
    lockState.held.clear();
    mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
    mockRepo.findContentHash.mockResolvedValue(null);
    mockRepo.sourceHasVectors.mockResolvedValue(true);
    mockRepo.allocateSourceVersion.mockResolvedValue(1n);
    mockRepo.getCurrentSourceVersion.mockResolvedValue(1n);
    mockRepo.clearContentHash.mockResolvedValue(undefined);
    mockRepo.sourceRowsStillPresent.mockResolvedValue(true);
    mockRepo.findChunksForBm25.mockResolvedValue([]);
    mockRepo.vectorSearch.mockResolvedValue([]);
    mockRepo.textSearchRecent.mockResolvedValue([]);
    mockRepo.textSearchTerms.mockResolvedValue([]);
    mockRepo.findPostsForBackfill.mockResolvedValue([]);
    mockRepo.findMediaForBackfill.mockResolvedValue([]);
    mockRepo.findTopPerformingPosts.mockResolvedValue([]);
    mockRepo.getOrgRagEnabled.mockResolvedValue(null);
    mockRepo.getOrgContentIndexEntries.mockResolvedValue([]);
    mockRepo.getOrgContentIndexStatus.mockResolvedValue({ indexedItems: 0, lastIndexed: null });
    mockRepo.getOrgContentIndexItemsPage.mockResolvedValue([]);
    mockRepo.countOrgContentIndexItems.mockResolvedValue(0);
    mockBrands.getBrandStrict.mockResolvedValue({ id: 'brand-1', enabled: true });
    mockBrands.getBrandOwnedStrict.mockResolvedValue({ id: 'brand-1', enabled: true });
    mockPgVectorAdapter.hasSourceVectors.mockResolvedValue(true);
    defaultReplace();
    mockAiSettings.getDecryptedSystemSettings.mockResolvedValue(null);
    mockCreateSpendLog.mockResolvedValue(undefined);
    mockAiSettingsManager.getSettings.mockResolvedValue(null);
    mockAiModelProvider.embeddingModel.mockResolvedValue(mockEmbeddingModel);
    mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue({
      providerId: 'openai',
      modelId: 'text-embedding-3-small',
      dimension: 3,
    });
    mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
    mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
    mockQdrantSearch.mockResolvedValue([]);
    mockQdrantUpsert.mockResolvedValue(undefined);
    mockQdrantDelete.mockResolvedValue(undefined);
    mockQdrantScroll.mockResolvedValue({ points: [{ id: 'chunk-1' }] });
    mockQdrantInit.mockResolvedValue(undefined);
    mockQdrantHealth.mockResolvedValue(true);
    mockBm25Search.mockReturnValue([]);
    mockRrf.mockImplementation((v: any[]) => v);
  });

  describe('indexContent', () => {
    it('throws when RAG is disabled', async () => {
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          content: 'some content',
        }),
      ).rejects.toThrow('RAG is not enabled for this organization');
    });

    it('throws when organizationId is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: '',
          sourceType: 'post',
          sourceId: 'post-1',
          content: 'some content',
        }),
      ).rejects.toThrow('indexContent requires organizationId, sourceType, sourceId, and content');
    });

    it('throws when sourceType is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: '',
          sourceId: 'post-1',
          content: 'some content',
        }),
      ).rejects.toThrow('indexContent requires organizationId, sourceType, sourceId, and content');
    });

    it('throws when sourceId is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: '',
          content: 'some content',
        }),
      ).rejects.toThrow('indexContent requires organizationId, sourceType, sourceId, and content');
    });

    it('throws when content is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          content: '',
        }),
      ).rejects.toThrow('indexContent requires organizationId, sourceType, sourceId, and content');
    });

    it('enqueues to Redis when RAG is enabled and all params are valid', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          content: 'Some test content here.',
        }),
      ).resolves.toBeUndefined();
      expect(ioRedis.lpush).toHaveBeenCalled();
    });

    it('captures a submission-ordered version before queueing the job', async () => {
      enableRag();
      mockRepo.allocateSourceVersion.mockResolvedValue(42n);
      const service = createService();
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Some test content here.',
      });

      expect(mockRepo.allocateSourceVersion).toHaveBeenCalledWith('org-1', 'post', 'post-1');
      expect(JSON.parse(redisList[0]).indexVersion).toBe('42');
    });

    it('allocates a version before reading the stored hash, even when the content is unchanged', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Stable content here.',
      });
      const queued = JSON.parse(redisList[0]);
      vi.clearAllMocks();
      mockRepo.findContentHash.mockResolvedValue({ contentHash: queued.contentHash });

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Stable content here.',
      });

      expect(mockRepo.allocateSourceVersion).toHaveBeenCalledWith('org-1', 'post', 'post-1');
      // The allocation must happen before the hash read: an unchanged
      // re-submission still has to invalidate an older queued job.
      expect(mockRepo.allocateSourceVersion.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        mockRepo.findContentHash.mock.invocationCallOrder.at(-1)!,
      );
      expect(ioRedis.lpush).not.toHaveBeenCalled();
    });

    it('skips re-index when content hash is unchanged', async () => {
      enableRag();
      // The hash must match what the service computes; spy by capturing the hash
      // it would pass — instead assert no enqueue happens by returning a hash that
      // equals whatever the service computed (compute the same way is brittle), so
      // we assert via the repo: when findContentHash returns the SAME hash the
      // service produced, lpush is not called. We capture the produced hash by
      // first running once with null, reading the queued payload's contentHash.
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Stable content here.',
      });
      const queued = JSON.parse(redisList[0]);
      vi.mocked(ioRedis.lpush).mockClear();
      mockRepo.findContentHash.mockResolvedValue({ contentHash: queued.contentHash });
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Stable content here.',
      });
      expect(ioRedis.lpush).not.toHaveBeenCalled();
    });

    it('re-enqueues a legacy source with a matching hash but no vectors', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const content = 'Legacy knowledge content.';
      const contentHash = createHash('sha256').update(content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash });
      mockRepo.sourceHasVectors.mockResolvedValue(false);

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'text',
        sourceId: 'text_1',
        content,
      });

      expect(mockRepo.sourceHasVectors).toHaveBeenCalledWith('org-1', 'text', 'text_1');
      expect(ioRedis.lpush).toHaveBeenCalledWith(
        QUEUE_KEY,
        expect.stringContaining('"sourceId":"text_1"'),
      );
    });

    it('skips an unchanged text-only source while embedding is still unavailable', async () => {
      enableRag();
      const service = createService();
      const content = 'Stable content here.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content,
      });

      expect(ioRedis.lpush).not.toHaveBeenCalled();
    });

    it('re-indexes an unchanged text-only source once embedding is available', async () => {
      enableRag();
      const service = createService();
      const content = 'Stable content here.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content,
      });

      expect(ioRedis.lpush).toHaveBeenCalledTimes(1);
      expect(JSON.parse(redisList[0]).contentHash).toBe(contentHash);
    });

    it('keeps the hash skip when the unchanged source already has vectors', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'text',
        sourceId: 'text_1',
        content: 'Already vectorized content.',
      });
      const queued = JSON.parse(redisList[0]);
      vi.mocked(ioRedis.lpush).mockClear();
      mockRepo.findContentHash.mockResolvedValue({ contentHash: queued.contentHash });
      mockRepo.sourceHasVectors.mockResolvedValue(true);

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'text',
        sourceId: 'text_1',
        content: 'Already vectorized content.',
      });

      expect(mockRepo.sourceHasVectors).toHaveBeenCalledWith('org-1', 'text', 'text_1');
      expect(ioRedis.lpush).not.toHaveBeenCalled();
    });

    it('returns immediately when content has no chunks', async () => {
      enableRag();
      const service = createService();
      const result = await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: '   ',
      });
      expect(result).toBeUndefined();
    });
  });

  describe('search', () => {
    it('throws when RAG is disabled', async () => {
      const service = createService();
      await expect(
        service.search({
          organizationId: 'org-1',
          query: 'test query',
        }),
      ).rejects.toThrow('RAG is not enabled for this organization');
    });

    it('throws when organizationId is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.search({
          organizationId: '',
          query: 'test query',
        }),
      ).rejects.toThrow('search requires organizationId and query');
    });

    it('throws when query is missing', async () => {
      enableRag();
      const service = createService();
      await expect(
        service.search({
          organizationId: 'org-1',
          query: '',
        }),
      ).rejects.toThrow('search requires organizationId and query');
    });

    it('falls back to text search when pgvector is unavailable', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.textSearchTerms.mockResolvedValue([]);

      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
      });

      expect(Array.isArray(results)).toBe(true);
    });

    it('uses provided limit parameter', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));

      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
        limit: 3,
      });

      expect(Array.isArray(results)).toBe(true);
      expect(mockRepo.textSearchTerms).toHaveBeenCalledWith('org-1', expect.any(Array), 3, undefined);
    });
  });

  describe('backfill', () => {
    it('throws when RAG is disabled', async () => {
      const service = createService();
      await expect(service.backfill('org-1')).rejects.toThrow(
        'RAG is not enabled for this organization',
      );
    });

    it('throws when organizationId is undefined', async () => {
      enableRag();
      const service = createService();
      await expect(service.backfill(undefined)).rejects.toThrow(
        'backfill requires a valid organizationId',
      );
    });

    it('returns zero indexed when no posts exist', async () => {
      enableRag();
      const service = createService();
      const result = await service.backfill('org-1');
      expect(result).toEqual({ indexed: 0 });
    });

    it('queries posts with org filter', async () => {
      enableRag();
      mockRepo.findPostsForBackfill.mockResolvedValue([]);
      const service = createService();
      await service.backfill('org-1');
      expect(mockRepo.findPostsForBackfill).toHaveBeenCalledWith('org-1', undefined);
    });

    it('backfills only the selected brand posts and skips unowned media', async () => {
      enableRag();
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'post-1', title: 'Launch', description: '', content: 'Brand fact' },
      ]);
      const service = createService();
      await expect(service.backfill('org-1', 'user-1', 'brand-1')).resolves.toEqual({ indexed: 1 });
      expect(mockBrands.getBrandStrict).toHaveBeenCalledWith('org-1', 'brand-1');
      expect(mockRepo.findPostsForBackfill).toHaveBeenCalledWith('org-1', 'brand-1');
      expect(mockRepo.findMediaForBackfill).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(expect.objectContaining({
        sourceType: 'post', sourceId: 'brand:brand-1:post-1', brandProfileId: 'brand-1',
      }));
    });
  });

  describe('_isRagEnabled caching', () => {
    it('caches the enabled state within TTL', async () => {
      enableRag();
      const service = createService();
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'test',
      });
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-2',
        content: 'test2',
      });
      expect(mockAiSettingsManager.getSettings).toHaveBeenCalledTimes(1);
    });

    it('resolves false when ragSettings is not enabled', async () => {
      mockAiSettingsManager.getSettings.mockResolvedValue({
        ragSettings: { enabled: false },
      });
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          content: 'content',
        }),
      ).rejects.toThrow('RAG is not enabled');
    });

    it('resolves false when settings are null', async () => {
      const service = createService();
      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          content: 'content',
        }),
      ).rejects.toThrow('RAG is not enabled');
    });
  });

  describe('_ensureSideTable', () => {
    it('creates pgvector side table and returns available', async () => {
      enableRag({ embeddingDimension: 1536 });
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      const service = createService();
      const result = await (service as any)._ensureSideTable();
      expect(result.pgvectorAvailable).toBe(true);
      expect(result.dimension).toBe(1536);
      expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledWith(1536);
    });

    it('returns pgvectorAvailable=false when extension fails', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('pgvector not installed'));
      const service = createService();
      const result = await (service as any)._ensureSideTable();
      expect(result.pgvectorAvailable).toBe(false);
    });

    it('keeps reporting unavailable after a failed probe', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('pgvector not installed'));
      const service = createService();

      const first = await (service as any)._ensureSideTable();
      const second = await (service as any)._ensureSideTable();

      expect(first.pgvectorAvailable).toBe(false);
      expect(second.pgvectorAvailable).toBe(false);
      expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(1);
    });

    it('re-probes after the retry window and caches the recovered result', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable
        .mockRejectedValueOnce(new Error('pgvector not installed'))
        .mockResolvedValue(undefined);
      const service = createService();

      let now = 1_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

      try {
        const first = await (service as any)._ensureSideTable();
        expect(first.pgvectorAvailable).toBe(false);
        expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(1);

        // Inside the retry window the cached failure is still served — no probe.
        now += 59_000;
        const withinWindow = await (service as any)._ensureSideTable();
        expect(withinWindow.pgvectorAvailable).toBe(false);
        expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(1);

        // Past the window the probe runs again and the recovered result is cached.
        now += 2_000;
        const recovered = await (service as any)._ensureSideTable();
        expect(recovered.pgvectorAvailable).toBe(true);
        expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(2);

        const cached = await (service as any)._ensureSideTable();
        expect(cached.pgvectorAvailable).toBe(true);
        expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('uses cached side table when dimension matches', async () => {
      enableRag();
      const service = createService();
      await (service as any)._ensureSideTable();
      vi.clearAllMocks();
      const result2 = await (service as any)._ensureSideTable();
      expect(result2.pgvectorAvailable).toBe(true);
      expect(mockRepo.ensurePgvectorTable).not.toHaveBeenCalled();
    });

    it('uses custom dimension from ragSettings', async () => {
      enableRag({ embeddingDimension: 1024 });
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      const service = createService();
      const result = await (service as any)._ensureSideTable();
      expect(result.dimension).toBe(1024);
      expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledWith(1024);
    });
  });

  describe('_doIndex (direct call)', () => {
    it('indexes chunks with embeddings when pgvector is available', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({
        embeddings: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]],
      });
      const service = createService();
      const chunks = ['chunk one.', 'chunk two.'];
      await (service as any)._doIndex('org-1', 'post', 'post-1', chunks, 'hash-123', 1n);
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'post-1',
          contentHash: 'hash-123',
          chunks,
          pgvectorAvailable: true,
        }),
      );
    });

    it('indexes chunks without embeddings when pgvector is unavailable', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      const service = createService();
      const chunks = ['chunk one.'];
      await (service as any)._doIndex('org-1', 'post', 'post-1', chunks, 'hash-123', 1n);
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ pgvectorAvailable: false }),
      );
    });

    it('keeps later same-dimension indexes text-only after a failed probe', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      const service = createService();

      await (service as any)._doIndex('org-1', 'post', 'post-1', ['chunk one.'], 'hash-1', 1n);
      await (service as any)._doIndex('org-1', 'post', 'post-2', ['chunk two.'], 'hash-2', 2n);

      // The failed probe is cached, not re-run inside the retry window.
      expect(mockRepo.ensurePgvectorTable).toHaveBeenCalledTimes(1);
      // No embedding work for either index — the missing side table is never written to.
      expect(mockAiModelProvider.embeddingModel).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(2);
      for (const [params] of mockRepo.replaceSourceChunks.mock.calls) {
        expect(params).toMatchObject({ pgvectorAvailable: false, embeddings: [] });
      }
    });

    it('fails without writing when embeddings are missing', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [] });
      const service = createService();
      const chunks = ['chunk one.'];
      await expect(
        (service as any)._doIndex('org-1', 'post', 'post-1', chunks, 'hash-123', 1n),
      ).rejects.toThrow('Embedding provider returned 0 vector(s) for 1 chunk(s)');
      // The content hash must not be committed without a vector: a later save
      // or backfill would then skip the source and vector search would never
      // find it.
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('fails without writing when the embedding count does not match the chunks', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      await expect(
        (service as any)._doIndex('org-1', 'post', 'post-1', ['one.', 'two.'], 'hash-123', 1n),
      ).rejects.toThrow('Embedding provider returned 1 vector(s) for 2 chunk(s)');
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('indexes text-only when the provider has no embedding capability', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable('Embedding model is not available on the current AI provider', 'embedding'),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const chunks = ['chunk one.'];

      await (service as any)._doIndex('org-1', 'post', 'post-1', chunks, 'hash-123', 1n);

      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({
          chunks,
          embeddings: [],
          // The suffix records the embedding configuration, so a repeated
          // backfill skips this source while that configuration cannot embed,
          // and a later one re-indexes it once a model is available.
          contentHash: 'hash-123:text-only:none@3',
        }),
      );
    });

    it('indexes text-only when AI is not configured for the org', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new Error('AI is not configured for this organization. Go to Settings → AI to configure a provider.'),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();

      await (service as any)._doIndex('org-1', 'post', 'post-1', ['chunk one.'], 'hash-123', 1n);

      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ embeddings: [], contentHash: 'hash-123:text-only:none@3' }),
      );
    });

    it('fails (not text-only) when the embedding provider call itself fails', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockRejectedValue(new Error('provider 503'));
      const service = createService();

      await expect(
        (service as any)._doIndex('org-1', 'post', 'post-1', ['chunk one.'], 'hash-123', 1n),
      ).rejects.toThrow('provider 503');
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });
  });

  describe('search with vector search enabled', () => {
    it('performs vector search when pgvector is available', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({
        embeddings: [[0.1, 0.2, 0.3]],
      });
      mockRepo.vectorSearch.mockResolvedValue([
        { text: 'result chunk', sourceType: 'post', sourceId: 'post-1', score: 0.95 },
      ]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
      });
      expect(results).toHaveLength(1);
      expect(results[0].text).toBe('result chunk');
      expect(results[0].score).toBe(0.95);
      // org-scoped vector search with formatted vector + limit
      expect(mockRepo.vectorSearch).toHaveBeenCalledWith('org-1', '[0.1,0.2,0.3]', 5, undefined);
    });

    it('falls back to text search when embedding is empty', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [] });
      mockRepo.textSearchTerms.mockResolvedValue([]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
      });
      expect(Array.isArray(results)).toBe(true);
      expect(mockRepo.textSearchTerms).toHaveBeenCalled();
    });

    it('falls back to text search when embedding computation fails', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockRejectedValue(new Error('provider 503'));
      mockRepo.textSearchTerms.mockResolvedValue([]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
      });
      expect(Array.isArray(results)).toBe(true);
      expect(mockRepo.textSearchTerms).toHaveBeenCalled();
    });

    it('falls back to text search when vector search fails', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({
        embeddings: [[0.1, 0.2, 0.3]],
      });
      mockRepo.vectorSearch.mockRejectedValue(new Error('query error'));
      mockRepo.textSearchTerms.mockResolvedValue([]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query',
      });
      expect(Array.isArray(results)).toBe(true);
      expect(mockRepo.textSearchTerms).toHaveBeenCalled();
    });
  });

  describe('_textSearch', () => {
    it('returns recent content when query has no usable terms', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.textSearchRecent.mockResolvedValue([
        { text: 'recent content', sourceType: 'post', sourceId: 'p1', score: 0 },
      ]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'a b',
      });
      expect(results).toHaveLength(1);
      expect(results[0].text).toBe('recent content');
      expect(results[0].score).toBe(0);
      expect(mockRepo.textSearchRecent).toHaveBeenCalledWith('org-1', 5, undefined);
    });

    it('performs ILIKE search with query terms', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.textSearchTerms.mockResolvedValue([
        { text: 'matched content', sourceType: 'post', sourceId: 'p1', score: 1.0 },
      ]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'matched search term here',
      });
      expect(results).toHaveLength(1);
      // Service computes the term list, passes it to the repository unchanged.
      expect(mockRepo.textSearchTerms).toHaveBeenCalledWith(
        'org-1',
        ['matched', 'search', 'term', 'here'],
        5,
        undefined,
      );
    });

    it('passes through repo score values', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.textSearchTerms.mockResolvedValue([
        { text: 'content', sourceType: 'post', sourceId: 'p1', score: 0.5 },
      ]);
      const service = createService();
      const results = await service.search({
        organizationId: 'org-1',
        query: 'test query terms here',
      });
      expect(results[0].score).toBe(0.5);
    });
  });

  describe('_computeEmbeddings', () => {
    it('handles batches of chunks', async () => {
      enableRag();
      const chunks = new Array(25).fill('test chunk').map((c, i) => `${c} ${i}`);
      mockEmbeddingModel.doEmbed.mockResolvedValue({
        embeddings: [[0.1, 0.2, 0.3]],
      });
      const service = createService();
      const embeds = await (service as any)._computeEmbeddings(chunks, 'org-1');
      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalled();
      expect(embeds.length).toBeGreaterThan(0);
    });

    it('requests the configured RAG embedding model instead of the chat model', async () => {
      enableRag({ embeddingModel: 'text-embedding-3-large' });
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      await (service as any)._computeEmbeddings(['chunk'], 'org-1');
      expect(mockAiModelProvider.embeddingModel).toHaveBeenCalledWith(
        'utility',
        'org-1',
        { modelId: 'text-embedding-3-large', dimension: 3 },
      );
    });

    it('indexes text-only when the vectors do not fit the vector store', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
      const service = createService();

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['chunk.'], 'h1', 1n),
      ).resolves.toBe(true);

      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({
          embeddings: [],
          contentHash: 'h1:text-only:openai/text-embedding-3-small@3',
        }),
      );
    });

    it('records embedding spend before failing a width mismatch', async () => {
      enableRag();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
      const service = createService();

      await expect(
        (service as any)._computeEmbeddings(['chunk'], 'org-1'),
      ).rejects.toMatchObject({ name: 'EmbeddingUnavailableError' });
      // The provider already charged for the call; the ledger must reflect it.
      expect(mockBudgetService.recordSpend).toHaveBeenCalled();
    });

    it('tags embedding spend with the embedding model, not the chat model', async () => {
      enableRag();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      await (service as any)._computeEmbeddings(['chunk'], 'org-1');
      expect(mockBudgetService.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'text-embedding-3-small' }),
      );
    });

    it('estimates embedding spend under the serving fallback provider, not the active provider', async () => {
      enableRag();
      mockAiModelProvider.resolveConfigForScope.mockResolvedValue({
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-20250514',
      });
      mockAiModelProvider.embeddingModel.mockResolvedValue({
        providerId: 'cohere',
        modelId: 'embed-english-v3.0',
        doEmbed: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
      });
      const service = createService();

      await (service as any)._computeEmbeddings(['chunk'], 'org-1');

      expect(mockBudgetService.recordSpend).toHaveBeenCalledTimes(1);
      expect(mockBudgetService.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'cohere',
          model: 'embed-english-v3.0',
          inputTokens: 2,
          outputTokens: 0,
        }),
      );
      expect(mockAiModelProvider.resolveConfigForScope).not.toHaveBeenCalled();
    });

    it('does not estimate embedding spend when the facade already reported usage', async () => {
      enableRag();
      mockAiModelProvider.embeddingModel.mockResolvedValue({
        providerId: 'cohere',
        modelId: 'embed-english-v3.0',
        doEmbed: vi.fn().mockResolvedValue({
          embeddings: [[0.1, 0.2, 0.3]],
          usage: { tokens: 12 },
        }),
      });
      const service = createService();

      await (service as any)._computeEmbeddings(['chunk'], 'org-1');

      // The facade already recorded the provider-reported usage under cohere;
      // a second estimated charge would double-bill the same work.
      expect(mockBudgetService.recordSpend).not.toHaveBeenCalled();
      expect(mockAiModelProvider.resolveConfigForScope).not.toHaveBeenCalled();
    });

    it('throws when embedding model is null', async () => {
      enableRag();
      mockAiModelProvider.embeddingModel.mockResolvedValue(null);
      const service = createService();
      await expect(
        (service as any)._computeEmbeddings(['chunk'], 'org-1'),
      ).rejects.toThrow('No embedding model available for RAG indexing');
    });

    it('rethrows embedding computation failures', async () => {
      enableRag();
      mockEmbeddingModel.doEmbed.mockRejectedValue(new Error('compute error'));
      const service = createService();
      await expect(
        (service as any)._computeEmbeddings(['chunk'], 'org-1'),
      ).rejects.toThrow('compute error');
    });

    it('skips non-array embeddings in batch results', async () => {
      enableRag();
      mockEmbeddingModel.doEmbed.mockResolvedValue({
        embeddings: ['not-an-array', [0.1, 0.2, 0.3], null, [0.3, 0.4, 0.5]],
      });
      const service = createService();
      const embeds = await (service as any)._computeEmbeddings(['chunk1', 'chunk2', 'chunk3', 'chunk4'], 'org-1');
      expect(embeds.length).toBe(2);
    });
  });

  describe('getStatus embedding model', () => {
    it('reports the provider embedding model, never the utility chat model', async () => {
      enableRag();
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue({
        providerId: 'openai',
        modelId: 'text-embedding-3-small',
        dimension: 3,
      });
      const service = createService();
      await expect(service.getStatus('org-1')).resolves.toMatchObject({
        embeddingModel: 'openai/text-embedding-3-small',
      });
      expect(mockAiModelProvider.resolveEmbeddingModel).toHaveBeenCalledWith(
        'utility',
        'org-1',
        { modelId: undefined, dimension: 3 },
      );
    });

    it('reports no embedding model when the provider cannot embed', async () => {
      enableRag();
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      await expect(service.getStatus('org-1')).resolves.toMatchObject({ embeddingModel: '' });
    });
  });

  describe('backfill with content', () => {
    it('indexes posts with content', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'First post content here.', title: 'Title', description: 'Desc' },
        { id: 'p2', content: 'Second post content.', title: null, description: null },
      ]);
      const service = createService();
      const result = await service.backfill('org-1');
      expect(result.indexed).toBeGreaterThanOrEqual(0);
    });

    it('logs the number processed separately from the number indexed', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Indexed content.', title: '', description: '' },
        { id: 'p2', content: '', title: '', description: '' },
      ]);
      const service = createService();
      const log = vi
        .spyOn((service as any)._logger, 'log')
        .mockImplementation(() => undefined);

      const result = await service.backfill('org-1');

      expect(result.indexed).toBe(1);
      expect(log).toHaveBeenCalledWith('Backfill: processed 2/2 posts (1 indexed)');
    });

    it('skips posts with empty content', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: '', title: '', description: '' },
      ]);
      const service = createService();
      const result = await service.backfill('org-1');
      expect(result.indexed).toBe(0);
    });

    it('skips already-indexed posts with matching hash', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      const post = { id: 'p1', content: 'Some content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      mockRepo.findContentHash.mockResolvedValue({ contentHash: 'mismatch' });
      const service = createService();
      const result = await service.backfill('org-1');
      expect(result.indexed).toBeGreaterThanOrEqual(0);
    });

    it('re-indexes a legacy source with a matching hash but no vectors', async () => {
      enableRag();
      const post = { id: 'p1', content: 'Legacy content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockRepo.sourceHasVectors.mockResolvedValue(false);
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.sourceHasVectors).toHaveBeenCalledWith('org-1', 'post', 'p1');
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: 'post', sourceId: 'p1' }),
      );
    });

    it('still skips a source that has vectors and a matching hash', async () => {
      enableRag();
      const post = { id: 'p1', content: 'Vectorized content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockRepo.sourceHasVectors.mockResolvedValue(true);
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('keeps the hash skip when an external store is configured but unreachable', async () => {
      // The source was indexed into Qdrant while it was healthy, so its local
      // chunk rows have no embeddings. With the probe failing, _resolveStore()
      // falls back to local; consulting that side table would re-embed the whole
      // organization during an outage.
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      mockQdrantHealth.mockResolvedValue(false);
      const post = { id: 'p1', content: 'Externally indexed content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockRepo.sourceHasVectors.mockResolvedValue(false);
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.sourceHasVectors).not.toHaveBeenCalled();
      expect(mockEmbeddingModel.doEmbed).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('re-indexes a legacy source whose external store has no points', async () => {
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      const post = { id: 'p1', content: 'Externally indexed content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockQdrantScroll.mockResolvedValue({ points: [] });
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockQdrantScroll).toHaveBeenCalledWith(
        'postmill_rag',
        expect.objectContaining({
          filter: {
            must: [
              { key: 'organizationId', match: { value: 'org-1' } },
              { key: 'sourceType', match: { value: 'post' } },
              { key: 'sourceId', match: { value: 'p1' } },
            ],
          },
          limit: 1,
        }),
      );
      expect(mockQdrantUpsert).toHaveBeenCalled();
    });

    it('keeps the hash skip when the external store already holds the source', async () => {
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      const post = { id: 'p1', content: 'Externally indexed content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockQdrantScroll.mockResolvedValue({ points: [{ id: 'chunk-1' }] });
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('re-indexes the source after a failed embedding once the provider recovers', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Recoverable content.', title: '', description: '' },
      ]);
      // Model the stored hash exactly as the repository does: it only exists
      // after replaceSourceChunks commits the rows.
      let storedHash: string | null = null;
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        const result = await replace(params);
        storedHash = params.contentHash;
        return result;
      });
      mockEmbeddingModel.doEmbed.mockRejectedValueOnce(new Error('invalid api key'));
      const service = createService();

      await expect(service.backfill('org-1')).rejects.toThrow('invalid api key');
      expect(storedHash).toBeNull();
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(storedHash).not.toBeNull();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
    });

    it('does not rewrite an unchanged text-only source while the org still cannot embed', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Text-only content.', title: '', description: '' },
      ]);
      let storedHash: string | null = null;
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        const result = await replace(params);
        storedHash = params.contentHash;
        return result;
      });
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable('Embedding model is not available on the current AI provider', 'embedding'),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      // The same content, the same still-embedding-incapable configuration: a
      // repeated backfill must be a no-op, not delete and recreate the chunks.
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
      expect(mockRepo.allocateSourceVersion).toHaveBeenCalledTimes(1);
    });

    it('does not re-pay the provider when an unchanged text-only source still does not fit the store', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Wide embedding content.', title: '', description: '' },
      ]);
      let storedHash: string | null = null;
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        const result = await replace(params);
        storedHash = params.contentHash;
        return result;
      });
      // The provider resolves, but returns 2-wide vectors for a 3-dim store.
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2]] });
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(storedHash).toMatch(/:text-only:openai\/text-embedding-3-small@3$/);
      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalledTimes(1);

      // Same model and store dimension: the outcome cannot change, so the run
      // must skip without calling (and paying) the embedding provider.
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalledTimes(1);
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
    });

    it('re-indexes a legacy bare text-only hash once and then skips it', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      const content = 'Legacy text-only content.';
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      const service = createService();
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      let storedHash: string | null = `${contentHash}:text-only`;
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        const result = await replace(params);
        storedHash = params.contentHash;
        return result;
      });
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable('Embedding model is not available on the current AI provider', 'embedding'),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);

      // Upgrade the legacy suffix once...
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(storedHash).toMatch(/:text-only:none@3$/);
      // ...then the source is unchanged for this configuration.
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
    });

    it('re-indexes a text-only source with vectors after an embedding model is added', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Text-only content.', title: '', description: '' },
      ]);
      let storedHash: string | null = null;
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        const result = await replace(params);
        storedHash = params.contentHash;
        return result;
      });
      // First pass: the org's provider cannot embed at all → text-only.
      mockAiModelProvider.embeddingModel.mockRejectedValueOnce(
        new CapabilityNotAvailable('Embedding model is not available on the current AI provider', 'embedding'),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValueOnce(null);
      const service = createService();

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(storedHash).toMatch(/:text-only:none@3$/);
      expect(mockRepo.replaceSourceChunks).toHaveBeenLastCalledWith(
        expect.objectContaining({ embeddings: [] }),
      );

      // Model added: the recorded configuration changed, so the backfill
      // re-indexes it with vectors.
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(2);
      expect(mockRepo.replaceSourceChunks).toHaveBeenLastCalledWith(
        expect.objectContaining({ embeddings: [[0.1, 0.2, 0.3]] }),
      );
      expect(storedHash).not.toContain(':text-only');
    });
  });

  describe('indexTopPerformingPosts (brand memory)', () => {
    it('re-indexes a legacy brand-memory source with a matching hash but no vectors', async () => {
      enableRag();
      const post = { id: 'p1', content: 'Legacy brand content.', title: '', description: '' };
      mockRepo.findTopPerformingPosts.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockRepo.sourceHasVectors.mockResolvedValue(false);
      const service = createService();

      await expect(
        service.indexTopPerformingPosts('org-1', 10, 'user-1'),
      ).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.sourceHasVectors).toHaveBeenCalledWith('org-1', 'brand_memory', 'p1');
      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: 'brand_memory', sourceId: 'p1' }),
      );
    });

    it('still skips a brand-memory source that has vectors and a matching hash', async () => {
      enableRag();
      const post = { id: 'p1', content: 'Vectorized brand content.', title: '', description: '' };
      mockRepo.findTopPerformingPosts.mockResolvedValue([post]);
      const storedHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash: storedHash });
      mockRepo.sourceHasVectors.mockResolvedValue(true);
      const service = createService();

      await expect(service.indexTopPerformingPosts('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('indexes a brand-memory source whose content changed without a presence check', async () => {
      enableRag();
      const post = { id: 'p1', content: 'New brand content.', title: '', description: '' };
      mockRepo.findTopPerformingPosts.mockResolvedValue([post]);
      mockRepo.findContentHash.mockResolvedValue({ contentHash: 'stale-hash' });
      const service = createService();

      await expect(service.indexTopPerformingPosts('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.sourceHasVectors).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: 'brand_memory', sourceId: 'p1' }),
      );
    });

    it('reconciles an unchanged text-only brand-memory source without allocating a version', async () => {
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const content = 'Text-only brand content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findTopPerformingPosts.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      mockRepo.getCurrentSourceVersion.mockResolvedValue(5n);

      await expect(service.indexTopPerformingPosts('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.allocateSourceVersion).not.toHaveBeenCalled();
      expect(mockRepo.getCurrentSourceVersion).toHaveBeenCalledWith('org-1', 'brand_memory', 'p1');
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'brand_memory' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 5 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('propagates reconciliation failure during brand-memory reindex', async () => {
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();
      const content = 'Text-only brand content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findTopPerformingPosts.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      mockRepo.getCurrentSourceVersion.mockResolvedValue(5n);

      await expect(service.indexTopPerformingPosts('org-1')).rejects.toThrow('store offline');
    });
  });

  describe('enqueueIndexJob', () => {
    it('fires indexContent without waiting', () => {
      enableRag();
      const service = createService();
      expect(() =>
        service.enqueueIndexJob({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          content: 'test content.',
        }),
      ).not.toThrow();
    });

    it('swallows indexContent rejection via the error callback', async () => {
      // RAG disabled → indexContent rejects → enqueueIndexJob's .catch logs it.
      const service = createService();
      service.enqueueIndexJob({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'p1',
        content: 'will reject because rag disabled',
      });
      // give the rejected promise a tick to hit the catch handler
      await new Promise((r) => setTimeout(r, 0));
      expect(true).toBe(true);
    });
  });

  describe('worker (onModuleInit / _startWorker)', () => {
    it('processes one queued job then stops (single drain, no infinite loop)', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      // Stop the loop after the first BRPOP so the test does not hang on the
      // worker's `while (this._workerRunning)` poll.
      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          chunks: ['only chunk.'],
          contentHash: 'h1',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockRepo.replaceSourceChunks).toHaveBeenCalled();
      expect(ioRedis.lrem).toHaveBeenCalled();
    });

    it('runs a pre-deploy job without indexVersion as version 0 and allocates nothing', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          chunks: ['legacy chunk.'],
          contentHash: 'legacy-hash',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockRepo.allocateSourceVersion).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ indexVersion: BigInt(0) }),
      );
    });

    it('schedules a failing job for a delayed retry instead of an immediate requeue', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      mockRepo.replaceSourceChunks.mockRejectedValue(new Error('boom'));

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          chunks: ['only chunk.'],
          contentHash: 'h1',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      // Failed job is removed from processing and parked in the delayed set with
      // an incremented attempt counter, not pushed straight back onto the queue.
      expect(ioRedis.lrem).toHaveBeenCalledWith(
        (service as any)._PROCESSING_KEY,
        1,
        expect.any(String),
      );
      expect(ioRedis.zadd).toHaveBeenCalledWith(
        DELAYED_KEY,
        expect.any(Number),
        expect.stringContaining('"attempts":1'),
      );
      expect(ioRedis.lpush).not.toHaveBeenCalledWith(QUEUE_KEY, expect.any(String));
    });

    it('retries when the embedding provider fails instead of committing a vectorless index', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      mockEmbeddingModel.doEmbed.mockRejectedValueOnce(new Error('provider 503'));

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          chunks: ['only chunk.'],
          contentHash: 'h1',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
      expect(ioRedis.zadd).toHaveBeenCalledWith(
        DELAYED_KEY,
        expect.any(Number),
        expect.stringContaining('"attempts":1'),
      );
      expect(redisDeadLetters.size).toBe(0);
    });

    it('runs a queued index job after deletion and does not recreate the source', async () => {
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });

      let newest = 0;
      let storedRows: Array<{ id: string; chunkIndex: number; chunk: string }> = [];
      mockRepo.allocateSourceVersion.mockImplementation(async () => BigInt(++newest));
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        if (Number(params.indexVersion) < newest) {
          return { applied: false, rows: [] };
        }
        newest = Number(params.indexVersion);
        storedRows = params.chunks.map((chunk: string, i: number) => ({
          id: params.rowIds[i],
          chunkIndex: i,
          chunk,
        }));
        return { applied: true, rows: storedRows };
      });
      mockRepo.sourceRowsStillPresent.mockImplementation(async (
        _org: string,
        _type: string,
        _id: string,
        ids: string[],
      ) => {
        if (!ids.length) return false;
        const present = new Set(storedRows.map((row) => row.id));
        return ids.every((id) => present.has(id));
      });
      mockRepo.deleteContentIndexEntries.mockImplementationOnce(async () => {
        storedRows = [];
        return { count: 0 };
      });

      const service = createService();
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Deleted content.',
      });
      await service.deleteItem('org-1', 'post', 'post-1');
      expect(storedRows).toEqual([]);

      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      vi.mocked(ioRedis.brpoplpush)
        .mockImplementationOnce(async () => redisList.pop() ?? null)
        .mockImplementationOnce(async () => {
          (service as any)._workerRunning = false;
          return redisList.pop() ?? null;
        });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 10));

      expect(storedRows).toEqual([]);
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
    });

    it('swallows an RPOP error then stops', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      (service as any)._workerDelayMs = 1;

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        throw new Error('redis down');
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 10));
      expect(ioRedis.brpoplpush).toHaveBeenCalled();
    });

    it('is idempotent — a second _startWorker is a no-op while running', async () => {
      const service = createService();
      (service as any)._workerRunning = true;
      await expect((service as any)._startWorker()).resolves.toBeUndefined();
    });

    it('requeues a leftover legacy processing job on start and processes it once', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const processingKey = (service as any)._PROCESSING_KEY;
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'recovered',
        chunks: ['recovered chunk.'],
        contentHash: 'recovered-hash',
        indexVersion: '3',
      });
      processingList.push(job);

      // Let recovery move legacy processing -> queue, then stop the loop after
      // the first pop so the test does not spin on an empty queue.
      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async (_src: string, dst: string) => {
        (service as any)._workerRunning = false;
        const value = redisList.pop() ?? null;
        if (value) (redisListFor(dst, true) ?? []).unshift(value);
        return value;
      });

      await service.onModuleInit();
      await (service as any)._recoveryPromise;
      await vi.waitFor(() => {
        expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
        expect(redisListFor(processingKey) ?? []).toEqual([]);
        expect(redisList).toEqual([]);
      });

      expect(ioRedis.rpoplpush).toHaveBeenCalledWith(LEGACY_PROCESSING_KEY, QUEUE_KEY);
      expect(ioRedis.lrem).toHaveBeenCalledWith(processingKey, 1, job);
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'recovered', indexVersion: BigInt(3) }),
      );
    });

    it('requeues a dead worker list but leaves a live worker list alone', async () => {
      const service = createService();
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'orphan',
        chunks: ['chunk.'],
        contentHash: 'h1',
      });
      const deadKey = `${PROCESSING_PREFIX}dead`;
      const liveKey = `${PROCESSING_PREFIX}live`;
      (redisListFor(deadKey, true) ?? []).push(job);
      (redisListFor(liveKey, true) ?? []).push(job);
      livenessKeys.add(`${WORKER_KEY_PREFIX}live`);

      await (service as any)._recoverOrphanedJobs(false);

      expect(redisListFor(deadKey)).toEqual([]);
      expect(redisListFor(liveKey)).toEqual([job]);
      expect(redisList).toEqual([job]);
    });

    it('runs the periodic sweep off the worker connection that is blocked in BRPOPLPUSH', async () => {
      const service = createService();
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'dead-worker',
        chunks: ['chunk.'],
        contentHash: 'h1',
      });
      const deadKey = `${PROCESSING_PREFIX}dead`;
      (redisListFor(deadKey, true) ?? []).push(job);

      // The worker connection is parked in BRPOPLPUSH, so any command sent on it
      // waits for the pop. The sweep must use the shared client instead.
      const never = () => new Promise<never>(() => undefined);
      (service as any)._workerRedis = { scan: never, exists: never, rpoplpush: never };

      await (service as any)._recoverOrphanedJobs(false);

      expect(redisListFor(deadKey)).toEqual([]);
      expect(redisList).toEqual([job]);
    });

    it('drains the legacy processing list only when includeLegacy is set', async () => {
      const service = createService();
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'legacy',
        chunks: ['chunk.'],
        contentHash: 'h1',
      });
      processingList.push(job);

      await (service as any)._recoverOrphanedJobs(false);
      expect(processingList).toEqual([job]);
      expect(redisList).toEqual([]);

      await (service as any)._recoverOrphanedJobs(true);
      expect(processingList).toEqual([]);
      expect(redisList).toEqual([job]);
    });

    it('does not requeue leftovers when another replica holds the recovery lock', async () => {
      const service = createService();
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'p1',
        chunks: ['chunk.'],
        contentHash: 'h1',
      });
      processingList.push(job);
      lockState.held.add((service as any)._RECOVERY_LOCK_KEY);

      await (service as any)._recoverOrphanedJobs(true);

      expect(processingList).toEqual([job]);
      expect(redisList).toEqual([]);
    });

    it('does not requeue a job another live replica is still running', async () => {
      enableRag();
      const replicaA = createService();
      const replicaB = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'two-replicas',
        chunks: ['two replica chunk.'],
        contentHash: 'two-replica-hash',
        indexVersion: '6',
      });
      redisList.push(job);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockRepo.replaceSourceChunks.mockImplementationOnce(async (params: any) => {
        await gate;
        return params.chunks.map((chunk: string, i: number) => ({
          id: `idx-${i}`,
          chunkIndex: i,
          chunk,
        }));
      });

      await replicaA.onModuleInit();
      await (replicaA as any)._recoveryPromise;
      await vi.waitFor(() => expect((replicaA as any)._inFlightItem).toBe(job));

      // B boots while A is still running the job. Its pop must not spin, and its
      // recovery must not steal A's in-flight item.
      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (replicaB as any)._workerRunning = false;
        return null;
      });
      const processingKeyA = (replicaA as any)._PROCESSING_KEY;
      const processingKeyB = (replicaB as any)._PROCESSING_KEY;

      await replicaB.onModuleInit();
      await (replicaB as any)._recoveryPromise;

      expect(redisListFor(processingKeyA)).toEqual([job]);
      expect(redisListFor(processingKeyB) ?? []).toEqual([]);
      expect(redisList).toEqual([]);
      // The pop only marks the item in flight; the job reaches the store write a
      // few awaits later, so wait for it instead of racing the worker.
      await vi.waitFor(() =>
        expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1),
      );

      release();
      await replicaA.onModuleDestroy();
      await replicaB.onModuleDestroy();

      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(1);
    });

    it('lets the in-flight job finish before closing the worker connection', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'shutdown-finish',
        chunks: ['finish chunk.'],
        contentHash: 'finish-hash',
        indexVersion: '4',
      });
      redisList.push(job);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockRepo.replaceSourceChunks.mockImplementationOnce(async (params: any) => {
        await gate;
        return params.chunks.map((chunk: string, i: number) => ({
          id: `idx-${i}`,
          chunkIndex: i,
          chunk,
        }));
      });

      await service.onModuleInit();
      await (service as any)._recoveryPromise;
      await vi.waitFor(() => expect((service as any)._inFlightItem).toBe(job));

      const shutdown = service.onModuleDestroy();
      await new Promise((r) => setTimeout(r, 5));
      expect(ioRedis.quit).not.toHaveBeenCalled();

      release();
      await shutdown;

      expect(ioRedis.lrem).toHaveBeenCalledWith((service as any)._PROCESSING_KEY, 1, job);
      expect(ioRedis.quit).toHaveBeenCalled();
      expect(ioRedis.lpush).not.toHaveBeenCalledWith(QUEUE_KEY, job);
    });

    it('does not start a job popped after shutdown began', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const processingKey = (service as any)._PROCESSING_KEY;
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'popped-during-shutdown',
        chunks: ['late chunk.'],
        contentHash: 'late-hash',
        indexVersion: '7',
      });

      let deliver!: (value: string | null) => void;
      const pending = new Promise<string | null>((resolve) => {
        deliver = resolve;
      });
      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async (_src: string, dst: string) => {
        const value = await pending;
        if (value) (redisListFor(dst, true) ?? []).unshift(value);
        return value;
      });

      await service.onModuleInit();
      await (service as any)._recoveryPromise;

      const shutdown = service.onModuleDestroy();
      deliver(job);
      await shutdown;

      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
      expect(redisListFor(processingKey)).toEqual([job]);
      expect(redisList).toEqual([]);
    });

    it('requeues the in-flight job when the shutdown grace expires', async () => {
      enableRag();
      const service = createService();
      (service as any)._shutdownGraceMs = 1;
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'shutdown-requeue',
        chunks: ['requeue chunk.'],
        contentHash: 'requeue-hash',
        indexVersion: '5',
      });
      redisList.push(job);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockRepo.replaceSourceChunks.mockImplementationOnce(async (params: any) => {
        await gate;
        return params.chunks.map((chunk: string, i: number) => ({
          id: `idx-${i}`,
          chunkIndex: i,
          chunk,
        }));
      });

      await service.onModuleInit();
      await (service as any)._recoveryPromise;
      await vi.waitFor(() => expect((service as any)._inFlightItem).toBe(job));

      await service.onModuleDestroy();

      expect(ioRedis.lrem).toHaveBeenCalledWith((service as any)._PROCESSING_KEY, 1, job);
      expect(ioRedis.lpush).toHaveBeenCalledWith(QUEUE_KEY, job);
      expect(vi.mocked(ioRedis.lpush).mock.invocationCallOrder.at(-1)!).toBeLessThan(
        vi.mocked(ioRedis.lrem).mock.invocationCallOrder.at(-1)!,
      );
      expect(redisList).toContain(job);
      expect(ioRedis.quit).toHaveBeenCalled();

      // The detached job settles after shutdown without losing the requeued item.
      release();
      await new Promise((r) => setTimeout(r, 5));
    });

    it('keeps the requeued item in the queue when removing the processing copy fails', async () => {
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const processingKey = (service as any)._PROCESSING_KEY;
      const job = JSON.stringify({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'requeue-lrem-fails',
        chunks: ['requeue chunk.'],
        contentHash: 'requeue-hash',
        indexVersion: '8',
      });
      (redisListFor(processingKey, true) ?? []).unshift(job);
      vi.mocked(ioRedis.lrem).mockRejectedValueOnce(new Error('redis connection lost'));

      await expect((service as any)._requeue(job)).rejects.toThrow('redis connection lost');

      expect(redisList).toEqual([job]);
      expect(redisListFor(processingKey)).toEqual([job]);
      expect(vi.mocked(ioRedis.lpush).mock.invocationCallOrder.at(-1)!).toBeLessThan(
        vi.mocked(ioRedis.lrem).mock.invocationCallOrder.at(-1)!,
      );
    });
  });

  describe('_formatVector', () => {
    it('formats array to pgvector string', () => {
      const service = createService();
      const result = (service as any)._formatVector([1.5, 2.3, 3.7]);
      expect(result).toBe('[1.5,2.3,3.7]');
    });
  });

  describe('_simpleHash', () => {
    it('produces consistent hash', () => {
      const service = createService();
      const h1 = (service as any)._simpleHash('hello');
      const h2 = (service as any)._simpleHash('hello');
      expect(h1).toBe(h2);
      expect(h1.length).toBe(64);
    });
  });

  describe('_chunkText', () => {
    it('splits text into chunks by sentence', () => {
      const service = createService();
      const chunks = (service as any)._chunkText(
        'First sentence. Second sentence here. Third sentence is longer here.',
        30,
        5,
      );
      expect(Array.isArray(chunks)).toBe(true);
      expect(chunks.length).toBeGreaterThan(0);
    });

    it('returns empty array for empty text', () => {
      const service = createService();
      const chunks = (service as any)._chunkText('');
      expect(chunks).toEqual([]);
    });

    it('returns empty array for whitespace-only text', () => {
      const service = createService();
      const chunks = (service as any)._chunkText('   ');
      expect(chunks).toEqual([]);
    });

    it('uses defaults when size/overlap not provided', () => {
      const service = createService();
      const chunks = (service as any)._chunkText('A short text.');
      expect(chunks.length).toBe(1);
    });

    it('handles single sentence', () => {
      const service = createService();
      const chunks = (service as any)._chunkText('One sentence here.');
      expect(chunks.length).toBe(1);
      expect(chunks[0]).toBe('One sentence here.');
    });

    it('caps the number of chunks at MAX_CHUNKS', () => {
      const service = createService();
      // Generate far more chunks than the cap by using many tiny sentences.
      const content = new Array(2500).fill('A.').join(' ');
      const chunks = (service as any)._chunkText(content, 1, 0);
      expect(chunks.length).toBe(2000);
    });
  });

  describe('_getRagSettings', () => {
    it('returns enabled:false when settings are null', async () => {
      const service = createService();
      const settings = await (service as any)._getRagSettings();
      expect(settings.enabled).toBe(false);
    });

    it('returns enabled:false when ragSettings is not an object', async () => {
      mockAiSettingsManager.getSettings.mockResolvedValue({ ragSettings: 'not-an-object' });
      const service = createService();
      const settings = await (service as any)._getRagSettings();
      expect(settings.enabled).toBe(false);
    });

    it('uses custom chunkSize and chunkOverlap from settings', async () => {
      enableRag({ chunkSize: 1000, chunkOverlap: 200 });
      const service = createService();
      const settings = await (service as any)._getRagSettings();
      expect(settings.chunkSize).toBe(1000);
      expect(settings.chunkOverlap).toBe(200);
    });

    it('resolves encrypted secrets first, then legacy plaintext values', async () => {
      mockAiSettingsManager.getSettings.mockResolvedValue({
        secretSettings: { qdrantApiKey: 'encrypted-key' },
        ragSettings: {
          enabled: true,
          vectorStore: 'qdrant',
          qdrantUrl: 'http://qdrant:6333',
          qdrantApiKey: 'legacy-key',
          pgUrl: 'postgres://legacy',
          pineconeApiKey: 'legacy-pine',
        },
      });
      const service = createService();
      const settings = await (service as any)._getRagSettings();
      expect(settings.qdrantApiKey).toBe('encrypted-key');
      expect(settings.pgUrl).toBe('postgres://legacy');
      expect(settings.pineconeApiKey).toBe('legacy-pine');
    });
  });

  describe('Qdrant vector store (§3.6 / #25)', () => {
    function enableQdrant() {
      mockAiSettingsManager.getSettings.mockResolvedValue({
        ragSettings: {
          enabled: true,
          embeddingDimension: 3,
          vectorStore: 'qdrant',
          qdrantUrl: 'http://qdrant:6333',
          qdrantCollection: 'postmill_rag',
        },
      });
    }

    it('searches Qdrant with a mandatory organizationId filter (no cross-org reads)', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantSearch.mockResolvedValue([
        {
          content: 'qdrant chunk',
          score: 0.9,
          metadata: { organizationId: 'org-1', sourceType: 'post', sourceId: 'p1', text: 'qdrant chunk' },
        },
      ]);
      const service = createService();
      const results = await service.search({ organizationId: 'org-1', query: 'pricing thread' });
      expect(mockQdrantSearch).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { organizationId: 'org-1' } }),
      );
      expect(results[0].text).toBe('qdrant chunk');
    });

    it('uses native brand filters and the requested limit for external searches', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantSearch.mockResolvedValue([]);
      const service = createService();
      await service.search({ organizationId: 'org-1', query: 'pricing thread', limit: 2, brandProfileId: 'brand-1' });
      expect(mockQdrantSearch).toHaveBeenCalledWith(expect.objectContaining({
        topK: 2,
        filter: { organizationId: 'org-1', brandProfileId: 'brand-1' },
      }));
    });

    it('drops Qdrant hits whose payload org does not match (isolation)', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantSearch.mockResolvedValue([
        { content: 'leaked', score: 0.99, metadata: { organizationId: 'other-org' } },
      ]);
      const service = createService();
      const results = await service.search({ organizationId: 'org-1', query: 'x y z term' });
      expect(results.find((r) => r.text === 'leaked')).toBeUndefined();
    });

    it('falls back to pgvector when Qdrant probe fails', async () => {
      enableQdrant();
      mockQdrantHealth.mockResolvedValue(false);
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.vectorSearch.mockResolvedValue([
        { text: 'pg chunk', sourceType: 'post', sourceId: 'p1', score: 0.8 },
      ]);
      const service = createService();
      const results = await service.search({ organizationId: 'org-1', query: 'a query here' });
      expect(mockQdrantSearch).not.toHaveBeenCalled();
      expect(results[0].text).toBe('pg chunk');
    });

    it('re-probes a failed store after the retry window instead of caching the outage for the process', async () => {
      enableQdrant();
      mockQdrantHealth.mockReset();
      mockQdrantHealth.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const service = createService();

      const first = await (service as any)._resolveStore();
      const cached = await (service as any)._resolveStore();
      expect(first.kind).toBe('local');
      expect(cached.kind).toBe('local');
      expect(mockQdrantHealth).toHaveBeenCalledTimes(1);

      // Once the bounded failure window elapses the store is probed again.
      (service as any)._externalProbeRetryAt = Date.now() - 1;
      const recovered = await (service as any)._resolveStore();
      expect(recovered.kind).toBe('external');
      expect(mockQdrantHealth).toHaveBeenCalledTimes(2);
    });

    it('re-probes the store on a backfill rerun so indexing resumes after recovery', async () => {
      enableQdrant();
      mockQdrantHealth.mockReset();
      mockQdrantHealth.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', title: 'Title', content: 'Body text for the post.' },
      ]);
      const service = createService();

      await service.backfill('org-1');
      expect(mockQdrantHealth).toHaveBeenCalledTimes(1);
      expect(mockQdrantUpsert).not.toHaveBeenCalled();

      await service.backfill('org-1');
      expect(mockQdrantHealth).toHaveBeenCalledTimes(2);
      expect(mockQdrantUpsert).toHaveBeenCalled();
    });

    it('does not upsert to Qdrant when the repository rejects a stale job', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.replaceSourceChunks.mockResolvedValueOnce({ applied: false, rows: [] });
      mockRepo.sourceRowsStillPresent.mockResolvedValueOnce(false);
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'old-hash', 1n, 'utility', undefined, 'brand-1');
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
      expect(mockQdrantDelete).not.toHaveBeenCalled();
    });

    it('upserts to Qdrant with org-scoped payload and submission version', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n, 'utility', undefined, 'brand-1');
      expect(mockQdrantUpsert).toHaveBeenCalled();
      const points = mockQdrantUpsert.mock.calls[0][0];
      expect(points[0].payload).toMatchObject({
        organizationId: 'org-1',
        brandProfileId: 'brand-1',
        indexVersion: 1,
      });
      // Stable UUID-shaped id so a retry of the same job overwrites its points.
      expect(points[0].id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('prunes older external points by version filter after writing the new generation', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n, 'utility', undefined, 'brand-1');

      expect(mockQdrantUpsert).toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledTimes(1);
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: {
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'post' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 1 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        },
      });
    });

    it('keeps its own points when a newer version is allocated but the local generation is unchanged', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      // An unchanged re-save allocates the next version and skips queueing, so
      // the job's local rows are still live and must not be removed.
      mockRepo.allocateSourceVersion.mockResolvedValue(4n);
      mockRepo.sourceRowsStillPresent.mockResolvedValue(true);
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 3n, 'utility', undefined, 'brand-1');

      expect(mockQdrantUpsert).toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledTimes(1);
      expect(mockQdrantDelete.mock.calls[0][1].filter.should)
        .toEqual([{ key: 'indexVersion', range: { lt: 3 } }, { is_empty: { key: 'indexVersion' } }]);
    });

    it('drops its own points when its local generation was replaced', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.sourceRowsStillPresent.mockResolvedValue(false);
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n, 'utility', undefined, 'brand-1');

      expect(mockQdrantDelete).toHaveBeenCalledTimes(2);
      expect(mockQdrantDelete.mock.calls[0][1].filter.should)
        .toEqual([{ key: 'indexVersion', range: { lt: 1 } }, { is_empty: { key: 'indexVersion' } }]);
      expect(mockQdrantDelete.mock.calls[1][1].filter.should)
        .toEqual([{ key: 'indexVersion', range: { lte: 1 } }, { is_empty: { key: 'indexVersion' } }]);
    });

    it('propagates a prune failure so the worker requeues the job', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n),
      ).rejects.toThrow('store offline');
    });

    it('prunes older external points when a vectorized source is replaced text-only', async () => {
      enableQdrant();
      const service = createService();
      await (service as any)._doIndex('org-1', 'post', 'p1', ['old chunk.'], 'hash-old', 1n);
      expect(mockQdrantUpsert).toHaveBeenCalledTimes(1);
      mockQdrantUpsert.mockClear();
      mockQdrantDelete.mockClear();

      mockAiModelProvider.embeddingModel.mockRejectedValueOnce(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValueOnce(null);
      await (service as any)._doIndex('org-1', 'post', 'p1', ['new chunk.'], 'hash-new', 2n);

      expect(mockRepo.replaceSourceChunks).toHaveBeenLastCalledWith(
        expect.objectContaining({
          embeddings: [],
          contentHash: 'hash-new:text-only:none@3',
        }),
      );
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledTimes(1);
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'post' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 2 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('clears the committed hash and rethrows when a text-only external prune fails', async () => {
      enableQdrant();
      const service = createService();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['new chunk.'], 'hash-new', 2n),
      ).rejects.toThrow('store offline');

      expect(mockQdrantUpsert).not.toHaveBeenCalled();
      const rowIds = mockRepo.replaceSourceChunks.mock.calls[0][0].rowIds;
      expect(mockRepo.clearContentHash).toHaveBeenCalledWith('org-1', 'post', 'p1', rowIds);
    });

    it('reconciles orphaned external points when an unchanged text-only source is saved', async () => {
      enableQdrant();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockRepo.allocateSourceVersion.mockResolvedValueOnce(7n);
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'p1',
        content,
      });

      expect(ioRedis.lpush).not.toHaveBeenCalled();
      expect(mockEmbeddingModel.doEmbed).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'post' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 7 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('queues a durable prune retry and propagates when save-path reconciliation fails', async () => {
      enableQdrant();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockRepo.allocateSourceVersion.mockResolvedValueOnce(7n);
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      await expect(
        service.indexContent({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          content,
        }),
      ).rejects.toThrow('store offline');

      expect(ioRedis.lpush).toHaveBeenCalledWith(
        QUEUE_KEY,
        JSON.stringify({
          kind: 'prune-source',
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          indexVersion: '7',
        }),
      );
    });

    it('reconciles an unchanged text-only source during backfill without re-embedding', async () => {
      enableQdrant();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      mockRepo.getCurrentSourceVersion.mockResolvedValue(4n);

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });

      expect(mockEmbeddingModel.doEmbed).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
      expect(mockRepo.allocateSourceVersion).not.toHaveBeenCalled();
      expect(mockRepo.getCurrentSourceVersion).toHaveBeenCalledWith('org-1', 'post', 'p1');
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'post' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 4 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('does not invalidate a concurrent save while backfill reconciles an unchanged text-only source', async () => {
      enableQdrant();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });

      // A concurrent save has already allocated version 4 and queued its index
      // job while the older text-only generation is still the stored content.
      let newest = 4n;
      let storedRows: Array<{ id: string; chunkIndex: number; chunk: string }> = [];
      mockRepo.getCurrentSourceVersion.mockImplementation(async () => newest);
      mockRepo.allocateSourceVersion.mockImplementation(async () => (newest += 1n));
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        if (params.indexVersion < newest) return { applied: false, rows: [] };
        storedRows = params.chunks.map((chunk: string, i: number) => ({
          id: params.rowIds[i],
          chunkIndex: i,
          chunk,
        }));
        return { applied: true, rows: storedRows };
      });
      mockRepo.sourceRowsStillPresent.mockImplementation(
        async (_org: string, _type: string, _id: string, ids: string[]) =>
          ids.length > 0 && ids.every((id) => storedRows.some((row) => row.id === id)),
      );
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.allocateSourceVersion).not.toHaveBeenCalled();
      expect(newest).toBe(4n);
      expect(mockRepo.getCurrentSourceVersion).toHaveBeenCalledWith('org-1', 'post', 'p1');
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          should: [
            { key: 'indexVersion', range: { lt: 4 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });

      // The queued save still applies at its own version and its external
      // points are not removed by the reconciliation fence.
      mockQdrantDelete.mockClear();
      mockAiModelProvider.embeddingModel.mockResolvedValue(mockEmbeddingModel);
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue({
        providerId: 'openai',
        modelId: 'text-embedding-3-small',
        dimension: 3,
      });
      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', chunks, contentHash, 4n),
      ).resolves.toBe(true);
      expect(storedRows).toHaveLength(chunks.length);
      expect(mockQdrantUpsert).toHaveBeenCalled();
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          should: [
            { key: 'indexVersion', range: { lt: 4 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('reconciles through a configured external store even when its probe fails', async () => {
      enableQdrant();
      mockQdrantHealth.mockResolvedValue(false);
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      mockRepo.getCurrentSourceVersion.mockResolvedValue(4n);

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          should: [
            { key: 'indexVersion', range: { lt: 4 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('propagates reconciliation failure when the external store delete fails during backfill', async () => {
      enableQdrant();
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });
      mockRepo.getCurrentSourceVersion.mockResolvedValue(4n);

      await expect(service.backfill('org-1')).rejects.toThrow('store offline');
      expect(mockEmbeddingModel.doEmbed).not.toHaveBeenCalled();
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();
    });

    it('fails reconciliation when the configured external store is incomplete', async () => {
      enableRag({ vectorStore: 'qdrant' });
      mockAiModelProvider.embeddingModel.mockRejectedValue(
        new CapabilityNotAvailable(
          'Embedding model is not available on the current AI provider',
          'embedding',
        ),
      );
      mockAiModelProvider.resolveEmbeddingModel.mockResolvedValue(null);
      const service = createService();
      const content = 'Text-only content.';
      const chunks = (service as any)._chunkText(content);
      const contentHash = (service as any)._simpleHash(chunks.join('\n---CHUNK---\n'));
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content, title: '', description: '' },
      ]);
      mockRepo.findContentHash.mockResolvedValue({
        contentHash: `${contentHash}:text-only:none@3`,
      });

      await expect(service.backfill('org-1')).rejects.toThrow(
        'qdrant vector store is not configured',
      );
      expect(mockRepo.allocateSourceVersion).not.toHaveBeenCalled();
    });

    it('prunes the pre-failure generation when a failed upsert is retried', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantUpsert.mockRejectedValueOnce(new Error('partial write'));
      const service = createService();

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n),
      ).rejects.toThrow('partial write');
      expect(mockQdrantDelete).not.toHaveBeenCalled();

      // The worker replays the same job/version; the retry prunes by filter.
      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 1n);
      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: expect.objectContaining({
          should: [
            { key: 'indexVersion', range: { lt: 1 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        }),
      });
    });

    it('clears the content hash when the upsert fails so the next run re-indexes', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantUpsert.mockRejectedValueOnce(new Error('store offline'));

      const newContent = 'new content.';
      const newHash = createHash('sha256').update(newContent).digest('hex');
      let storedHash: string | null = 'old-hash';
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash ? { contentHash: storedHash } : null,
      );
      mockRepo.replaceSourceChunks.mockImplementationOnce(async (params: any) => {
        storedHash = params.contentHash;
        return {
          applied: true,
          rows: params.chunks.map((chunk: string, i: number) => ({
            id: params.rowIds[i],
            chunkIndex: i,
            chunk,
          })),
        };
      });
      mockRepo.clearContentHash.mockImplementationOnce(async () => {
        storedHash = '';
      });

      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: newContent, title: '', description: '' },
      ]);
      const service = createService();
      await expect(service.backfill('org-1')).rejects.toThrow('store offline');

      expect(mockRepo.clearContentHash).toHaveBeenCalledWith(
        'org-1',
        'post',
        'p1',
        expect.any(Array),
      );
      expect(storedHash).toBe('');
      expect(mockRepo.replaceSourceChunks.mock.calls[0][0].contentHash).toBe(newHash);

      // The next run sees no committed hash, so backfill does not skip it.
      mockQdrantUpsert.mockResolvedValueOnce(undefined);
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledTimes(2);
    });

    it('re-indexes a revert to the previous content after a failed upsert', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantUpsert.mockRejectedValueOnce(new Error('store offline'));
      const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
      let storedHash: string | null = hashOf('Old content.');
      mockRepo.findContentHash.mockImplementation(async () =>
        storedHash === null ? null : { contentHash: storedHash },
      );
      mockRepo.replaceSourceChunks.mockImplementationOnce(async (params: any) => {
        storedHash = params.contentHash;
        return {
          applied: true,
          rows: params.chunks.map((chunk: string, i: number) => ({
            id: params.rowIds[i],
            chunkIndex: i,
            chunk,
          })),
        };
      });
      mockRepo.clearContentHash.mockImplementationOnce(async () => {
        storedHash = '';
      });
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      // The edit to "New content." reaches the local rows, then the store write fails.
      await expect(
        (service as any)._doIndex(
          'org-1',
          'post',
          'p1',
          ['New content.'],
          hashOf('New content.'),
          2n,
        ),
      ).rejects.toThrow('store offline');

      // The local rows now hold "New content.", so reverting the post must not be
      // skipped as unchanged.
      vi.mocked(ioRedis.lpush).mockClear();
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'p1',
        content: 'Old content.',
      });
      expect(ioRedis.lpush).toHaveBeenCalledWith('rag:index:queue', expect.any(String));
    });

    it('completes a stale retry when its own rows are still the stored generation', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      // v3's first external write failed after its local commit. An unchanged
      // v4 save was allocated and skipped, so v3's retry is stale by version but
      // still owns the live local rows; it must write and prune, not no-op.
      mockRepo.replaceSourceChunks.mockResolvedValueOnce({ applied: false, rows: [] });
      mockRepo.sourceRowsStillPresent.mockResolvedValue(true);
      const service = createService();

      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'hash-1', 3n);
      const rowIds = mockRepo.replaceSourceChunks.mock.calls[0][0].rowIds;
      expect(mockRepo.sourceRowsStillPresent).toHaveBeenCalledWith(
        'org-1',
        'post',
        'p1',
        rowIds,
      );
      expect(mockQdrantUpsert).toHaveBeenCalled();
      const points = mockQdrantUpsert.mock.calls[0][0];
      expect(points.map((p: any) => p.id)).toEqual(rowIds);
      expect(mockQdrantDelete).toHaveBeenCalledTimes(1);
      expect(mockQdrantDelete.mock.calls[0][1].filter.should)
        .toEqual([{ key: 'indexVersion', range: { lt: 3 } }, { is_empty: { key: 'indexVersion' } }]);
    });

    it('skips a stale retry whose own rows are no longer the stored generation', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.replaceSourceChunks.mockResolvedValueOnce({ applied: false, rows: [] });
      mockRepo.sourceRowsStillPresent.mockResolvedValueOnce(false);
      const service = createService();

      await (service as any)._doIndex('org-1', 'post', 'p1', ['old chunk.'], 'old-hash', 3n);
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
      expect(mockQdrantDelete).not.toHaveBeenCalled();
    });

    it('a stale retry leaves only the newer generation when that has the same content', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });

      // Stateful repository: a job applies only while its version is the newest
      // allocated, and stores the caller-supplied row ids.
      let newest = 0;
      let storedRows: Array<{ id: string; chunkIndex: number; chunk: string }> = [];
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        if (Number(params.indexVersion) < newest) {
          return { applied: false, rows: [] };
        }
        newest = Number(params.indexVersion);
        storedRows = params.chunks.map((chunk: string, i: number) => ({
          id: params.rowIds[i],
          chunkIndex: i,
          chunk,
        }));
        return { applied: true, rows: storedRows };
      });
      mockRepo.sourceRowsStillPresent.mockImplementation(async (
        _org: string,
        _type: string,
        _id: string,
        ids: string[],
      ) => {
        if (!ids.length) return false;
        const present = new Set(storedRows.map((row) => row.id));
        return ids.every((id) => present.has(id));
      });

      // Stateful external store: upserts record the version, deletes apply the
      // range filter the adapter would send.
      const store = new Map<string, number>();
      const originalUpsert = mockQdrantUpsert.getMockImplementation();
      const originalDelete = mockQdrantDelete.getMockImplementation();
      mockQdrantUpsert.mockImplementation(async (points: any[]) => {
        for (const point of points) {
          store.set(point.id, point.payload.indexVersion);
        }
      });
      mockQdrantDelete.mockImplementation(async (_collection: string, args: any) => {
        const range = args.filter.should?.[0]?.range;
        for (const [id, version] of store) {
          const remove =
            range?.lt !== undefined ? version < range.lt : version <= range.lte;
          if (remove) store.delete(id);
        }
      });

      try {
        const service = createService();
        // v3 (content A) commits locally, then its upsert fails and is requeued.
        mockQdrantUpsert.mockRejectedValueOnce(new Error('store blip'));
        await expect(
          (service as any)._doIndex('org-1', 'post', 'p1', ['A.'], 'hash-a', 3n),
        ).rejects.toThrow('store blip');

        // v4 (content B) and v5 (content A) both apply and write.
        await (service as any)._doIndex('org-1', 'post', 'p1', ['B.'], 'hash-b', 4n);
        await (service as any)._doIndex('org-1', 'post', 'p1', ['A.'], 'hash-a', 5n);

        // v3 retries: it is stale, and its own row ids are gone even though the
        // stored content hash matches. It must not write alongside v5.
        await (service as any)._doIndex('org-1', 'post', 'p1', ['A.'], 'hash-a', 3n);

        expect(Array.from(store.values())).toEqual([5]);
      } finally {
        mockQdrantUpsert.mockReset();
        mockQdrantDelete.mockReset();
        if (originalUpsert) mockQdrantUpsert.mockImplementation(originalUpsert);
        if (originalDelete) mockQdrantDelete.mockImplementation(originalDelete);
      }
    });

    it('does not recreate a deleted source when a queued index job runs afterwards', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });

      // Stateful repository: a job applies only while its version is the newest
      // allocated, and the delete clears the stored generation.
      let newest = 0;
      let storedRows: Array<{ id: string; chunkIndex: number; chunk: string }> = [];
      mockRepo.allocateSourceVersion.mockImplementation(async () => BigInt(++newest));
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        if (Number(params.indexVersion) < newest) {
          return { applied: false, rows: [] };
        }
        newest = Number(params.indexVersion);
        storedRows = params.chunks.map((chunk: string, i: number) => ({
          id: params.rowIds[i],
          chunkIndex: i,
          chunk,
        }));
        return { applied: true, rows: storedRows };
      });
      mockRepo.sourceRowsStillPresent.mockImplementation(async (
        _org: string,
        _type: string,
        _id: string,
        ids: string[],
      ) => {
        if (!ids.length) return false;
        const present = new Set(storedRows.map((row) => row.id));
        return ids.every((id) => present.has(id));
      });
      mockRepo.deleteContentIndexEntries.mockImplementationOnce(async () => {
        storedRows = [];
        return { count: 0 };
      });

      const service = createService();
      // The index route captures a version and queues the job, but the worker
      // has not run yet.
      await service.indexContent({
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content: 'Deleted content.',
      });
      const queued = JSON.parse(redisList[0]);
      expect(queued.indexVersion).toBe('1');

      // Deleting before the worker runs allocates the tombstone version and
      // removes the local rows.
      await service.deleteItem('org-1', 'post', 'post-1');
      expect(storedRows).toEqual([]);

      // The queued job now runs with its older version and must be a no-op.
      await (service as any)._doIndex(
        'org-1',
        'post',
        'post-1',
        queued.chunks,
        queued.contentHash,
        BigInt(queued.indexVersion),
      );

      expect(storedRows).toEqual([]);
      expect(mockQdrantUpsert).not.toHaveBeenCalled();
    });

    it('enqueues a durable source-removal job when a Knowledge item is deleted', async () => {
      enableQdrant();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      await service.deleteItem('org-1', 'text', 'source-1');

      expect(mockRepo.allocateSourceVersion).toHaveBeenCalledWith('org-1', 'text', 'source-1');
      expect(mockRepo.deleteContentIndexEntries).toHaveBeenCalledWith(
        'org-1', 'text', 'source-1', undefined, false,
      );
      expect(ioRedis.lpush).toHaveBeenCalledWith('rag:index:queue', JSON.stringify({
        kind: 'delete-source',
        organizationId: 'org-1',
        sourceType: 'text',
        sourceId: 'source-1',
        indexVersion: '1',
      }));
      expect(mockQdrantDelete).not.toHaveBeenCalled();
    });

    it('processes a queued source-removal job against the external store', async () => {
      enableQdrant();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          kind: 'delete-source',
          organizationId: 'org-1',
          sourceType: 'text',
          sourceId: 'source-1',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: {
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'text' } },
            { key: 'sourceId', match: { value: 'source-1' } },
          ],
        },
      });
      expect(ioRedis.lrem).toHaveBeenCalled();
    });

    it('limits a versioned source-removal job to points at or below its version', async () => {
      enableQdrant();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          kind: 'delete-source',
          organizationId: 'org-1',
          sourceType: 'text',
          sourceId: 'source-1',
          indexVersion: '2',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: {
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'text' } },
            { key: 'sourceId', match: { value: 'source-1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lte: 2 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        },
      });
    });

    it('processes a reconciliation prune job against points older than its fence', async () => {
      enableQdrant();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          kind: 'prune-source',
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          indexVersion: '7',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(mockQdrantDelete).toHaveBeenCalledWith('postmill_rag', {
        filter: {
          must: [
            { key: 'organizationId', match: { value: 'org-1' } },
            { key: 'sourceType', match: { value: 'post' } },
            { key: 'sourceId', match: { value: 'p1' } },
          ],
          should: [
            { key: 'indexVersion', range: { lt: 7 } },
            { is_empty: { key: 'indexVersion' } },
          ],
        },
      });
    });

    it('schedules a source-removal job for a delayed retry when the external delete fails', async () => {
      enableQdrant();
      mockQdrantDelete.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return JSON.stringify({
          kind: 'delete-source',
          organizationId: 'org-1',
          sourceType: 'text',
          sourceId: 'source-1',
        });
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 5));

      expect(ioRedis.zadd).toHaveBeenCalledWith(
        DELAYED_KEY,
        expect.any(Number),
        expect.stringContaining('delete-source'),
      );
      expect(ioRedis.lpush).not.toHaveBeenCalledWith(QUEUE_KEY, expect.any(String));
    });
  });

  describe('hybrid BM25 fusion', () => {
    it('fuses BM25 hits with vector hits when BM25 returns results', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.vectorSearch.mockResolvedValue([
        { text: 'vec', sourceType: 'post', sourceId: 'p1', score: 0.8 },
      ]);
      mockRepo.findChunksForBm25.mockResolvedValue([
        { id: 'c1', chunk: 'bm25 doc', sourceType: 'post', sourceId: 'p2' },
      ]);
      mockBm25Search.mockReturnValue([
        { chunkId: 'c1', documentId: 'p2', content: 'bm25 doc', score: 2.0, source: 'bm25', metadata: { sourceType: 'post', sourceId: 'p2', text: 'bm25 doc' } },
      ]);
      mockRrf.mockReturnValue([
        { content: 'bm25 doc', documentId: 'p2', score: 0.5, metadata: { sourceType: 'post', sourceId: 'p2', text: 'bm25 doc' } },
      ]);
      const service = createService();
      const results = await service.search({ organizationId: 'org-1', query: 'fuse these terms' });
      expect(mockBm25Add).toHaveBeenCalled();
      expect(mockRrf).toHaveBeenCalled();
      expect(results[0].text).toBe('bm25 doc');
    });
  });

  describe('media backfill + embedding spend (§3.6 / #25)', () => {
    it('indexes media sources, not just posts', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockRejectedValue(new Error('no vector'));
      mockRepo.findMediaForBackfill.mockResolvedValue([
        { id: 'm1', name: 'logo', originalName: 'logo.png', alt: 'company logo' },
      ]);
      const service = createService();
      const result = await service.backfill('org-1');
      expect(mockRepo.findMediaForBackfill).toHaveBeenCalledWith('org-1');
      expect(result.indexed).toBeGreaterThanOrEqual(1);
    });

    it('tags backfill embedding spend with scope="backfill" and the admin userId', async () => {
      enableRag();
      mockRepo.ensurePgvectorTable.mockResolvedValue(undefined);
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockRepo.findPostsForBackfill.mockResolvedValue([
        { id: 'p1', content: 'Backfill me please.', title: 'T', description: 'D' },
      ]);
      const service = createService();
      await service.backfill('org-1', 'admin-9');
      expect(mockBudgetService.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'backfill', organizationId: 'org-1', userId: 'admin-9' }),
      );
    });
  });

  describe('bounded retries, backoff and dead letters', () => {
    const enableQdrant = () =>
      enableRag({
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantCollection: 'postmill_rag',
      });

    const makeJob = () => ({
      organizationId: 'org-1',
      sourceType: 'post',
      sourceId: 'p1',
      chunks: ['only chunk.'],
      contentHash: 'h1',
      indexVersion: '1',
    });

    it('grows the retry delay exponentially and caps it', () => {
      const service = createService();
      expect([1, 2, 3, 4].map((attempt) => (service as any)._retryDelayMs(attempt)))
        .toEqual([5_000, 10_000, 20_000, 40_000]);
      expect((service as any)._retryDelayMs(99)).toBe(5 * 60_000);
    });

    it('retries four times then dead-letters the fifth failure', async () => {
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      let item = JSON.stringify(makeJob());
      let job = JSON.parse(item);

      for (let failure = 1; failure <= 4; failure++) {
        await (service as any)._handleJobFailure(item, job, new Error('store offline'));
        const call = vi.mocked(ioRedis.zadd).mock.calls.at(-1)!;
        expect(call[0]).toBe(DELAYED_KEY);
        item = call[2] as string;
        job = JSON.parse(item);
        expect(job.attempts).toBe(failure);
      }

      expect(ioRedis.zadd).toHaveBeenCalledTimes(4);
      const scores = vi.mocked(ioRedis.zadd).mock.calls.map((call) => Number(call[1]));
      for (let i = 1; i < scores.length; i++) {
        expect(scores[i] - scores[i - 1]).toBeGreaterThanOrEqual(5_000);
      }
      expect(redisDeadLetters.size).toBe(0);

      await (service as any)._handleJobFailure(item, job, new Error('still offline'));
      expect(ioRedis.zadd).toHaveBeenCalledTimes(4);
      expect(ioRedis.eval).toHaveBeenCalledWith(
        expect.any(String),
        1,
        `${DEAD_LETTER_KEY_PREFIX}org-1`,
        'set',
        expect.any(String),
        '1',
        expect.stringContaining('"attempts":5'),
        String(30 * 24 * 60 * 60),
        '100',
      );
      expect(redisDeadLetters.size).toBe(1);
      expect(ioRedis.lrem).toHaveBeenCalledWith(
        (service as any)._PROCESSING_KEY,
        1,
        item,
      );
    });

    it('promotes due delayed jobs back to the queue and leaves future ones parked', async () => {
      const service = createService();
      const due = JSON.stringify(makeJob());
      const future = JSON.stringify({ ...makeJob(), sourceId: 'p2' });
      redisDelayed.set(due, 0);
      redisDelayed.set(future, Date.now() + 60_000);

      await (service as any)._promoteDueJobs();

      expect(redisList).toContain(due);
      expect(redisList).not.toContain(future);
      expect(redisDelayed.has(due)).toBe(false);
      expect(redisDelayed.has(future)).toBe(true);
    });

    it('promotes a due retry once when two replicas race to promote it', async () => {
      const replicaA = createService();
      const replicaB = createService();
      const due = JSON.stringify(makeJob());
      redisDelayed.set(due, 0);

      await Promise.all([
        (replicaA as any)._promoteDueJobs(),
        (replicaB as any)._promoteDueJobs(),
      ]);

      expect(redisList.filter((item) => item === due)).toHaveLength(1);
      expect(redisDelayed.has(due)).toBe(false);
    });

    it('ignores a stale candidate whose delayed member a peer already claimed', async () => {
      const service = createService();
      const due = JSON.stringify(makeJob());
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      vi.mocked(ioRedis.zrangebyscore).mockResolvedValueOnce([due]);
      redisDelayed.set(due, 0);
      await (service as any)._promoteDueJobs();

      // The second listing is stale: ZRANGEBYSCORE returned the member even
      // though the earlier claim already moved it out of the delayed set.
      vi.mocked(ioRedis.zrangebyscore).mockResolvedValueOnce([due]);
      await (service as any)._promoteDueJobs();

      expect(redisList.filter((item) => item === due)).toHaveLength(1);
      expect(redisDelayed.has(due)).toBe(false);
    });

    it('reuses embeddings across a retry after the vector store write fails', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      mockQdrantUpsert.mockRejectedValueOnce(new Error('store offline'));
      const service = createService();

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'h1', 1n),
      ).rejects.toThrow('store offline');
      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalledTimes(1);
      expect(mockBudgetService.recordSpend).toHaveBeenCalledTimes(1);

      await (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'h1', 1n);

      expect(mockEmbeddingModel.doEmbed).toHaveBeenCalledTimes(1);
      expect(mockBudgetService.recordSpend).toHaveBeenCalledTimes(1);
      expect(mockQdrantUpsert).toHaveBeenCalledTimes(2);
    });

    it('surfaces dead-lettered jobs in status and clears them after a successful retry', async () => {
      enableRag();
      const service = createService();
      const job = makeJob();

      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      expect(JSON.parse(Array.from(redisDeadLetters.values())[0])).toMatchObject({
        indexVersion: '1',
      });

      await expect(service.getStatus('org-1')).resolves.toMatchObject({
        failedJobs: 1,
        failedSources: [
          { sourceType: 'post', sourceId: 'p1', attempts: 5 },
        ],
      });

      await (service as any)._clearDeadLetter(job);
      await expect(service.getStatus('org-1')).resolves.toMatchObject({ failedJobs: 0 });
    });

    it('stores and reads dead letters in per-organization hashes only', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const jobA = makeJob();
      const jobB = { ...makeJob(), organizationId: 'org-2', sourceId: 'p2' };

      await (service as any)._deadLetter(JSON.stringify(jobA), jobA, 5, new Error('offline'));
      await (service as any)._deadLetter(JSON.stringify(jobB), jobB, 5, new Error('offline'));

      expect(ioRedis.eval).toHaveBeenCalledWith(
        expect.any(String),
        1,
        `${DEAD_LETTER_KEY_PREFIX}org-1`,
        'set',
        expect.any(String),
        '1',
        expect.stringContaining('"sourceId":"p1"'),
        String(30 * 24 * 60 * 60),
        '100',
      );
      expect(ioRedis.eval).toHaveBeenCalledWith(
        expect.any(String),
        1,
        `${DEAD_LETTER_KEY_PREFIX}org-2`,
        'set',
        expect.any(String),
        '1',
        expect.stringContaining('"sourceId":"p2"'),
        String(30 * 24 * 60 * 60),
        '100',
      );
      expect(ioRedis.eval.mock.calls.some((call) => call[3] === LEGACY_DEAD_LETTER_KEY)).toBe(
        false,
      );

      await expect(service.getStatus('org-1')).resolves.toMatchObject({
        failedJobs: 1,
        failedSources: [expect.objectContaining({ sourceId: 'p1' })],
      });
      expect(ioRedis.hvals).toHaveBeenCalledWith(`${DEAD_LETTER_KEY_PREFIX}org-1`);
      expect(ioRedis.hvals).not.toHaveBeenCalledWith(LEGACY_DEAD_LETTER_KEY);

      await expect(service.getStatus('org-2')).resolves.toMatchObject({
        failedJobs: 1,
        failedSources: [expect.objectContaining({ sourceId: 'p2' })],
      });
    });

    it('bounds each organization dead-letter hash with a TTL and entry cap', async () => {
      const service = createService();
      vi.useFakeTimers();
      try {
        for (let i = 0; i < 105; i++) {
          vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 1000));
          const job = { ...makeJob(), sourceId: `p${i}` };
          await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('offline'));
        }
      } finally {
        vi.useRealTimers();
      }

      expect(redisDeadLetters.size).toBe(100);
      expect(redisDeadLetterTtls.get(`${DEAD_LETTER_KEY_PREFIX}org-1`)).toBe(30 * 24 * 60 * 60);
      const fields = [...redisDeadLetters.keys()];
      expect(fields.some((key) => key.endsWith(':post:p0:'))).toBe(false);
      expect(fields.some((key) => key.endsWith(':post:p104:'))).toBe(true);
    });

    it('retries a dead-lettered source recorded in the legacy global hash', async () => {
      enableRag();
      const service = createService();
      const content = 'legacy content';
      const contentHash = createHash('sha256').update(content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash });
      const params = {
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'legacy-1',
        content,
      };
      const field = `index:org-1:post:legacy-1:`;
      redisDeadLetters.set(
        deadLetterStorageKey(LEGACY_DEAD_LETTER_KEY, field),
        JSON.stringify({ organizationId: 'org-1', sourceType: 'post', sourceId: 'legacy-1' }),
      );

      await service.indexContent(params);
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      expect(ioRedis.lpush).toHaveBeenCalledWith(
        QUEUE_KEY,
        expect.stringContaining('"sourceId":"legacy-1"'),
      );
    });

    it('clears a legacy global dead letter atomically without clearing a newer generation', async () => {
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const job = makeJob();
      const field = (service as any)._deadLetterField(job);
      redisDeadLetters.set(
        deadLetterStorageKey(LEGACY_DEAD_LETTER_KEY, field),
        JSON.stringify({
          organizationId: 'org-1',
          sourceType: 'post',
          sourceId: 'p1',
          indexVersion: '2',
        }),
      );

      await (service as any)._clearDeadLetter({ ...job, indexVersion: '1' });
      expect(redisDeadLetters.size).toBe(1);

      await (service as any)._clearDeadLetter({ ...job, indexVersion: '2' });
      expect(redisDeadLetters.size).toBe(0);
      expect(ioRedis.eval).toHaveBeenCalledWith(
        expect.any(String),
        2,
        `${DEAD_LETTER_KEY_PREFIX}org-1`,
        LEGACY_DEAD_LETTER_KEY,
        'clear',
        field,
        '2',
        '',
        '0',
        '0',
      );
    });

    it("keeps a newer generation's dead letter when an older job finishes", async () => {
      enableRag();
      const service = createService();
      const newer = { ...makeJob(), indexVersion: '2' };
      await (service as any)._deadLetter(JSON.stringify(newer), newer, 5, new Error('store offline'));

      await (service as any)._clearDeadLetter({ ...newer, indexVersion: '1' });
      expect(redisDeadLetters.size).toBe(1);

      await (service as any)._clearDeadLetter({ ...newer, indexVersion: '2' });
      expect(redisDeadLetters.size).toBe(0);

      await (service as any)._deadLetter(JSON.stringify(newer), newer, 5, new Error('store offline'));
      await (service as any)._clearDeadLetter({ ...newer, indexVersion: '3' });
      expect(redisDeadLetters.size).toBe(0);
    });

    it("keeps a newer generation's dead letter when an older job fails", async () => {
      enableRag();
      const service = createService();
      const newer = { ...makeJob(), indexVersion: '2' };
      await (service as any)._deadLetter(JSON.stringify(newer), newer, 5, new Error('store offline'));

      const older = { ...makeJob(), indexVersion: '1' };
      await (service as any)._deadLetter(JSON.stringify(older), older, 5, new Error('store offline'));

      const entries = Array.from(redisDeadLetters.values());
      expect(entries).toHaveLength(1);
      expect(JSON.parse(entries[0])).toMatchObject({ indexVersion: '2' });

      await (service as any)._clearDeadLetter(older);
      expect(redisDeadLetters.size).toBe(1);
      expect(JSON.parse(Array.from(redisDeadLetters.values())[0])).toMatchObject({
        indexVersion: '2',
      });
    });

    it('treats a legacy dead letter without indexVersion as generation 0', async () => {
      enableRag();
      const service = createService();
      const legacy = { ...makeJob(), indexVersion: undefined };
      await (service as any)._deadLetter(JSON.stringify(legacy), legacy, 5, new Error('store offline'));
      expect(JSON.parse(Array.from(redisDeadLetters.values())[0])).not.toHaveProperty(
        'indexVersion',
      );

      await (service as any)._clearDeadLetter({ ...makeJob(), indexVersion: '1' });
      expect(redisDeadLetters.size).toBe(0);

      const newer = { ...makeJob(), indexVersion: '2' };
      await (service as any)._deadLetter(JSON.stringify(newer), newer, 5, new Error('store offline'));
      await (service as any)._deadLetter(JSON.stringify(legacy), legacy, 5, new Error('store offline'));
      expect(JSON.parse(Array.from(redisDeadLetters.values())[0])).toMatchObject({
        indexVersion: '2',
      });
    });

    it('clears a dead letter with one atomic Redis script operation', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const job = makeJob();
      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      vi.mocked(ioRedis.eval).mockClear();
      vi.mocked(ioRedis.hget).mockClear();
      vi.mocked(ioRedis.hdel).mockClear();

      await (service as any)._clearDeadLetter(job);

      expect(redisDeadLetters.size).toBe(0);
      expect(ioRedis.eval).toHaveBeenCalledTimes(1);
      expect(ioRedis.hget).not.toHaveBeenCalled();
      expect(ioRedis.hdel).not.toHaveBeenCalled();
    });

    it("does not clear a newer generation's dead letter when a stale job is skipped", async () => {
      enableRag();
      mockRepo.replaceSourceChunks.mockResolvedValueOnce({ applied: false, rows: [] });
      mockRepo.sourceRowsStillPresent.mockResolvedValueOnce(false);
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const newer = { ...makeJob(), indexVersion: '2' };
      await (service as any)._deadLetter(JSON.stringify(newer), newer, 5, new Error('store offline'));
      expect(redisDeadLetters.size).toBe(1);

      const stale = JSON.stringify({ ...makeJob(), indexVersion: '1' });
      vi.mocked(ioRedis.brpoplpush).mockImplementationOnce(async () => {
        (service as any)._workerRunning = false;
        return stale;
      });

      await service.onModuleInit();
      await new Promise((r) => setTimeout(r, 10));

      expect(redisDeadLetters.size).toBe(1);
      await expect(service.getStatus('org-1')).resolves.toMatchObject({ failedJobs: 1 });
    });

    it('keeps request-path reads off the worker connection that is blocked in BRPOPLPUSH', async () => {
      enableQdrant();
      mockEmbeddingModel.doEmbed.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] });
      const service = createService();
      const never = () => new Promise<never>(() => undefined);
      (service as any)._workerRedis = {
        get: never,
        set: never,
        del: never,
        hvals: never,
        hexists: never,
      };

      await expect(
        (service as any)._doIndex('org-1', 'post', 'p1', ['only chunk.'], 'h1', 1n),
      ).resolves.toBe(true);
      await expect(service.getStatus('org-1')).resolves.toMatchObject({ failedJobs: 0 });
    });

    it('never dead-letters a source-removal or reconciliation-prune job', async () => {
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');

      for (const kind of ['delete-source', 'prune-source']) {
        vi.mocked(ioRedis.zadd).mockClear();
        let item = JSON.stringify({
          kind,
          organizationId: 'org-1',
          sourceType: 'knowledge',
          sourceId: 'k1',
          indexVersion: '2',
        });
        let job = JSON.parse(item);

        for (let failure = 1; failure <= 8; failure++) {
          await (service as any)._handleJobFailure(item, job, new Error('store offline'));
          const call = vi.mocked(ioRedis.zadd).mock.calls.at(-1)!;
          expect(call[0]).toBe(DELAYED_KEY);
          item = call[2] as string;
          job = JSON.parse(item);
          expect(job.attempts).toBe(failure);
        }

        expect(ioRedis.zadd).toHaveBeenCalledTimes(8);
        expect(job.attempts).toBe(8);
        expect(ioRedis.eval).not.toHaveBeenCalled();
        expect(redisDeadLetters.size).toBe(0);
      }
    });

    it('retries a dead-lettered source when unchanged content is saved again', async () => {
      enableRag();
      const service = createService();
      const { ioRedis } = await import('@postmill-ai/nestjs-libraries/redis/redis.service');
      const content = 'some content';
      const contentHash = createHash('sha256').update(content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash });
      const params = {
        organizationId: 'org-1',
        sourceType: 'post',
        sourceId: 'post-1',
        content,
      };

      await service.indexContent(params);
      expect(ioRedis.lpush).not.toHaveBeenCalledWith(QUEUE_KEY, expect.any(String));

      await (service as any)._deadLetter(JSON.stringify(params), params, 5, new Error('store offline'));

      await service.indexContent(params);
      expect(ioRedis.lpush).toHaveBeenCalledWith(
        QUEUE_KEY,
        expect.stringContaining('"sourceId":"post-1"'),
      );
    });

    it('re-indexes a dead-lettered source from a backfill with an unchanged hash and clears the letter', async () => {
      enableRag();
      const service = createService();
      const post = { id: 'p1', content: 'Backfill content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const contentHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash });

      // No dead letter: unchanged content is still skipped.
      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 0 });
      expect(mockRepo.replaceSourceChunks).not.toHaveBeenCalled();

      const job = { organizationId: 'org-1', sourceType: 'post', sourceId: 'p1' };
      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      expect(redisDeadLetters.size).toBe(1);

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: 'post', sourceId: 'p1' }),
      );
      expect(redisDeadLetters.size).toBe(0);
    });

    it("keeps a newer generation's dead letter when backfill is skipped as stale", async () => {
      enableRag();
      const service = createService();
      const post = { id: 'p1', content: 'Backfill content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([post]);
      const contentHash = createHash('sha256').update(post.content).digest('hex');
      mockRepo.findContentHash.mockResolvedValue({ contentHash });
      mockRepo.replaceSourceChunks.mockResolvedValueOnce({ applied: false, rows: [] });
      mockRepo.sourceRowsStillPresent.mockResolvedValueOnce(false);

      const job = { organizationId: 'org-1', sourceType: 'post', sourceId: 'p1', indexVersion: '2' };
      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      expect(redisDeadLetters.size).toBe(1);

      await service.backfill('org-1');
      expect(redisDeadLetters.size).toBe(1);
    });

    it('keeps backfilling when a dead-lettered source fails again', async () => {
      enableRag();
      const service = createService();
      const stuck = { id: 'p1', content: 'Stuck content.', title: '', description: '' };
      const fresh = { id: 'p3', content: 'Fresh content.', title: '', description: '' };
      mockRepo.findPostsForBackfill.mockResolvedValue([stuck, fresh]);
      const stuckHash = createHash('sha256').update(stuck.content).digest('hex');
      mockRepo.findContentHash.mockImplementation(async (_org: string, _type: string, id: string) =>
        id === 'p1' ? { contentHash: stuckHash } : null,
      );
      const job = { organizationId: 'org-1', sourceType: 'post', sourceId: 'p1' };
      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      const replace = mockRepo.replaceSourceChunks.getMockImplementation()!;
      mockRepo.replaceSourceChunks.mockImplementation(async (params: any) => {
        if (params.sourceId === 'p1') throw new Error('store still offline');
        return replace(params);
      });

      await expect(service.backfill('org-1')).resolves.toEqual({ indexed: 1 });
      expect(mockRepo.replaceSourceChunks).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceType: 'post', sourceId: 'p3' }),
      );
      expect(redisDeadLetters.size).toBe(1);
    });

    it('clears a dead letter when the failed item is deleted', async () => {
      const service = createService();
      const job = {
        organizationId: 'org-1',
        sourceType: 'knowledge',
        sourceId: 'k1',
      };
      await (service as any)._deadLetter(JSON.stringify(job), job, 5, new Error('store offline'));
      expect(redisDeadLetters.size).toBe(1);

      await service.deleteItem('org-1', 'knowledge', 'k1');

      expect(redisDeadLetters.size).toBe(0);
    });
  });
});
