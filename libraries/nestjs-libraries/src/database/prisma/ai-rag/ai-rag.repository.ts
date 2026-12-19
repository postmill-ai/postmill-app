import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';

// Hard cap on chunks indexed for a single source. Chunks are already capped
// upstream in RagService._chunkText; this bounds the per-source insert loop so an
// oversized array can never drive unbounded DB writes inside one transaction.
const MAX_INDEX_CHUNKS = 5000;

interface RagRow {
  text: string;
  sourceType: string;
  sourceId: string;
  score: number;
}

/**
 * Repository for the RAG (retrieval-augmented generation) data layer.
 *
 * Per CLAUDE.md (Controller → Service → Repository), ALL Prisma access and raw
 * SQL for RAG lives here — the service (`RagService`) never issues raw SQL. This
 * includes the out-of-band `AIContentEmbedding` pgvector side table, which is
 * created/queried via raw SQL (§3.6) because it is not a Prisma model.
 *
 * `PrismaRepository.model` is the underlying PrismaService instance at runtime,
 * so it exposes both the typed `aIContentIndex` model and the raw
 * `$executeRawUnsafe` / `$queryRawUnsafe` / $transaction methods. Raw methods
 * are reached through a narrow cast since `model` is typed as a `Pick`.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * PARAMETERIZATION INVARIANT (3W):
 * Only integer-validated values may be directly interpolated into RAG SQL
 * (`vector(${dimension})`, `${terms.length}::float`). All other inputs must be
 * bound parameters ($1..$n). The runtime assertions in `ensurePgvectorTable`
 * and `textSearchTerms` enforce that interpolated values are positive integers.
 * ════════════════════════════════════════════════════════════════════════════
 */
@Injectable()
export class AiRagRepository {
  constructor(private _aiContentIndex: PrismaRepository<'aIContentIndex'>) {}

  // Raw client (PrismaService) for $executeRawUnsafe/$queryRawUnsafe/$transaction.
  private get _raw(): any {
    return this._aiContentIndex.model as any;
  }

  /**
   * Idempotently provisions the out-of-band pgvector side table + HNSW index for
   * the given embedding dimension. Throws if pgvector / DDL is unavailable so the
   * caller can fall back to text search.
   *
   * SAFETY: `dimension` is interpolated into DDL (`vector(${dimension})`) because
   * it cannot be a bound parameter. It MUST be validated as a positive integer
   * before reaching this method — assertions below enforce this at runtime.
   */
  async ensurePgvectorTable(dimension: number): Promise<void> {
    if (!Number.isInteger(dimension) || dimension <= 0) {
      throw new Error(`Invalid pgvector dimension: ${dimension} — must be a positive integer`);
    }
    await this._raw.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS vector`);

    await this._raw.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "AIContentEmbedding" (
          "contentIndexId" text PRIMARY KEY REFERENCES "AIContentIndex"(id) ON DELETE CASCADE,
          "organizationId" text NOT NULL,
          "embedding" vector(${dimension}) NOT NULL
        )
      `);

