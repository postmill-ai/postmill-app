import { Injectable } from '@nestjs/common';
import { validate as isUuid, v5 as uuidv5 } from 'uuid';
import { VectorStoreAdapter, RagHit, VectorStorePoint } from './vector-store.adapter';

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

  constructor(private _cfg: QdrantConfig) {}

  private async _getClient(): Promise<any> {
    if (this._client) return this._client;
    const { QdrantClientWrapper } = await import('@reaatech/hybrid-rag-qdrant');
    this._client = new QdrantClientWrapper({
      url: this._cfg.url,
      apiKey: this._cfg.apiKey,
      collectionName: this._cfg.collectionName,
      vectorSize: this._cfg.dimension,
      distance: this._cfg.distance || 'Cosine',
    });
    await this._client.initialize();
    return this._client;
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
        text: String(r?.content ?? r?.metadata?.text ?? ''),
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
        },
      })),
    );
  }

  async removeSource(_organizationId: string, _sourceType: string, _sourceId: string): Promise<void> {
    // Qdrant handles deletion via the parent deleteContentIndexEntries flow
  }
}
