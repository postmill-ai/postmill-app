import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QdrantVectorStoreAdapter } from './qdrant.adapter';

const qdrant = vi.hoisted(() => ({
  instances: [] as any[],
  initialize: vi.fn(),
  healthCheck: vi.fn(),
  search: vi.fn(),
  upsertBatch: vi.fn(),
}));

vi.mock('@reaatech/hybrid-rag-qdrant', () => ({
  QdrantClientWrapper: class MockQdrantClientWrapper {
    initialize = qdrant.initialize;
    healthCheck = qdrant.healthCheck;
    search = qdrant.search;
    upsertBatch = qdrant.upsertBatch;

    constructor() {
      qdrant.instances.push(this);
    }
  },
}));

function adapter() {
  return new QdrantVectorStoreAdapter({
    url: 'http://qdrant:6333',
    collectionName: 'postmill_rag',
    dimension: 3,
  });
}

describe('QdrantVectorStoreAdapter initialization cache', () => {
  beforeEach(() => {
    qdrant.instances.length = 0;
    qdrant.initialize.mockReset();
    qdrant.healthCheck.mockReset();
    qdrant.search.mockReset();
    qdrant.upsertBatch.mockReset();
    qdrant.initialize.mockResolvedValue(undefined);
    qdrant.healthCheck.mockResolvedValue(true);
    qdrant.search.mockResolvedValue([]);
    qdrant.upsertBatch.mockResolvedValue(undefined);
  });

  it('does not cache a client whose initialize() failed, so a later probe can recover', async () => {
    qdrant.initialize.mockRejectedValueOnce(new Error('collection create failed'));

    const store = adapter();
    await expect(store.probe()).resolves.toBe(false);
    expect(qdrant.instances).toHaveLength(1);
    expect(qdrant.healthCheck).not.toHaveBeenCalled();

    // The store recovers: the next probe must build and initialize a fresh
    // wrapper instead of reusing the half-initialized one.
    await expect(store.probe()).resolves.toBe(true);
    expect(qdrant.instances).toHaveLength(2);
    expect(qdrant.initialize).toHaveBeenCalledTimes(2);
    expect(qdrant.healthCheck).toHaveBeenCalledTimes(1);
  });

  it('retries initialization from the next upsert after a failed probe', async () => {
    qdrant.initialize.mockRejectedValueOnce(new Error('connection refused'));

    const store = adapter();
    const point = {
      id: 'chunk-1',
      vector: [0.1, 0.2, 0.3],
      text: 'Fact',
      sourceType: 'post',
      sourceId: 'post-1',
    };
    await expect(store.upsertBatch('org-1', [point])).rejects.toThrow('connection refused');

    await store.upsertBatch('org-1', [point]);
    expect(qdrant.instances).toHaveLength(2);
    expect(qdrant.upsertBatch).toHaveBeenCalledTimes(1);
  });

  it('reuses a successfully initialized client across calls', async () => {
    const store = adapter();
    await expect(store.probe()).resolves.toBe(true);
    await expect(store.probe()).resolves.toBe(true);

    expect(qdrant.instances).toHaveLength(1);
    expect(qdrant.initialize).toHaveBeenCalledTimes(1);
    expect(qdrant.healthCheck).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight initialization across concurrent calls', async () => {
    let resolveInitialize!: () => void;
    qdrant.initialize.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveInitialize = resolve;
      }),
    );

    const store = adapter();
    const first = store.probe();
    const second = store.probe();
    await vi.waitFor(() => expect(qdrant.initialize).toHaveBeenCalledTimes(1));

    resolveInitialize();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(qdrant.instances).toHaveLength(1);
    expect(qdrant.initialize).toHaveBeenCalledTimes(1);
  });
});
