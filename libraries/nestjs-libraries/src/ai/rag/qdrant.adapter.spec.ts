import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validate as isUuid } from 'uuid';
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

const CUID = 'clx8k2f0b0000z0rm7p3n9v2w';
const UUID_V5 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('QdrantVectorStoreAdapter point ids', () => {
  beforeEach(() => {
    qdrant.instances.length = 0;
    qdrant.initialize.mockReset();
    qdrant.healthCheck.mockReset();
    qdrant.search.mockReset();
    qdrant.upsertBatch.mockReset();
    qdrant.initialize.mockResolvedValue(undefined);
    qdrant.upsertBatch.mockResolvedValue(undefined);
  });

  it('maps a cuid chunk id to a UUID v5 point id and keeps the cuid in the payload', async () => {
    await adapter().upsertBatch('org-1', [
      {
        id: CUID,
        vector: [0.1, 0.2, 0.3],
        text: 'Fact',
        sourceType: 'text',
        sourceId: 'source-1',
        brandProfileId: 'brand-1',
      },
    ]);

    const points = qdrant.upsertBatch.mock.calls[0][0];
    expect(points).toHaveLength(1);
    expect(points[0].id).toMatch(UUID_V5);
    expect(isUuid(points[0].id)).toBe(true);
    expect(points[0].id).not.toBe(CUID);
    expect(points[0].payload).toMatchObject({
      organizationId: 'org-1',
      chunkId: CUID,
      text: 'Fact',
      sourceType: 'text',
      sourceId: 'source-1',
      brandProfileId: 'brand-1',
    });
  });

  it('derives stable ids so retries overwrite the same points', async () => {
    const point = {
      id: CUID,
      vector: [0.1, 0.2, 0.3],
      text: 'Fact',
      sourceType: 'text',
      sourceId: 'source-1',
    };

    await adapter().upsertBatch('org-1', [point]);
    await adapter().upsertBatch('org-1', [point]);

    const [first, second] = qdrant.upsertBatch.mock.calls;
    expect(first[0][0].id).toBe(second[0][0].id);
  });

  it('derives distinct ids for distinct chunks', async () => {
    await adapter().upsertBatch('org-1', [
      { id: `${CUID}a`, vector: [0.1], text: 'One', sourceType: 'text', sourceId: 'source-1' },
      { id: `${CUID}b`, vector: [0.2], text: 'Two', sourceType: 'text', sourceId: 'source-1' },
    ]);

    const points = qdrant.upsertBatch.mock.calls[0][0];
    expect(points[0].id).not.toBe(points[1].id);
    expect(points[0].payload.chunkId).toBe(`${CUID}a`);
    expect(points[1].payload.chunkId).toBe(`${CUID}b`);
  });

  it('passes an already-UUID point id through unchanged', async () => {
    const uuid = '6cf1a5b8-2f4c-5e7d-9a0b-1c2d3e4f5a6b';
    await adapter().upsertBatch('org-1', [
      { id: uuid, vector: [0.1], text: 'One', sourceType: 'text', sourceId: 'source-1' },
    ]);

    const points = qdrant.upsertBatch.mock.calls[0][0];
    expect(points[0].id).toBe(uuid);
    expect(points[0].payload.chunkId).toBe(uuid);
  });
});
