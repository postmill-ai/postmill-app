export interface RagHit {
  text: string;
  sourceType: string;
  sourceId: string;
  score: number;
}

export interface VectorStorePoint {
  id: string;
  vector: number[];
  text: string;
  sourceType: string;
  sourceId: string;
  brandProfileId?: string;
  // Submission version of the source generation this point belongs to. External
  // stores persist it in metadata so stale generations can be pruned by filter.
  indexVersion?: number;
}

// Range filter for pruning a source's points. Any filter also matches points
// written before versioning existed (missing `indexVersion`), so a re-index
// after the upgrade clears pre-deploy orphans too.
export interface VectorSourceVersionFilter {
  /** Delete points whose stored indexVersion is strictly below this value. */
  below?: bigint;
  /** Delete points whose stored indexVersion is at or below this value. */
  atOrBelow?: bigint;
}

export interface VectorStoreAdapter {
  readonly type: 'pgvector' | 'qdrant' | 'pinecone' | 'pgvector-remote';
  probe(): Promise<boolean>;
  search(organizationId: string, vector: number[], limit: number, filter?: Record<string, any>): Promise<RagHit[]>;
  upsertBatch(organizationId: string, points: VectorStorePoint[]): Promise<void>;
  // True when the source already has at least one vector in this store. The
  // backfill uses this to re-embed legacy sources that were indexed (and hashed)
  // before embeddings worked; it must not re-embed sources that are already
  // vectorized.
  hasSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean>;
  // Removes a source's points. With a version filter, only points older than the
  // given generation (plus unversioned legacy points) are removed; without one,
  // every point for the source is removed.
  removeSource(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    versionFilter?: VectorSourceVersionFilter,
  ): Promise<void>;
  // Optional teardown for adapters that own a connection pool (remote pgvector).
  close?(): Promise<void>;
}
