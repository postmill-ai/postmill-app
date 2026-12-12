import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PineconeVectorStoreAdapter } from './pinecone.adapter';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({ safeFetch: fetchMock }));

const adapter = () => new PineconeVectorStoreAdapter({
  apiKey: 'secret',
  host: 'https://index.example.test',
  dimension: 3,
});

describe('PineconeVectorStoreAdapter Brand Kit metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ matches: [] }) });
  });

  it('applies the brand as a native metadata filter', async () => {
    await adapter().search('org-1', [0.1, 0.2, 0.3], 2, { brandProfileId: 'brand-1' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(fetchMock.mock.calls[0][0]).toBe('https://index.example.test/query');
    expect(body.topK).toBe(2);
    expect(body.filter).toEqual({
      organizationId: { $eq: 'org-1' },
      brandProfileId: { $eq: 'brand-1' },
    });
  });

  it('stores the brand on every upserted vector', async () => {
    await adapter().upsertBatch('org-1', [{
      id: 'chunk-1', vector: [0.1, 0.2, 0.3], text: 'Fact', sourceType: 'text', sourceId: 'source-1', brandProfileId: 'brand-1',
    }]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.vectors[0].metadata).toMatchObject({
      organizationId: 'org-1', sourceId: 'source-1', brandProfileId: 'brand-1',
    });
  });

  it('omits the brand metadata key for unbranded vectors', async () => {
    await adapter().upsertBatch('org-1', [{
      id: 'chunk-2', vector: [0.1, 0.2, 0.3], text: 'Org fact', sourceType: 'post', sourceId: 'post-1',
    }]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.vectors[0].metadata).toEqual({
      organizationId: 'org-1', text: 'Org fact', sourceType: 'post', sourceId: 'post-1',
    });
    expect(body.vectors[0].metadata).not.toHaveProperty('brandProfileId');
  });

  it('deletes replaced point ids without touching the new generation', async () => {
    await adapter().removePoints(['old-1', 'old-2']);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(fetchMock.mock.calls[0][0]).toBe('https://index.example.test/vectors/delete');
    expect(body).toEqual({ ids: ['old-1', 'old-2'] });
  });

  it('stores the submission version on every upserted vector', async () => {
    await adapter().upsertBatch('org-1', [{
      id: 'chunk-1', vector: [0.1, 0.2, 0.3], text: 'Fact', sourceType: 'text', sourceId: 'source-1', indexVersion: 3,
    }]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.vectors[0].metadata.indexVersion).toBe(3);
  });

  it('prunes points below a version by metadata filter', async () => {
    await adapter().removeSource('org-1', 'text', 'source-1', { below: 2n });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(fetchMock.mock.calls[0][0]).toBe('https://index.example.test/vectors/delete');
    expect(body).toEqual({
      filter: {
        organizationId: { $eq: 'org-1' },
        sourceType: { $eq: 'text' },
        sourceId: { $eq: 'source-1' },
        $or: [
          { indexVersion: { $lt: 2 } },
          { indexVersion: { $exists: false } },
        ],
      },
    });
  });

  it('propagates delete failures so the removal job can retry', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      text: async () => 'unavailable',
    });
    await expect(adapter().removeSource('org-1', 'text', 'source-1')).rejects.toThrow(
      'Pinecone /vectors/delete failed (503)',
    );
  });
});
