import { afterAll, describe, expect, it } from 'vitest';
import { QdrantVectorStoreAdapter } from './qdrant.adapter';

// Runs against a real Qdrant only when QDRANT_TEST_URL is set (the repo's
// integration config otherwise starts Postgres only). Point ids are validated by
// Qdrant itself, which rejects cuids — the bug this spec covers.
const baseUrl = process.env.QDRANT_TEST_URL?.replace(/\/+$/, '');
const collection = `postmill_rag_test_${process.pid}`;
const cuid = 'clx8k2f0b0000z0rm7p3n9v2w';

describe.skipIf(!baseUrl)('QdrantVectorStoreAdapter (real Qdrant)', () => {
  afterAll(async () => {
    if (!baseUrl) return;
    await fetch(`${baseUrl}/collections/${collection}`, { method: 'DELETE' }).catch(() => undefined);
  });

  it('writes UUID point ids and keeps the cuid in the payload', async () => {
    const adapter = new QdrantVectorStoreAdapter({
      url: baseUrl!,
      collectionName: collection,
      dimension: 3,
    });

    await adapter.upsertBatch('org-1', [
      {
        id: cuid,
        vector: [0.1, 0.2, 0.3],
        text: 'Fact',
        sourceType: 'text',
        sourceId: 'source-1',
        brandProfileId: 'brand-1',
      },
    ]);

    const scroll = await fetch(
      `${baseUrl}/collections/${collection}/points/scroll`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 10, with_payload: true, with_vector: false }),
      },
    );
    expect(scroll.ok).toBe(true);
    const body: any = await scroll.json();
    expect(body.result.points).toHaveLength(1);

    const [point] = body.result.points;
    expect(point.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(point.payload).toMatchObject({
      organizationId: 'org-1',
      chunkId: cuid,
      text: 'Fact',
      sourceType: 'text',
      sourceId: 'source-1',
      brandProfileId: 'brand-1',
    });

    // The UUID is directly addressable, so lookups/deletes by point id work.
    const byId = await fetch(
      `${baseUrl}/collections/${collection}/points/${point.id}`,
    );
    expect(byId.ok).toBe(true);
    const byIdBody: any = await byId.json();
    expect(byIdBody.result.payload.chunkId).toBe(cuid);
  });
});
