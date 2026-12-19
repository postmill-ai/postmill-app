import { afterAll, describe, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import { QdrantVectorStoreAdapter } from './qdrant.adapter';

// Runs against a real Qdrant only when QDRANT_TEST_URL is set (the repo's
// integration config otherwise starts Postgres only). Point ids are validated by
// Qdrant itself, which rejects cuids — the bug this spec covers.
const baseUrl = process.env.QDRANT_TEST_URL?.replace(/\/+$/, '');
const collection = `postmill_rag_test_${process.pid}`;
const legacyCollection = `postmill_rag_legacy_${process.pid}`;
const cuid = 'clx8k2f0b0000z0rm7p3n9v2w';
const legacyPointId = uuidv5(`https://postmill.ai/rag/chunk/${cuid}`, uuidv5.URL);

describe.skipIf(!baseUrl)('QdrantVectorStoreAdapter (real Qdrant)', () => {
  afterAll(async () => {
    if (!baseUrl) return;
    await fetch(`${baseUrl}/collections/${collection}`, { method: 'DELETE' }).catch(() => undefined);
    await fetch(`${baseUrl}/collections/${legacyCollection}`, { method: 'DELETE' }).catch(() => undefined);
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

    // 2.0.1 payload decoding preserves content and the chunkId payload field.
    const { QdrantClientWrapper } = await import('@reaatech/hybrid-rag-qdrant');
    const wrapper = new QdrantClientWrapper({
      url: baseUrl!,
      collectionName: collection,
      vectorSize: 3,
    });
    await wrapper.initialize();
    const hits = await wrapper.search({
      vector: [0.1, 0.2, 0.3],
      topK: 5,
      filter: { organizationId: 'org-1' },
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].content).toBe('Fact');
    expect(hits[0].metadata).toMatchObject({
      organizationId: 'org-1',
      chunkId: cuid,
      text: 'Fact',
      sourceType: 'text',
      sourceId: 'source-1',
    });
  });

  it('finds, updates in place, and deletes a point written by the 0.1.0 adapter', async () => {
    const created = await fetch(`${baseUrl}/collections/${legacyCollection}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vectors: { size: 3, distance: 'Cosine' } }),
    });
    expect(created.ok).toBe(true);

    // Mirrors the exact UUIDv5 point id and payload written by Postmill's adapter
    // with @reaatech/hybrid-rag-qdrant@0.1.0 (which had no id remapping of its own).
    const seeded = await fetch(
      `${baseUrl}/collections/${legacyCollection}/points?wait=true`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          points: [
            {
              id: legacyPointId,
              vector: [0.1, 0.2, 0.3],
              payload: {
                organizationId: 'org-1',
                chunkId: cuid,
                text: 'Legacy fact',
                sourceType: 'text',
                sourceId: 'legacy-source',
                brandProfileId: 'brand-1',
                indexVersion: 1,
              },
            },
          ],
        }),
      },
    );
    expect(seeded.ok).toBe(true);

    const adapter = new QdrantVectorStoreAdapter({
      url: baseUrl!,
      collectionName: legacyCollection,
      dimension: 3,
    });

    const before = await adapter.search('org-1', [0.1, 0.2, 0.3], 5);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      text: 'Legacy fact',
      sourceType: 'text',
      sourceId: 'legacy-source',
    });
    expect(await adapter.hasSourceVectors('org-1', 'text', 'legacy-source')).toBe(true);

    await adapter.upsertBatch('org-1', [
      {
        id: cuid,
        vector: [0.3, 0.2, 0.1],
        text: 'Updated fact',
        sourceType: 'text',
        sourceId: 'legacy-source',
        brandProfileId: 'brand-1',
        indexVersion: 2,
      },
    ]);

    const scroll = await fetch(
      `${baseUrl}/collections/${legacyCollection}/points/scroll`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 10, with_payload: true, with_vector: false }),
      },
    );
    expect(scroll.ok).toBe(true);
    const scrollBody: any = await scroll.json();
    expect(scrollBody.result.points).toHaveLength(1);
    expect(scrollBody.result.points[0].id).toBe(legacyPointId);
    expect(scrollBody.result.points[0].payload).toMatchObject({
      chunkId: cuid,
      text: 'Updated fact',
      indexVersion: 2,
    });

    const after = await adapter.search('org-1', [0.1, 0.2, 0.3], 5);
    expect(after).toHaveLength(1);
    expect(after[0].text).toBe('Updated fact');

    // Delete by the point id itself; the upgraded wrapper left the UUID unchanged.
    const deleted = await fetch(
      `${baseUrl}/collections/${legacyCollection}/points/delete?wait=true`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ points: [legacyPointId] }),
      },
    );
    expect(deleted.ok).toBe(true);
    expect(await adapter.search('org-1', [0.1, 0.2, 0.3], 5)).toEqual([]);
    expect(await adapter.hasSourceVectors('org-1', 'text', 'legacy-source')).toBe(false);
  });
});
