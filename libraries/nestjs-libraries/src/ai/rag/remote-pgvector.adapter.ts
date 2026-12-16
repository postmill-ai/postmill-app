import { escapeIdentifier } from 'pg';
import {
  VectorStoreAdapter,
  RagHit,
  VectorSourceVersionFilter,
  VectorStorePoint,
} from './vector-store.adapter';

interface RemotePgConfig {
  connectionString: string;
  table?: string;
  dimension: number;
}

const formatVector = (arr: number[]): string => '[' + arr.join(',') + ']';

// Self-contained vector store on an EXTERNAL Postgres + pgvector, addressed by a
// connection string. Owns its own `pg` Pool (lazy-imported as `any`, like the
// Qdrant SDK) so it never touches the app's Prisma connection. The table holds
// both the chunk text and the embedding (the local AIContentIndex chunk rows are
// still written by RagService for BM25 fusion, exactly like the Qdrant path).
export class RemotePgVectorStoreAdapter implements VectorStoreAdapter {
  readonly type = 'pgvector-remote' as const;
  private _pool: any = null;
  private _ensured = false;
  private readonly _table: string;
  private readonly _dimension: number;

  constructor(cfg: RemotePgConfig) {
    this._connectionString = cfg.connectionString;
    if (!Number.isInteger(cfg.dimension) || cfg.dimension <= 0) {
      throw new Error('Invalid pgvector dimension');
    }
    this._dimension = cfg.dimension;
    // Table name must be a plain SQL identifier — reject (not strip) anything else
    // so a misconfigured name fails loudly instead of silently aliasing a table.
    const t = cfg.table || 'postmill_rag';
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(t)) {
      throw new Error('Invalid pgvector table name');
    }
    this._table = t;
  }

  private _connectionString: string;

  private async _getPool(): Promise<any> {
    if (this._pool) return this._pool;
    const pg: any = await import('pg');
    const Pool = pg.Pool || pg.default?.Pool;
    this._pool = new Pool({ connectionString: this._connectionString, max: 4 });
    return this._pool;
  }

  // Quoted via pg's escapeIdentifier (statically imported — it's a pure string
  // helper; only the Pool stays lazy). Constructor validation already restricts
  // the name to a plain identifier; this is defense in depth.
  private _ident(name: string): string {
    return escapeIdentifier(name);
  }

  private async _ensureTable(): Promise<void> {
    if (this._ensured) return;
    const pool = await this._getPool();
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    const table = this._ident(this._table);
    // Re-validated into a local at the use site: the numeric coercion + integer
    // guard is a taint barrier static analysis can see (the constructor check on
    // the instance field is not tracked across methods).
    const dimension = Math.trunc(Number(this._dimension));
    if (!Number.isInteger(dimension) || dimension <= 0) {
      throw new Error('Invalid pgvector dimension');
    }
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${table} (
         "id" text PRIMARY KEY,
         "organizationId" text NOT NULL,
         "sourceType" text NOT NULL,
         "sourceId" text NOT NULL,
         "brandProfileId" text,
         "indexVersion" bigint,
         "text" text,
         "embedding" vector(${dimension}) NOT NULL
       )`
    );
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "brandProfileId" text`);
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS "indexVersion" bigint`);
    await pool.query(
      `CREATE INDEX IF NOT EXISTS ${this._ident(`${this._table}_brand_idx`)} ON ${table} ("organizationId", "brandProfileId")`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS ${this._ident(`${this._table}_hnsw_idx`)} ON ${table}
       USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 200)`
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS ${this._ident(`${this._table}_org_idx`)} ON ${table} ("organizationId")`
    );
    this._ensured = true;
  }

  async probe(): Promise<boolean> {
    try {
      await this._ensureTable();
      return true;
    } catch {
      return false;
    }
  }

  async search(
    organizationId: string,
    vector: number[],
    limit: number,
    filter?: Record<string, any>
  ): Promise<RagHit[]> {
    await this._ensureTable();
    const pool = await this._getPool();
    const brandProfileId = filter?.brandProfileId;
    const res = await pool.query(
      `SELECT "text", "sourceType", "sourceId",
              (1 - ("embedding" <=> $1::vector)) AS score
       FROM ${this._ident(this._table)}
       WHERE "organizationId" = $2
         ${brandProfileId ? 'AND "brandProfileId" = $4' : ''}
       ORDER BY "embedding" <=> $1::vector
       LIMIT $3`,
      [formatVector(vector), organizationId, limit, ...(brandProfileId ? [brandProfileId] : [])]
    );
    return (res.rows || []).map((r: any) => ({
      text: String(r.text ?? ''),
      sourceType: String(r.sourceType ?? ''),
      sourceId: String(r.sourceId ?? ''),
      score: typeof r.score === 'number' ? r.score : Number(r.score) || 0,
    }));
  }

  async upsertBatch(
    organizationId: string,
    points: VectorStorePoint[]
  ): Promise<void> {
    if (points.length === 0) return;
    await this._ensureTable();
    const pool = await this._getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const p of points) {
        await client.query(
          `INSERT INTO ${this._ident(this._table)}
             ("id", "organizationId", "sourceType", "sourceId", "brandProfileId", "indexVersion", "text", "embedding")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)
           ON CONFLICT ("id") DO UPDATE SET
             "organizationId" = EXCLUDED."organizationId",
             "sourceType" = EXCLUDED."sourceType",
             "sourceId" = EXCLUDED."sourceId",
             "brandProfileId" = EXCLUDED."brandProfileId",
             "indexVersion" = EXCLUDED."indexVersion",
             "text" = EXCLUDED."text",
             "embedding" = EXCLUDED."embedding"`,
          [
            p.id,
            organizationId,
            p.sourceType,
            p.sourceId,
            p.brandProfileId ?? null,
            p.indexVersion ?? null,
            p.text,
            formatVector(p.vector),
          ]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async removeSource(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    versionFilter?: VectorSourceVersionFilter,
  ): Promise<void> {
    await this._ensureTable();
    const pool = await this._getPool();
    if (!versionFilter) {
      await pool.query(
        `DELETE FROM ${this._ident(this._table)}
         WHERE "organizationId" = $1 AND "sourceType" = $2 AND "sourceId" = $3`,
        [organizationId, sourceType, sourceId]
      );
      return;
    }
    const operator = versionFilter.below !== undefined ? '<' : '<=';
    const version = (versionFilter.below ?? versionFilter.atOrBelow)!.toString();
    await pool.query(
      `DELETE FROM ${this._ident(this._table)}
       WHERE "organizationId" = $1 AND "sourceType" = $2 AND "sourceId" = $3
         AND ("indexVersion" IS NULL OR "indexVersion" ${operator} $4::bigint)`,
      [organizationId, sourceType, sourceId, version]
    );
  }

  async hasSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    await this._ensureTable();
    const pool = await this._getPool();
    const res = await pool.query(
      `SELECT 1 FROM ${this._ident(this._table)}
       WHERE "organizationId" = $1 AND "sourceType" = $2 AND "sourceId" = $3
       LIMIT 1`,
      [organizationId, sourceType, sourceId]
    );
    return (res.rowCount ?? res.rows?.length ?? 0) > 0;
  }

  async close(): Promise<void> {
    if (this._pool) {
      try {
        await this._pool.end();
      } catch {
        // ignore pool teardown failure
      }
      this._pool = null;
      this._ensured = false;
    }
  }
}
