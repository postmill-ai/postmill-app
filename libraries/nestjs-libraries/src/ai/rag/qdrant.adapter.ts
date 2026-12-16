import { Injectable } from '@nestjs/common';
import { validate as isUuid, v5 as uuidv5 } from 'uuid';
import {
  VectorStoreAdapter,
  RagHit,
  VectorSourceVersionFilter,
  VectorStorePoint,
} from './vector-store.adapter';

// Qdrant accepts only unsigned integers or UUID strings as point ids, while
// AIContentIndex.id (the id callers hand us) is a cuid. Derive a stable UUIDv5
// from the chunk id instead; the original cuid stays in the payload's chunkId.
const QDRANT_POINT_NAME_PREFIX = 'https://postmill.ai/rag/chunk/';

interface QdrantConfig {
  url: string;
  apiKey?: string;
  collectionName: string;
  dimension: number;
  distance?: 'Cosine' | 'Euclid' | 'Dot';
}

@Injectable()
export class QdrantVectorStoreAdapter implements VectorStoreAdapter {
  readonly type = 'qdrant' as const;
  private _client: any = null;
  private _clientPromise: Promise<any> | null = null;

  constructor(private _cfg: QdrantConfig) {}

  private async _getClient(): Promise<any> {
    if (this._client) return this._client;
    // Cache only a successfully initialized wrapper. A rejected initialize()
    // leaves the wrapper's internal init promise rejected forever, so reusing it
    // would make every later call fail even after the store recovers. Concurrent
    // callers share the one in-flight attempt, and a failure clears it so the
    // next call starts a fresh wrapper.
    if (!this._clientPromise) {
      this._clientPromise = (async () => {
        const { QdrantClientWrapper } = await import('@reaatech/hybrid-rag-qdrant');
        const client = new QdrantClientWrapper({
          url: this._cfg.url,
          apiKey: this._cfg.apiKey,
          collectionName: this._cfg.collectionName,
          vectorSize: this._cfg.dimension,
          distance: this._cfg.distance || 'Cosine',
        });
        await client.initialize();
        return client;
      })().then(
        (client) => {
          this._client = client;
          this._clientPromise = null;
          return client;
        },
        (err) => {
          this._clientPromise = null;
          throw err;
        },
      );
    }
    return this._clientPromise;
  }

  async probe(): Promise<boolean> {
    try {
      const client = await this._getClient();
      return await client.healthCheck();
    } catch {
      return false;
    }
  }

  async search(organizationId: string, vector: number[], limit: number, filter?: Record<string, any>): Promise<RagHit[]> {
    const client = await this._getClient();
    const results: any[] = await client.search({
      vector,
      topK: limit,
      filter: { organizationId, ...filter },
    });
    return (results || [])
      .filter((r: any) => r?.metadata?.organizationId === organizationId)
      .map((r: any) => ({
        // The client maps `content` to `payload.content ?? ""`; Postmill writes the chunk
        // to `payload.text`, so content is always defined (and usually empty). Prefer the
        // stored text and only fall back to content, never `??` on the always-defined field.
        text: String(r?.metadata?.text || r?.text || r?.content || ''),
        sourceType: String(r?.metadata?.sourceType ?? ''),
        sourceId: String(r?.metadata?.sourceId ?? ''),
        score: typeof r?.score === 'number' ? r.score : 0,
      }));
  }

  private _pointId(id: string): string {
    // Already-valid UUIDs (e.g. from a caller that derives its own stable point
    // ids) pass through unchanged; only non-UUID chunk ids need derivation.
    return isUuid(id) ? id : uuidv5(`${QDRANT_POINT_NAME_PREFIX}${id}`, uuidv5.URL);
  }

  async upsertBatch(
    organizationId: string,
    points: VectorStorePoint[],
  ): Promise<void> {
    if (points.length === 0) return;
    const client = await this._getClient();
    await client.upsertBatch(
      points.map((p) => ({
        id: this._pointId(p.id),
        vector: p.vector,
        payload: {
          organizationId,
          chunkId: p.id,
          text: p.text,
          sourceType: p.sourceType,
          sourceId: p.sourceId,
          brandProfileId: p.brandProfileId ?? null,
          indexVersion: p.indexVersion ?? null,
        },
      })),
    );
  }

  async hasSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    const client = await this._getClient();
    const result = await (client as any).client.scroll(this._cfg.collectionName, {
      filter: {
        must: [
          { key: 'organizationId', match: { value: organizationId } },
          { key: 'sourceType', match: { value: sourceType } },
          { key: 'sourceId', match: { value: sourceId } },
        ],
      },
      limit: 1,
      with_payload: false,
      with_vector: false,
    });
    return (result?.points?.length ?? 0) > 0;
  }

  async removeSource(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    versionFilter?: VectorSourceVersionFilter,
  ): Promise<void> {
    const client = await this._getClient();
    const filter: Record<string, any> = {
      must: [
        { key: 'organizationId', match: { value: organizationId } },
        { key: 'sourceType', match: { value: sourceType } },
        { key: 'sourceId', match: { value: sourceId } },
      ],
    };
    if (versionFilter) {
      filter.should = [
        {
          key: 'indexVersion',
          range: versionFilter.below !== undefined
            ? { lt: Number(versionFilter.below) }
            : { lte: Number(versionFilter.atOrBelow) },
        },
        // Points written before versioning existed have no indexVersion.
        { is_empty: { key: 'indexVersion' } },
      ];
    }
    await (client as any).client.delete(this._cfg.collectionName, { filter });
  }

  async hasSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    const client = await this._getClient();
    const result = await (client as any).client.scroll(this._cfg.collectionName, {
      filter: {
        must: [
          { key: 'organizationId', match: { value: organizationId } },
          { key: 'sourceType', match: { value: sourceType } },
          { key: 'sourceId', match: { value: sourceId } },
        ],
      },
      limit: 1,
      with_payload: false,
      with_vector: false,
    });
    return (result?.points?.length ?? 0) > 0;
  }
}