    await this._raw.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_ai_content_embedding_org ON "AIContentEmbedding"("organizationId")
      `);

    await this._raw.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS idx_ai_content_embedding_hnsw ON "AIContentEmbedding"
        USING hnsw (embedding vector_cosine_ops)
        WITH (m = 16, ef_construction = 200)
      `);
  }

  /**
   * Returns the contentHash of an existing chunk row for the source (or null).
   * Used by the content-hash skip-gate before re-indexing.
   */
  findContentHash(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<{ contentHash: string } | null> {
    return this._aiContentIndex.model.aIContentIndex.findFirst({
      where: { organizationId, sourceType, sourceId },
      select: { contentHash: true },
    }) as any;
  }

  /**
   * Allocates the next monotonically increasing submission version for a source.
   * Called before an index job is queued, so job order is submission order even
   * when workers process jobs concurrently (or out of order).
   */
  async allocateSourceVersion(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<bigint> {
    const row = await this._raw.aIRagSourceVersion.upsert({
      where: {
        organizationId_sourceType_sourceId: { organizationId, sourceType, sourceId },
      },
      create: { organizationId, sourceType, sourceId, version: BigInt(1) },
      update: { version: { increment: BigInt(1) } },
      select: { version: true },
    });
    return typeof row.version === 'bigint' ? row.version : BigInt(row.version);
  }

  /**
   * Reads the current submission version of a source without allocating a new
   * one. Used by unchanged-content reconciliation, which only prunes external
   * points from older generations and must not outrank a concurrent save.
   * Returns 0 when the source has never allocated a version.
   */
  async getCurrentSourceVersion(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<bigint> {
    const row = await this._raw.aIRagSourceVersion.findUnique({
      where: {
        organizationId_sourceType_sourceId: { organizationId, sourceType, sourceId },
      },
      select: { version: true },
    });
    if (!row?.version) return BigInt(0);
    return typeof row.version === 'bigint' ? row.version : BigInt(row.version);
  }

  /**
   * True when every given chunk row is still present for this org/source. A
   * replacement deletes the previous generation in the same transaction, so a
   * missing id means the job's local generation has been replaced or deleted.
   */
  async sourceRowsStillPresent(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    ids: string[],
  ): Promise<boolean> {
    if (ids.length === 0) return false;
    const rows = (await this._aiContentIndex.model.aIContentIndex.findMany({
      where: { organizationId, sourceType, sourceId, id: { in: ids } },
      select: { id: true },
    })) as Array<{ id: string }>;
    const present = new Set(rows.map((row) => row.id));
    return ids.every((id) => present.has(id));
  }

  /**
   * True when every chunk row for the source has a stored pgvector embedding.
   * Legacy sources indexed before embedding resolution was fixed carry a content
   * hash but no side-table rows; the backfill treats that as changed and
   * re-embeds them instead of skipping them forever. Partial generations count
   * as missing too, because vector search cannot find the unembedded chunks.
   */
  async sourceHasVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS "total",
              COUNT(e."contentIndexId")::int AS "embedded"
       FROM "AIContentIndex" ci
       LEFT JOIN "AIContentEmbedding" e ON e."contentIndexId" = ci.id
       WHERE ci."organizationId" = $1
         AND ci."sourceType" = $2
         AND ci."sourceId" = $3`,
      organizationId,
      sourceType,
      sourceId,
    )) as Array<{ total: number | bigint; embedded: number | bigint }>;
    const row = rows[0];
    if (!row) return false;
    const total = Number(row.total);
    const embedded = Number(row.embedded);
    return total > 0 && embedded === total;
  }

  /**
   * Clears the content hash of one index generation after its external store
   * write failed. The hash is the skip-gate marker, so leaving it on rows whose
   * vectors never reached the external store would make the next save or
   * backfill treat the source as indexed. Scoped to the generation's row ids:
   * a newer replacement (or a delete) that landed in the meantime is untouched.
   */
  async clearContentHash(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    rowIds: string[],
  ): Promise<void> {
    if (rowIds.length === 0) return;
    await this._aiContentIndex.model.aIContentIndex.updateMany({
      where: { organizationId, sourceType, sourceId, id: { in: rowIds } },
      data: { contentHash: '' },
    });
  }

  /**
   * Atomically replaces a source's chunk rows and (when pgvector is available)
   * upserts their embeddings on the SAME transaction client.
   *
   * Order preserved exactly: deleteMany → create N rows → raw embedding upserts
   * (skipping empty embeddings) — all inside a single `$transaction`. Returns
   * whether the batch was applied plus the created chunk rows so the caller can
   * perform the post-commit Qdrant upsert.
   *
   * Out-of-order protection: the transaction first locks the source's version row
   * (the same row allocateSourceVersion increments) and compares the job's
   * captured version. A job older than the newest submitted version is a no-op,
   * so a slow worker can never overwrite content committed by a newer job.
   */
  async replaceSourceChunks(params: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    contentHash: string;
    indexVersion: bigint | string;
    chunks: string[];
    embeddings: number[][];
    pgvectorAvailable: boolean;
    brandProfileId?: string;
    // Optional caller-supplied primary keys (one per chunk). The service derives
    // them from (org, source, version, chunk) so the external point ids and the
    // local chunk-row ids match, letting a job identify its own generation.
    rowIds?: string[];
    formatVector: (arr: number[]) => string;
  }): Promise<{
    applied: boolean;
    rows: Array<{ id: string; chunkIndex: number; chunk: string }>;
  }> {
    const {
      organizationId,
      sourceType,
      sourceId,
      contentHash,
      indexVersion,
      chunks,
      embeddings,
      pgvectorAvailable,
      brandProfileId,
      rowIds,
      formatVector,
    } = params;

    if (chunks.length > MAX_INDEX_CHUNKS) {
      throw new Error('Too many chunks for a single source');
    }

    return this._raw.$transaction(async (tx: any) => {
      // Materialize the version row before taking the lock. A job queued before
      // version capture existed has no row yet; without this insert the SELECT
      // below would find nothing to lock, and a submission made after the
      // upgrade could commit while the legacy replacement is still in flight.
      // The baseline row uses version 0, so a legacy job still applies when it
      // is the only work, while any post-upgrade allocation waits on (or wins
      // against) the same row.
      await tx.aIRagSourceVersion.createMany({
        data: [
          {
            organizationId,
            sourceType,
            sourceId,
            version: BigInt(0),
            updatedAt: new Date(),
          },
        ],
        skipDuplicates: true,
      });

      // Serializes with allocateSourceVersion (an UPDATE of this same row) and
      // with any other replacement for this source. The lock is held through the
      // delete/insert, so no newer version can be allocated mid-replacement.
      const versionRows = (await tx.$queryRawUnsafe(
        `SELECT "version" FROM "AIRagSourceVersion" WHERE "organizationId" = $1 AND "sourceType" = $2 AND "sourceId" = $3 FOR UPDATE`,
        organizationId,
        sourceType,
        sourceId,
      )) as Array<{ version: bigint | string | number }>;

      const newest = versionRows?.[0]?.version;
      if (newest !== undefined && newest !== null) {
        const incoming = BigInt(indexVersion);
        const current = typeof newest === 'bigint' ? newest : BigInt(newest);
        if (incoming < current) {
          return { applied: false, rows: [] };
        }
      }

      await tx.aIContentIndex.deleteMany({
        where: { organizationId, sourceType, sourceId },
      });

      const indices: Array<{ id: string; chunkIndex: number; chunk: string }> = [];

      // Loop bound is the literal constant MAX_INDEX_CHUNKS (not chunks.length),
      // so iteration count can never be driven by user-influenced input; break once
      // the real chunks are exhausted. (CodeQL js/loop-bound-injection is not
      // satisfied by a preceding throw-guard or by slicing, which preserve taint.)
      for (let i = 0; i < MAX_INDEX_CHUNKS; i++) {
        const chunk = chunks[i];
        if (chunk === undefined) break;
        const record = await tx.aIContentIndex.create({
          data: {
            ...(rowIds?.[i] ? { id: rowIds[i] } : {}),
            organizationId,
            sourceType,
            sourceId,
            chunkIndex: i,
            contentHash,
            chunk,
            brandProfileId,
          },
        });
        indices.push({ id: record.id, chunkIndex: i, chunk });
      }

      if (pgvectorAvailable && embeddings.length === indices.length) {
        for (let i = 0; i < indices.length; i++) {
          const emb = embeddings[i];
          if (!emb || emb.length === 0) continue;

          const vectorStr = formatVector(emb);
          await tx.$executeRawUnsafe(
            `INSERT INTO "AIContentEmbedding" ("contentIndexId", "organizationId", "embedding") VALUES ($1, $2, $3::vector) ON CONFLICT ("contentIndexId") DO UPDATE SET "embedding" = $3::vector`,
            indices[i].id,
            organizationId,
            vectorStr,
          );
        }
      }

      return { applied: true, rows: indices };
    });
  }

  /**
   * Fetches a bounded set of an org's chunk rows for the BM25 (lexical) arm of
   * hybrid retrieval. Org-scoped — only ever sees this org's rows.
   */
  findChunksForBm25(
    organizationId: string,
    brandProfileId?: string,
  ): Promise<Array<{ id: string; chunk: string | null; sourceType: string; sourceId: string }>> {
    return this._aiContentIndex.model.aIContentIndex.findMany({
      where: { organizationId, chunk: { not: null }, ...(brandProfileId ? { brandProfileId } : {}) },
      select: { id: true, chunk: true, sourceType: true, sourceId: true },
      take: 500,
    }) as any;
  }

  /**
   * Vector (cosine) search over the pgvector side table, org-scoped. Returns
   * normalized hits ordered by cosine distance ascending (closest first).
   */
  async vectorSearch(
    organizationId: string,
    queryVector: string,
    limit: number,
    brandProfileId?: string,
  ): Promise<RagRow[]> {
    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT
          ci.chunk AS text,
          ci."sourceType" AS "sourceType",
          ci."sourceId" AS "sourceId",
          (1 - (e.embedding <=> $1::vector)) AS score
        FROM "AIContentEmbedding" e
        JOIN "AIContentIndex" ci ON ci.id = e."contentIndexId"
        WHERE e."organizationId" = $2
          AND ci.chunk IS NOT NULL
          AND ci.chunk != ''
          ${brandProfileId ? 'AND ci."brandProfileId" = $4' : ''}
        ORDER BY e.embedding <=> $1::vector
        LIMIT $3`,
      queryVector,
      organizationId,
      limit,
      ...(brandProfileId ? [brandProfileId] : []),
    )) as RagRow[];

    return rows.map((r) => ({
      text: r.text,
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      score: typeof r.score === 'string' ? parseFloat(r.score as any) : (r.score as number),
    }));
  }

  /**
   * Fallback text search when there are no usable query terms — returns the most
   * recent chunks for the org with score 0.
   */
  async textSearchRecent(organizationId: string, limit: number, brandProfileId?: string): Promise<RagRow[]> {
    const rows = await this._aiContentIndex.model.aIContentIndex.findMany({
      where: {
        organizationId,
        chunk: { not: null },
        ...(brandProfileId ? { brandProfileId } : {}),
      },
      select: {
        chunk: true,
        sourceType: true,
        sourceId: true,
      },
      take: limit,
      orderBy: { createdAt: 'desc' },
    });

    return (rows as Array<{ chunk: string | null; sourceType: string; sourceId: string }>).map(
      (r) => ({
        text: r.chunk || '',
        sourceType: r.sourceType,
        sourceId: r.sourceId,
        score: 0,
      }),
    );
  }

  /**
   * ILIKE-based lexical fallback search, org-scoped. `terms` (already split,
   * filtered, and capped by the caller) are matched with OR'd ILIKE clauses; the
   * score is the fraction of terms matched. SQL parameterization preserved:
   * $1..$n are terms, $n+1 is organizationId, $n+2 is the limit.
   */
  async textSearchTerms(
    organizationId: string,
    terms: string[],
    limit: number,
    brandProfileId?: string,
  ): Promise<RagRow[]> {
    // SAFETY: terms.length is interpolated into SQL (`${terms.length}::float`,
    // `${terms.length + 1}`, `${terms.length + 2}`). Assert it's a non-negative
    // integer so this cannot become an injection vector.
    if (!Number.isInteger(terms.length) || terms.length < 0) {
      throw new Error(`Invalid terms length: ${terms.length} — must be a non-negative integer`);
    }
    const likeClauses = terms.map((t, i) => `ci.chunk ILIKE '%' || $${i + 1} || '%'`).join(' OR ');
    const brandClause = brandProfileId ? `AND ci."brandProfileId" = $${terms.length + 3}` : '';

    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT
        ci.chunk AS text,
        ci."sourceType" AS "sourceType",
        ci."sourceId" AS "sourceId",
        COUNT(*)::float / ${terms.length}::float AS score
      FROM "AIContentIndex" ci
      WHERE ci."organizationId" = $${terms.length + 1}
        AND ci.chunk IS NOT NULL
        AND ci.chunk != ''
        AND (${likeClauses})
        ${brandClause}
      GROUP BY ci.id, ci.chunk, ci."sourceType", ci."sourceId"
      ORDER BY score DESC
      LIMIT $${terms.length + 2}`,
      ...terms,
      organizationId,
      limit,
      ...(brandProfileId ? [brandProfileId] : []),
    )) as RagRow[];

    return rows.map((r) => ({
      text: r.text,
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      score: typeof r.score === 'string' ? parseFloat(r.score as any) : (r.score as number),
    }));
  }

  /**
   * Returns all content index entries for an org (for listing views).
   */
  getOrgContentIndexEntries(
    organizationId: string,
    brandProfileId?: string,
    unassigned = false,
  ): Promise<Array<{ id: string; sourceType: string; sourceId: string; brandProfileId: string | null; chunk: string | null; createdAt: Date; updatedAt: Date }>> {
    return this._aiContentIndex.model.aIContentIndex.findMany({
      where: {
        organizationId,
        ...(brandProfileId ? { brandProfileId } : unassigned ? { brandProfileId: null } : {}),
      },
      select: { id: true, sourceType: true, sourceId: true, brandProfileId: true, chunk: true, createdAt: true, updatedAt: true },
    }) as any;
  }

  /**
   * Aggregates a scoped Knowledge index for status views without transferring
   * chunk text: distinct item count grouped by source key plus the latest
   * updatedAt across all chunks in scope.
   */
  async getOrgContentIndexStatus(
    organizationId: string,
    brandProfileId?: string,
    unassigned = false,
  ): Promise<{ indexedItems: number; lastIndexed: Date | null }> {
    const values: unknown[] = [organizationId];
    let scopeSql = 'ci."organizationId" = $1';
    if (brandProfileId) {
      values.push(brandProfileId);
      scopeSql += ` AND ci."brandProfileId" = $${values.length}`;
    } else if (unassigned) {
      scopeSql += ' AND ci."brandProfileId" IS NULL';
    }

    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT
        COUNT(*)::int AS "indexedItems",
        MAX(grouped."lastIndexedAt") AS "lastIndexed"
      FROM (
        SELECT
          ci."sourceType",
          ci."sourceId",
          MAX(ci."updatedAt") AS "lastIndexedAt"
        FROM "AIContentIndex" ci
        WHERE ${scopeSql}
        GROUP BY ci."sourceType", ci."sourceId"
      ) grouped`,
      ...values,
    )) as Array<{ indexedItems: number | bigint; lastIndexed: Date | string | null }>;

    const row = rows[0];
    const lastIndexed = row?.lastIndexed ?? null;
    return {
      indexedItems: Number(row?.indexedItems ?? 0),
      lastIndexed: lastIndexed === null
        ? null
        : lastIndexed instanceof Date
          ? lastIndexed
          : new Date(lastIndexed),
    };
  }

  private _contentIndexItemFilter(
    organizationId: string,
    params: { sourceType?: string; brandProfileId?: string; unassigned?: boolean },
  ): { whereSql: string; values: unknown[] } {
    const clauses = ['ci."organizationId" = $1'];
    const values: unknown[] = [organizationId];
    if (params.brandProfileId) {
      values.push(params.brandProfileId);
      clauses.push(`ci."brandProfileId" = $${values.length}`);
    } else if (params.unassigned) {
      clauses.push('ci."brandProfileId" IS NULL');
    }
    if (params.sourceType) {
      values.push(params.sourceType);
      clauses.push(`ci."sourceType" = $${values.length}`);
    }
    return { whereSql: clauses.join(' AND '), values };
  }

  /**
   * One page of grouped knowledge items for the items view. Grouping, source
   * filtering, counts, character sums, ordering, and pagination all happen in
   * Postgres; chunk text is only measured via CHAR_LENGTH and never transferred.
   */
  async getOrgContentIndexItemsPage(
    organizationId: string,
    params: {
      sourceType?: string;
      brandProfileId?: string;
      unassigned?: boolean;
      offset: number;
      limit: number;
    },
  ): Promise<Array<{
    sourceType: string;
    sourceId: string;
    indexedDate: Date;
    chunkCount: number;
    charCount: number;
  }>> {
    if (!Number.isInteger(params.offset) || params.offset < 0) {
      throw new Error(`Invalid offset: ${params.offset} — must be a non-negative integer`);
    }
    if (!Number.isInteger(params.limit) || params.limit <= 0) {
      throw new Error(`Invalid limit: ${params.limit} — must be a positive integer`);
    }
    const { whereSql, values } = this._contentIndexItemFilter(organizationId, params);
    const limitParam = values.length + 1;
    const offsetParam = values.length + 2;
    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT
        ci."sourceType" AS "sourceType",
        ci."sourceId" AS "sourceId",
        MAX(ci."createdAt") AS "indexedDate",
        COUNT(*)::int AS "chunkCount",
        COALESCE(SUM(CHAR_LENGTH(ci.chunk)), 0)::int AS "charCount"
      FROM "AIContentIndex" ci
      WHERE ${whereSql}
      GROUP BY ci."sourceType", ci."sourceId"
      ORDER BY MAX(ci."createdAt") DESC, ci."sourceType" ASC, ci."sourceId" ASC
      LIMIT $${limitParam} OFFSET $${offsetParam}`,
      ...values,
      params.limit,
      params.offset,
    )) as Array<{
      sourceType: string;
      sourceId: string;
      indexedDate: Date | string;
      chunkCount: number | bigint;
      charCount: number | bigint;
    }>;
    return rows.map((row) => ({
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      indexedDate: row.indexedDate instanceof Date ? row.indexedDate : new Date(row.indexedDate),
      chunkCount: Number(row.chunkCount),
      charCount: Number(row.charCount),
    }));
  }

  /**
   * Count of distinct grouped knowledge items matching the items-view filters.
   */
  async countOrgContentIndexItems(
    organizationId: string,
    params: { sourceType?: string; brandProfileId?: string; unassigned?: boolean } = {},
  ): Promise<number> {
    const { whereSql, values } = this._contentIndexItemFilter(organizationId, params);
    const rows = (await this._raw.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS "total"
       FROM (
         SELECT 1
         FROM "AIContentIndex" ci
         WHERE ${whereSql}
         GROUP BY ci."sourceType", ci."sourceId"
       ) grouped`,
      ...values,
    )) as Array<{ total: number | bigint }>;
    return Number(rows[0]?.total ?? 0);
  }

  getOrgRagEnabled(organizationId: string): Promise<{ ragEnabled: boolean | null } | null> {
    return this._raw.organization.findUnique({
      where: { id: organizationId },
      select: { ragEnabled: true },
    });
  }

  setOrgRagEnabled(organizationId: string, enabled: boolean | null) {
    return this._raw.organization.update({
      where: { id: organizationId },
      data: { ragEnabled: enabled },
      select: { ragEnabled: true },
    });
  }

  /**
   * Deletes all content index entries for a given source, org-scoped.
   * Embedding side table rows are cascade-deleted by the FK constraint.
   */
  deleteContentIndexEntries(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    brandProfileId?: string,
    unassigned = false,
  ) {
    return this._aiContentIndex.model.aIContentIndex.deleteMany({
      where: {
        organizationId,
        sourceType,
        sourceId,
        ...(brandProfileId ? { brandProfileId } : unassigned ? { brandProfileId: null } : {}),
      },
    });
  }

  /**
   * Loads an org's non-deleted posts for the backfill sweep.
   */
  findPostsForBackfill(
    organizationId: string,
    brandProfileId?: string,
  ): Promise<Array<{ id: string; content: string | null; title: string | null; description: string | null }>> {
    return this._raw.post.findMany({
      where: { organizationId, deletedAt: null, ...(brandProfileId ? { brandId: brandProfileId } : {}) },
      select: { id: true, content: true, title: true, description: true },
    });
  }

  /**
   * Loads an org's non-deleted media for the backfill sweep.
   */
  findMediaForBackfill(
    organizationId: string,
  ): Promise<Array<{ id: string; name: string | null; originalName: string | null; alt: string | null }>> {
    return this._raw.media.findMany({
      where: { organizationId, deletedAt: null },
      select: { id: true, name: true, originalName: true, alt: true },
    });
  }

  /**
   * Finds the org's top-performing published posts (by engagement) for brand
   * memory indexing. Returns the top N posts ordered by combined engagement.
   */
  findTopPerformingPosts(
    organizationId: string,
    limit: number = 10,
  ): Promise<Array<{ id: string; content: string | null; title: string | null; description: string | null; lastLikes: number | null; lastComments: number | null }>> {
    return this._raw.post.findMany({
      where: {
        organizationId,
        state: 'PUBLISHED',
        deletedAt: null,
      },
      select: {
        id: true,
        content: true,
        title: true,
        description: true,
        lastLikes: true,
        lastComments: true,
      },
      orderBy: [
        { lastLikes: { sort: 'desc', nulls: 'last' } },
        { lastComments: { sort: 'desc', nulls: 'last' } },
      ],
      take: limit,
    });
  }
}
