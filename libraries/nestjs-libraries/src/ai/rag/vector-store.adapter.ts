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
}

export interface VectorStoreAdapter {
  readonly type: 'pgvector' | 'qdrant' | 'pinecone' | 'pgvector-remote';
  probe(): Promise<boolean>;
  search(organizationId: string, vector: number[], limit: number, filter?: Record<string, any>): Promise<RagHit[]>;
  upsertBatch(organizationId: string, points: VectorStorePoint[]): Promise<void>;
  // Removes an explicit set of point ids. Optional: used to prune the previous
  // generation after a source is re-indexed without deleting the new batch.
  removePoints?(ids: string[]): Promise<void>;
  removeSource(organizationId: string, sourceType: string, sourceId: string): Promise<void>;
  // Optional teardown for adapters that own a connection pool (remote pgvector).
  close?(): Promise<void>;
}
