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

  it('reads payload.text when the client reports an empty content field', async () => {
    // Mirrors @reaatech/hybrid-rag-qdrant: `content` is `payload.content ?? ""`, while
    // Postmill stores the chunk in `payload.text`, so content is always an empty string.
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
