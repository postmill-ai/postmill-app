import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const adapter = () =>
  new QdrantVectorStoreAdapter({
    url: 'http://qdrant.example.test',
    apiKey: 'secret',
    collectionName: 'postmill_rag',
    dimension: 3,
  });

describe('QdrantVectorStoreAdapter search hit text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
  });

  it('reads payload.text from the 2.0 decoded content and metadata fields', async () => {
    // @reaatech/hybrid-rag-qdrant@2.0 decodes `content` from payload.text and merges
    // top-level payload fields (including chunkId and text) into metadata.
    mocks.search.mockResolvedValue([
      {
        chunkId: '6cf1a5b8-2f4c-5e7d-9a0b-1c2d3e4f5a6b',
        documentId: '',
        content: 'chunk',
        score: 0.9,
        source: 'vector',
        metadata: {
          organizationId: 'org-1',
          chunkId: 'clx8k2f0b0000z0rm7p3n9v2w',
          text: 'chunk',
          sourceType: 'post',
          sourceId: 'p1',
        },
      },
    ]);

    const hits = await adapter().search('org-1', [0.1, 0.2, 0.3], 5);

    expect(hits).toEqual([
      { text: 'chunk', sourceType: 'post', sourceId: 'p1', score: 0.9 },
    ]);
  });

  it('reads payload.text when the client reports an empty content field', async () => {
    // Defensive path for the 0.1.x shape (`content` was `payload.content ?? ""`).
    mocks.search.mockResolvedValue([
      {
        content: '',
        score: 0.9,
        metadata: { organizationId: 'org-1', text: 'chunk', sourceType: 'post', sourceId: 'p1' },
      },
    ]);

    const hits = await adapter().search('org-1', [0.1, 0.2, 0.3], 5);

    expect(hits).toEqual([
      { text: 'chunk', sourceType: 'post', sourceId: 'p1', score: 0.9 },
    ]);
  });

  it('reads a payload returned without a content field', async () => {
    mocks.search.mockResolvedValue([
      {
        score: 0.8,
        metadata: { organizationId: 'org-1', text: 'raw chunk', sourceType: 'text', sourceId: 's1' },
      },
    ]);

    const hits = await adapter().search('org-1', [0.1, 0.2, 0.3], 5);

    expect(hits[0].text).toBe('raw chunk');
  });

  it('falls back to content when the payload has no text', async () => {
    mocks.search.mockResolvedValue([
      {
        content: 'legacy chunk',
        score: 0.7,
        metadata: { organizationId: 'org-1', sourceType: 'post', sourceId: 'p2' },
      },
    ]);

    const hits = await adapter().search('org-1', [0.1, 0.2, 0.3], 5);

    expect(hits[0].text).toBe('legacy chunk');
  });

  it('still drops hits whose payload org does not match', async () => {
    mocks.search.mockResolvedValue([
      { content: '', score: 0.99, metadata: { organizationId: 'other-org', text: 'leaked' } },
    ]);

    const hits = await adapter().search('org-1', [0.1, 0.2, 0.3], 5);

    expect(hits).toEqual([]);
  });
});
