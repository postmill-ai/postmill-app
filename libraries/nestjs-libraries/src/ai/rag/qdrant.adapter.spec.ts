import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validate as isUuid } from 'uuid';

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  upsertBatch: vi.fn(),
  search: vi.fn(),
  healthCheck: vi.fn(),
}));

vi.mock('@reaatech/hybrid-rag-qdrant', () => ({
  QdrantClientWrapper: class {
    initialize = mocks.initialize;
    upsertBatch = mocks.upsertBatch;
    search = mocks.search;
    healthCheck = mocks.healthCheck;
  },
}));

import { QdrantVectorStoreAdapter } from './qdrant.adapter';

const CUID = 'clx8k2f0b0000z0rm7p3n9v2w';
const UUID_V5 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const adapter = () =>
  new QdrantVectorStoreAdapter({
    url: 'http://qdrant.example.test',
    apiKey: 'secret',
    collectionName: 'postmill_rag',
    dimension: 3,
  });

describe('QdrantVectorStoreAdapter point ids', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.upsertBatch.mockResolvedValue(undefined);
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

    const points = mocks.upsertBatch.mock.calls[0][0];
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

    const [first, second] = mocks.upsertBatch.mock.calls;
    expect(first[0][0].id).toBe(second[0][0].id);
  });

  it('derives distinct ids for distinct chunks', async () => {
    await adapter().upsertBatch('org-1', [
      { id: `${CUID}a`, vector: [0.1], text: 'One', sourceType: 'text', sourceId: 'source-1' },
      { id: `${CUID}b`, vector: [0.2], text: 'Two', sourceType: 'text', sourceId: 'source-1' },
    ]);

    const points = mocks.upsertBatch.mock.calls[0][0];
    expect(points[0].id).not.toBe(points[1].id);
    expect(points[0].payload.chunkId).toBe(`${CUID}a`);
    expect(points[1].payload.chunkId).toBe(`${CUID}b`);
  });

  it('passes an already-UUID point id through unchanged', async () => {
    const uuid = '6cf1a5b8-2f4c-5e7d-9a0b-1c2d3e4f5a6b';
    await adapter().upsertBatch('org-1', [
      { id: uuid, vector: [0.1], text: 'One', sourceType: 'text', sourceId: 'source-1' },
    ]);

    const points = mocks.upsertBatch.mock.calls[0][0];
    expect(points[0].id).toBe(uuid);
    expect(points[0].payload.chunkId).toBe(uuid);
  });
});
