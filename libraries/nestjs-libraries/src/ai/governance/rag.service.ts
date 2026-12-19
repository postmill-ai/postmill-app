import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiRagRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-rag/ai-rag.repository';
import { AIModelProvider } from '../ai-model.provider';
import { AiSettingsManager } from '../ai-settings.manager';
import { BudgetService } from './budget.service';
import { BudgetExceeded, CapabilityNotAvailable } from './errors';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { acquireLockWithOwner, releaseLock } from '@postmill-ai/nestjs-libraries/redis/redis-lock';
import { PgVectorStoreAdapter } from '../rag/pgvector.adapter';
import { QdrantVectorStoreAdapter } from '../rag/qdrant.adapter';
import { PineconeVectorStoreAdapter } from '../rag/pinecone.adapter';
import { RemotePgVectorStoreAdapter } from '../rag/remote-pgvector.adapter';
import { VectorStoreAdapter } from '../rag/vector-store.adapter';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';

export type VectorStoreKind = 'pgvector' | 'pgvector-remote' | 'qdrant' | 'pinecone';

export interface RagSettings {
  enabled: boolean;
  // Optional explicit embedding model id. When unset, the org's AI provider
  // catalog supplies its default embedding model (never the chat model).
  embeddingModel?: string;
  embeddingDimension?: number;
  chunkSize?: number;
  chunkOverlap?: number;
  // Pluggable vector store. 'pgvector' = the built-in Postmill default (app DB);
  // the others are remote stores configured per-deployment.
  vectorStore?: VectorStoreKind;
  // Qdrant (remote)
  qdrantUrl?: string;
  qdrantCollection?: string;
  qdrantApiKey?: string;
  distance?: 'Cosine' | 'Euclid' | 'Dot';
  // Remote pgvector (external Postgres) — pgUrl is a secret (carries the password)
  pgUrl?: string;
  pgTable?: string;
  // Pinecone (remote) — pineconeApiKey is a secret
  pineconeApiKey?: string;
  pineconeIndex?: string;
  pineconeHost?: string;
}

type RagSecretKey = 'qdrantApiKey' | 'pgUrl' | 'pineconeApiKey';

/**
 * Resolve stored vector-store secrets the way runtime indexing does: the
 * encrypted secretSettings blob wins, and any legacy plaintext value still
 * living in ragSettings is the fallback. Shared by the runtime settings reader
 * and the admin connection test so the two can never disagree.
 */
export function resolveStoredRagSecrets(
  settings:
    | { secretSettings?: Record<string, any> | null; ragSettings?: any }
    | null
    | undefined,
): Pick<RagSettings, RagSecretKey> {
  const secret = settings?.secretSettings || {};
  const legacy = settings?.ragSettings;
  const plain =
    legacy && typeof legacy === 'object' && !Array.isArray(legacy) ? legacy : {};
  const pick = (key: RagSecretKey): string | undefined =>
    secret[key] ??
    (typeof plain[key] === 'string' ? plain[key] : undefined);
  return {
    qdrantApiKey: pick('qdrantApiKey'),
    pgUrl: pick('pgUrl'),
    pineconeApiKey: pick('pineconeApiKey'),
  };
}

const EXTERNAL_STORES: VectorStoreKind[] = ['qdrant', 'pgvector-remote', 'pinecone'];

const isExternalStore = (v?: string): v is VectorStoreKind =>
  EXTERNAL_STORES.includes(v as VectorStoreKind);

const DEFAULT_EMBEDDING_DIMENSION = 1536;
const DEFAULT_CHUNK_SIZE = 500;
const DEFAULT_CHUNK_OVERLAP = 100;
const MAX_CHUNKS = 2000;
const BACKFILL_BATCH_SIZE = 20;
const SEARCH_DEFAULT_LIMIT = 5;
const SIDE_TABLE_RETRY_MS = 60_000;
// A failed external-store probe is cached only for this window. After it
// elapses the next resolution re-probes, so a recovered store is picked up
// without a restart or a settings change (an admin backfill re-probes
// immediately — see backfill()).
const EXTERNAL_PROBE_RETRY_MS = 30_000;

// A job gets one initial attempt plus four retries. Failures are parked in a
// delayed sorted set with exponential backoff; after the final attempt the job
// leaves the queue for the dead-letter registry.
const RAG_MAX_JOB_ATTEMPTS = 5;
const RAG_RETRY_BASE_DELAY_MS = 5_000;
const RAG_RETRY_MAX_DELAY_MS = 5 * 60_000;
const RAG_PROMOTE_BATCH_SIZE = 100;
// Move one delayed job to the runnable queue only if it is still parked in the
// delayed set and its backoff has elapsed. Checking the score and moving the
// member in one script gives concurrent replicas a single owner: whichever
// script runs first pushes the job and removes it from the delayed set, and the
// next replica sees no member and promotes nothing. Pushing before ZREM means a
// dropped connection can at worst leave a duplicate, never lose the job.
const RAG_PROMOTE_DUE_JOB_SCRIPT = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score then
  return 0
end
if tonumber(score) > tonumber(ARGV[2]) then
  return 0
end
redis.call('LPUSH', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`;
const RAG_EMBEDDING_CACHE_TTL_SEC = 60 * 60;
// Embeddings are large; only cache a retry copy when it stays within this bound.
// The local pgvector write still persists them for the normal local-store path.
const RAG_EMBEDDING_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const RAG_DEAD_LETTER_MAX_ERROR_CHARS = 500;
// Dead letters are scoped per organization so status reads stay O(org), and each
// org hash is bounded in both size and lifetime so abandoned warnings expire.
const RAG_DEAD_LETTER_MAX_ENTRIES = 100;
const RAG_DEAD_LETTER_TTL_SEC = 30 * 24 * 60 * 60;

// The dead-letter hash stores one JSON entry per source. Both the write
// (compare-and-set) and the clear (compare-and-delete) must be atomic so a
// delayed job cannot overwrite or remove a newer generation's warning. Legacy
// entries without an indexVersion are treated as generation 0. KEYS are the
// dead-letter hash(es) — per-organization KEYS[1] for writes, plus the legacy
// global hash for clears. ARGV = op ('set' | 'clear'), field, job indexVersion,
// value, ttl seconds (set), max entries (set). A set also refreshes the key TTL
// and trims the oldest entries in the same atomic operation.
const RAG_DEAD_LETTER_LUA = `
local function versionString(value)
  if value == nil or value == cjson.null then return '0' end
  if type(value) == 'number' then
    if value <= 0 then return '0' end
    return string.format('%.0f', value)
  end
  if type(value) ~= 'string' then return '0' end
  local v = string.match(value, '^%s*(.-)%s*$')
  if v == '' or not string.match(v, '^%d+$') then return '0' end
  v = string.gsub(v, '^0+', '')
  if v == '' then return '0' end
  return v
end

local function versionLeq(a, b)
  if #a ~= #b then return #a < #b end
  return a <= b
end

local function readEntry(key)
  local raw = redis.call('hget', key, ARGV[2])
  if not raw then return nil end
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then return decoded end
  return nil
end

local op = ARGV[1]
local incoming = versionString(ARGV[3])

if op == 'set' then
  local entry = readEntry(KEYS[1])
  if entry == nil or versionLeq(versionString(entry['indexVersion']), incoming) then
    redis.call('hset', KEYS[1], ARGV[2], ARGV[4])
    local ttl = tonumber(ARGV[5])
    if ttl and ttl > 0 then
      redis.call('expire', KEYS[1], ttl)
    end
    local maxEntries = tonumber(ARGV[6])
    if maxEntries and maxEntries > 0 then
      local length = redis.call('hlen', KEYS[1])
      if length > maxEntries then
        local all = redis.call('hgetall', KEYS[1])
        local items = {}
        for i = 1, #all, 2 do
          local field = all[i]
          local rawValue = all[i + 1]
          local timestamp = ''
          local ok, decodedValue = pcall(cjson.decode, rawValue)
          if ok and type(decodedValue) == 'table' and type(decodedValue['lastFailedAt']) == 'string' then
            timestamp = decodedValue['lastFailedAt']
          end
          items[#items + 1] = { field = field, timestamp = timestamp }
        end
        table.sort(items, function(a, b)
          if a.timestamp == b.timestamp then return a.field < b.field end
          return a.timestamp < b.timestamp
        end)
        for i = 1, length - maxEntries do
          redis.call('hdel', KEYS[1], items[i].field)
        end
      end
    end
    return 1
  end
  return 0
end

if op == 'clear' then
  local cleared = 0
  for i = 1, #KEYS do
    local entry = readEntry(KEYS[i])
    if entry ~= nil and versionLeq(versionString(entry['indexVersion']), incoming) then
      if redis.call('hdel', KEYS[i], ARGV[2]) == 1 then
        cleared = 1
      end
    end
  end
  return cleared
end

return 0
`;

interface RagHit {
  text: string;
  sourceType: string;
  sourceId: string;
  score: number;
}

/**
 * The org's AI provider has no embedding capability at all (Anthropic-only,
 * DeepSeek-only, or AI off) as opposed to an embedding call that failed.
 * Indexing treats this as text-only rather than a retryable failure, so those
 * orgs keep lexical Knowledge search.
 */
class EmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingUnavailableError';
  }
}

interface RagQueueJob {
  kind?: 'index' | 'delete-source' | 'prune-source';
  organizationId: string;
  sourceType: string;
  sourceId: string;
  brandProfileId?: string;
  chunks?: string[];
  contentHash?: string;
  indexVersion?: string;
  attempts?: number;
  lastError?: string;
  lastFailedAt?: string;
}

interface RagDeadLetterEntry {
  organizationId: string;
  sourceType: string;
  sourceId: string;
  brandProfileId?: string;
  kind: 'index' | 'delete-source' | 'prune-source';
  indexVersion?: string;
  attempts: number;
  lastError: string;
  lastFailedAt: string;
}

@Injectable()
export class RagService implements OnModuleInit, OnModuleDestroy {
  private _logger = new Logger(RagService.name);
  private _sideTableInitialized = false;
  private _sideTableDimension: number | null = null;
  private _sideTableAvailable = false;
  private _sideTableRetryAt = 0;

  constructor(
    private _aiSettings: AiSettingsService,
    private _aiRagRepository: AiRagRepository,
    private _aiModelProvider: AIModelProvider,
    private _aiSettingsManager: AiSettingsManager,
    private _pgVectorAdapter: PgVectorStoreAdapter,
    private _budget: BudgetService,
    private _brands: BrandsService,
  ) {}

  private _ragSettingsCache: { value: RagSettings; expiry: number } | null = null;
  private readonly _ragCacheTtlMs = 30_000;

  refreshSettings() {
    this._ragSettingsCache = null;
  }

  private async _getRagSettings(): Promise<RagSettings> {
    if (this._ragSettingsCache && Date.now() < this._ragSettingsCache.expiry) {
      return this._ragSettingsCache.value;
    }
    const settings = await this._aiSettingsManager.getSettings();
    const raw = settings?.ragSettings;
    let result: RagSettings;
    if (raw && typeof raw === 'object' && typeof raw.enabled === 'boolean') {
      const storedSecrets = resolveStoredRagSecrets(settings);
      const vectorStore: VectorStoreKind = [
        'pgvector',
        'pgvector-remote',
        'qdrant',
        'pinecone',
      ].includes(raw.vectorStore)
        ? raw.vectorStore
        : 'pgvector';
      result = {
        enabled: raw.enabled,
        embeddingModel: typeof raw.embeddingModel === 'string' && raw.embeddingModel.trim()
          ? raw.embeddingModel.trim()
          : undefined,
        embeddingDimension: typeof raw.embeddingDimension === 'number' ? raw.embeddingDimension : undefined,
        chunkSize: typeof raw.chunkSize === 'number' ? raw.chunkSize : undefined,
        chunkOverlap: typeof raw.chunkOverlap === 'number' ? raw.chunkOverlap : undefined,
        vectorStore,
        qdrantUrl: typeof raw.qdrantUrl === 'string' ? raw.qdrantUrl : undefined,
        qdrantCollection: typeof raw.qdrantCollection === 'string' ? raw.qdrantCollection : undefined,
        // Secrets come from the decrypted secretSettings blob (fall back to any
        // legacy plaintext value still living in ragSettings).
        qdrantApiKey: storedSecrets.qdrantApiKey,
        pgUrl: storedSecrets.pgUrl,
        pgTable: typeof raw.pgTable === 'string' ? raw.pgTable : undefined,
        pineconeApiKey: storedSecrets.pineconeApiKey,
        pineconeIndex: typeof raw.pineconeIndex === 'string' ? raw.pineconeIndex : undefined,
        pineconeHost: typeof raw.pineconeHost === 'string' ? raw.pineconeHost : undefined,
      };
    } else {
      result = { enabled: false };
    }
    this._ragSettingsCache = { value: result, expiry: Date.now() + this._ragCacheTtlMs };
    return result;
  }

  private async _getEmbeddingDimension(): Promise<number> {
    const rag = await this._getRagSettings();
    return rag.embeddingDimension || DEFAULT_EMBEDDING_DIMENSION;
  }

  async _ensureSideTable(): Promise<{ pgvectorAvailable: boolean; dimension: number }> {
    const dimension = await this._getEmbeddingDimension();

    if (
      this._sideTableInitialized &&
      this._sideTableDimension === dimension &&
      (this._sideTableAvailable || Date.now() < this._sideTableRetryAt)
    ) {
      return { pgvectorAvailable: this._sideTableAvailable, dimension };
    }

    try {
      await this._aiRagRepository.ensurePgvectorTable(dimension);

      this._sideTableInitialized = true;
      this._sideTableDimension = dimension;
      this._sideTableAvailable = true;

      return { pgvectorAvailable: true, dimension };
    } catch (err) {
      this._logger.warn('pgvector side table unavailable, falling back to text search: ' + (err as Error).message);
      this._sideTableInitialized = true;
      this._sideTableDimension = dimension;
      this._sideTableAvailable = false;
      this._sideTableRetryAt = Date.now() + SIDE_TABLE_RETRY_MS;
      return { pgvectorAvailable: false, dimension };
    }
  }

  private _chunkText(text: string, chunkSize?: number, chunkOverlap?: number): string[] {
    const maxLen = chunkSize || DEFAULT_CHUNK_SIZE;
    const overlap = chunkOverlap || DEFAULT_CHUNK_OVERLAP;

    if (!text || text.trim().length === 0) return [];

    const sentences = text.split(/(?<=[.!?])\s+/);
    const chunks: string[] = [];
    let current = '';

    for (const sentence of sentences) {
      if (chunks.length >= MAX_CHUNKS) {
        break;
      }
      if (current.length + sentence.length + 1 > maxLen && current.length > 0) {
        chunks.push(current.trim());
        const overlapStart = Math.max(0, current.length - overlap);
        current = current.slice(overlapStart).trim();
      }
      current += (current ? ' ' : '') + sentence;
    }

    if (current.trim().length > 0 && chunks.length < MAX_CHUNKS) {
      chunks.push(current.trim());
    }

    return chunks;
  }

  private _storedSourceId(sourceId: string, brandProfileId?: string): string {
    return brandProfileId ? `brand:${brandProfileId}:${sourceId}` : sourceId;
  }

  private _publicSourceId(sourceId: string, brandProfileId?: string): string {
    const prefix = brandProfileId ? `brand:${brandProfileId}:` : '';
    if (prefix && sourceId.startsWith(prefix)) return sourceId.slice(prefix.length);
    return sourceId.replace(/^brand:[^:]+:/, '');
  }

  private _publicHits(hits: RagHit[], brandProfileId?: string): RagHit[] {
    return hits.map((hit) => ({
      ...hit,
      sourceId: this._publicSourceId(hit.sourceId, brandProfileId),
    }));
  }

  async indexContent(params: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    content: string;
    brandProfileId?: string;
  }): Promise<void> {
    const enabled = await this._isRagEnabled(params.organizationId);
    if (!enabled) {
      throw new BadRequestException('RAG is not enabled for this organization');
    }

    if (!params.organizationId || !params.sourceType || !params.sourceId || !params.content) {
      throw new Error('indexContent requires organizationId, sourceType, sourceId, and content');
    }
    if (params.brandProfileId) {
      await this._brands.getBrandStrict(params.organizationId, params.brandProfileId);
    }

    const sourceId = this._storedSourceId(params.sourceId, params.brandProfileId);
    const ragSettings = await this._getRagSettings();

    const chunks = this._chunkText(params.content, ragSettings.chunkSize, ragSettings.chunkOverlap);
    if (chunks.length === 0) return;

    const allContent = chunks.join('\n---CHUNK---\n');
    const contentHash = this._simpleHash(allContent);

    // Capture a submission-ordered version before reading the stored hash and
    // before queueing. Workers may finish out of order, so the repository uses
    // this to discard stale replacements. Allocating first also invalidates any
    // older queued job when the user re-submits the currently stored content:
    // the job queued with that older content must not apply just because this
    // submission happened to match what was already committed.
    const indexVersion = await this._aiRagRepository.allocateSourceVersion(
      params.organizationId,
      params.sourceType,
      sourceId,
    );

    const existing = await this._aiRagRepository.findContentHash(
      params.organizationId,
      params.sourceType,
      sourceId,
    );

    if (
      existing &&
      (await this._isContentUnchanged(params.organizationId, contentHash, existing.contentHash))
    ) {
      // A dead-lettered source must retry even though its hash matches (the
      // hash was committed before the failed store write). A legacy plain-hash
      // source whose chunks have no vectors must also re-index: before embedding
      // resolution was fixed every source was hashed without vectors, and an
      // unchanged re-submission would otherwise skip it forever. A text-only
      // hash under the same embedding configuration is intentionally vectorless
      // and keeps the skip.
      const isPlainHash = existing.contentHash === contentHash;
      const deadLettered = await this._hasDeadLetter({
        organizationId: params.organizationId,
        sourceType: params.sourceType,
        sourceId,
        brandProfileId: params.brandProfileId,
      });
      if (!deadLettered) {
        if (!isPlainHash) {
          // A text-only row has no external points of its own. Reconcile any
          // older external generation left behind by the previous text-only
          // replacement path before taking the unchanged-content skip. This is
          // a request-path save/API call, so on failure queue a durable retry
          // for the prune fence before surfacing the error to the caller.
          try {
            await this._reconcileTextOnlyExternal(
              params.organizationId,
              params.sourceType,
              sourceId,
              indexVersion,
            );
          } catch (err) {
            await this._enqueueSourcePrune(
              params.organizationId,
              params.sourceType,
              sourceId,
              indexVersion,
            );
            throw err;
          }
          this._logger.debug(`Content unchanged for ${params.sourceType}:${sourceId}, skipping re-index`);
          return;
        }
        if (await this._hasStoredVectors(params.organizationId, params.sourceType, sourceId)) {
          this._logger.debug(`Content unchanged for ${params.sourceType}:${sourceId}, skipping re-index`);
          return;
        }
        this._logger.log(
          `Re-indexing ${params.sourceType}:${sourceId} because its chunks have no vectors`,
        );
      }
    }

    try {
      const queueItem = JSON.stringify({
        organizationId: params.organizationId,
        sourceType: params.sourceType,
        sourceId,
        chunks,
        contentHash,
        indexVersion: indexVersion.toString(),
        brandProfileId: params.brandProfileId,
      });
      await ioRedis.lpush('rag:index:queue', queueItem);
    } catch {
      setImmediate(async () => {
        try {
          await this._doIndex(
            params.organizationId,
            params.sourceType,
            sourceId,
            chunks,
            contentHash,
            indexVersion,
            'utility',
            undefined,
            params.brandProfileId,
          );
        } catch (err) {
          this._logger.error(
            `Failed to index ${params.sourceType}:${sourceId}: ${(err as Error).message}`,
          );
        }
      });
    }
  }

  // Returns true when this generation was written (or still owns the local
  // rows), false when it was skipped as stale because a newer generation won.
  private async _doIndex(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    chunks: string[],
    contentHash: string,
    indexVersion: bigint | string,
    scope: string = 'utility',
    userId?: string,
    brandProfileId?: string,
  ): Promise<boolean> {
    const store = await this._resolveStore();
    const useExternal = store.kind === 'external';

    const { pgvectorAvailable } = useExternal
      ? { pgvectorAvailable: false }
      : await this._ensureSideTable();

    // Derive the local chunk-row ids from the same tuple as the external point
    // ids, so a job can recognise its own generation. Content hashes are not
    // enough: a newer generation can legitimately carry the same content.
    const version = BigInt(indexVersion);
    const rowIds = chunks.map((_, i) =>
      this._externalPointId(organizationId, sourceType, sourceId, version, i),
    );
    const embeddingCacheKey = this._embeddingCacheKey(
      organizationId,
      sourceType,
      sourceId,
      version,
      contentHash,
    );

    let embeddings: number[][] = [];
    // A provider with no embedding capability (or a model whose vectors do not
    // fit the vector store) indexes text-only (BM25 still finds it) instead of
    // dead-lettering every source. The committed hash gets a suffix that records
    // the embedding configuration that produced it, so a backfill skips the
    // source while that configuration is unchanged and re-indexes it with
    // vectors once a model/dimension change makes embedding possible.
    let textOnly = false;
    if (pgvectorAvailable || useExternal) {
      // A previous attempt may have paid for embeddings and then failed while
      // writing the vector store. Reuse that paid work instead of embedding the
      // same chunks again on every retry.
      const cached = await this._readEmbeddingCache(embeddingCacheKey);
      if (cached && this._embeddingsComplete(cached, chunks.length)) {
        embeddings = cached;
      } else {
        try {
          embeddings = await this._computeEmbeddings(chunks, organizationId, scope, userId);
        } catch (err) {
          if (!(err instanceof EmbeddingUnavailableError)) throw err;
          textOnly = true;
          this._logger.warn(
            `Indexing ${sourceType}:${sourceId} text-only: ${(err as Error).message}`,
          );
        }
        if (!textOnly) {
          // Never commit the source (and its content hash) without a vector for
          // every chunk. A partial or empty result would make later saves and
          // backfills skip it as unchanged while vector search can never find it.
          if (!this._embeddingsComplete(embeddings, chunks.length)) {
            throw new Error(
              `Embedding provider returned ${embeddings.length} vector(s) for ${chunks.length} chunk(s)`,
            );
          }
          await this._writeEmbeddingCache(embeddingCacheKey, embeddings);
        }
      }
    }

    const replacement = await this._aiRagRepository.replaceSourceChunks({
      organizationId,
      sourceType,
      sourceId,
      // Text-only rows carry the embedding configuration they were written
      // under, so an unchanged source is skipped while that configuration still
      // cannot embed and re-indexed when it changes.
      contentHash: textOnly
        ? this._textOnlyContentHash(contentHash, await this._embeddingConfigSignature(organizationId))
        : contentHash,
      indexVersion,
      chunks,
      embeddings,
      pgvectorAvailable,
      brandProfileId,
      rowIds,
      formatVector: (arr) => this._formatVector(arr),
    });

    let created = replacement.rows;
    if (!replacement.applied) {
      // A newer submission can allocate a version and then skip queueing because
      // the content it saw matches what is stored. In that case this job's local
      // generation is still the live one, and a retry after a failed external
      // write must still complete its write and prune. Skip only when this job's
      // own rows are no longer the stored generation: a newer generation with the
      // same content must not be mistaken for this one.
      const stillOwn = await this._aiRagRepository.sourceRowsStillPresent(
        organizationId,
        sourceType,
        sourceId,
        rowIds,
      );
      if (!stillOwn) {
        await this._clearEmbeddingCache(embeddingCacheKey);
        this._logger.debug(
          `Skipping stale index for ${sourceType}:${sourceId} (version ${indexVersion.toString()})`,
        );
        return false;
      }
      created = rowIds.map((id, chunkIndex) => ({
        id,
        chunkIndex,
        chunk: chunks[chunkIndex],
      }));
    }

    if (useExternal) {
      const hasVectors = embeddings.length > 0 && embeddings.length === created.length;
      try {
        if (hasVectors) {
          const points = created
            .map((idx, i) => ({
              // Deterministic per (org, source, version, chunk) so a retry of the
              // same job overwrites any partially written attempt instead of
              // leaving duplicate points behind. These are also the local row ids,
              // so the self-removal check can identify this job's own generation.
              id: idx.id,
              vector: embeddings[i],
              text: idx.chunk,
              sourceType,
              sourceId,
              brandProfileId,
              indexVersion: Number(version),
            }))
            .filter((p) => Array.isArray(p.vector) && p.vector.length > 0);
          await store.adapter.upsertBatch(organizationId, points);
          // External stores do not know about the local delete above, so prune the
          // previous generation by version filter once the new batch is written.
          // Failures throw: the worker requeues the job and the retry prunes again
          // by filter rather than depending on remembered point ids.
          if (points.length > 0) {
            await this._pruneExternalSource(
              store.adapter,
              organizationId,
              sourceType,
              sourceId,
              version,
              created.map((row) => row.id),
            );
          }
        } else {
          // A text-only replacement writes no external points, but the older
          // generations still live in the external store and would be returned
          // by vector search once query embedding works again. Prune them with
          // the same generation-safe filter instead of skipping cleanup just
          // because there is no new batch to upsert.
          await this._pruneExternalSource(
            store.adapter,
            organizationId,
            sourceType,
            sourceId,
            version,
            created.map((row) => row.id),
          );
        }
      } catch (err) {
        // The local replacement already stored the new hash, and the hash is the
        // skip gate for re-saves, backfill and top-posts indexing. Clear it before
        // rethrowing so the next run re-indexes a source whose vectors never landed.
        await this._clearContentHashAfterExternalFailure(
          organizationId,
          sourceType,
          sourceId,
          created.map((row) => row.id),
        );
        throw err;
      }
    }

    // The local write and every external write/prune succeeded; a later retry
    // of this version cannot need the cached embeddings any more.
    await this._clearEmbeddingCache(embeddingCacheKey);

    this._logger.log(
      `Indexed ${created.length} chunks for ${sourceType}:${sourceId}`,
    );
    return true;
  }

  private async _clearContentHashAfterExternalFailure(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    rowIds: string[],
  ): Promise<void> {
    // Clear rather than restore the previous hash: these rows already hold the
    // new chunks, so the previous hash would let a revert to that content be
    // skipped as unchanged.
    try {
      await this._aiRagRepository.clearContentHash(
        organizationId,
        sourceType,
        sourceId,
        rowIds,
      );
    } catch (err) {
      // Keep the original store error as the failure the worker reports; the
      // log is the only signal that the skip gate is still advanced.
      this._logger.error(
        `Failed to clear the RAG content hash for ${sourceType}:${sourceId}: ${(err as Error).message}`,
      );
    }
  }

  private _embeddingCacheKey(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    version: bigint,
    contentHash: string,
  ): string {
    const digest = createHash('sha256')
      .update(
        `${organizationId}\u0000${sourceType}\u0000${sourceId}\u0000${version.toString()}\u0000${contentHash}`,
      )
      .digest('hex');
    return `rag:index:embeddings:${digest}`;
  }

  private async _readEmbeddingCache(key: string): Promise<number[][] | null> {
    try {
      // Read through the shared client: the worker's duplicate connection may be
      // blocked in BRPOPLPUSH, and Redis runs nothing else for it until it
      // unblocks. Request-path and backfill callers must not wait on that.
      const raw = await ioRedis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      if (!parsed.every((vector) => Array.isArray(vector))) return null;
      return parsed as number[][];
    } catch (err) {
      this._logger.debug(`RAG embedding cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private async _writeEmbeddingCache(key: string, embeddings: number[][]): Promise<void> {
    if (embeddings.length === 0) return;
    try {
      const payload = JSON.stringify(embeddings);
      if (Buffer.byteLength(payload, 'utf8') > RAG_EMBEDDING_CACHE_MAX_BYTES) {
        this._logger.debug('Skipping RAG embedding cache write: payload too large');
        return;
      }
      await ioRedis.set(key, payload, 'EX', RAG_EMBEDDING_CACHE_TTL_SEC);
    } catch (err) {
      this._logger.debug(`RAG embedding cache write failed: ${(err as Error).message}`);
    }
  }

  private async _clearEmbeddingCache(key: string): Promise<void> {
    try {
      await ioRedis.del(key);
    } catch (err) {
      this._logger.debug(`RAG embedding cache clear failed: ${(err as Error).message}`);
    }
  }

  // External point ids must be stable across retries of the same job. They are
  // formatted as UUIDs because Qdrant accepts only UUID/uint ids.
  private _externalPointId(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    indexVersion: bigint,
    chunkIndex: number,
  ): string {
    const hex = createHash('sha256')
      .update(
        `${organizationId}\u0000${sourceType}\u0000${sourceId}\u0000${indexVersion.toString()}\u0000${chunkIndex}`,
      )
      .digest('hex')
      .slice(0, 32)
      .split('');
    // Mark it as a UUID v5-shaped value with the RFC variant bits.
    hex[12] = '5';
    hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20, 32).join('')}`;
  }

  // After writing generation V, drop every older (and pre-versioning) point.
  // Drop our own generation only when its local chunk rows no longer exist: a
  // newer submission may have allocated a version without replacing them (an
  // unchanged save skips queueing), and deleting then would leave a live source
  // with no vectors. When a newer replacement did apply, the old ids are gone and
  // the slow writer removes its own points. Both deletes are filtered by
  // org/source/version so retries are idempotent.
  private async _pruneExternalSource(
    adapter: VectorStoreAdapter,
    organizationId: string,
    sourceType: string,
    sourceId: string,
    indexVersion: bigint,
    generationRowIds: string[],
  ): Promise<void> {
    await adapter.removeSource(organizationId, sourceType, sourceId, {
      below: indexVersion,
    });
    const stillCurrent = await this._aiRagRepository.sourceRowsStillPresent(
      organizationId,
      sourceType,
      sourceId,
      generationRowIds,
    );
    if (!stillCurrent) {
      await adapter.removeSource(organizationId, sourceType, sourceId, {
        atOrBelow: indexVersion,
      });
    }
  }

  // Text-only rows have no external points of their own, so any points still in
  // the external store belong to an older generation left behind by the pre-fix
  // text-only replacement path (or a legacy unversioned write). Prune below the
  // current source version without allocating a new submission version, so a
  // concurrent save that already owns a newer version is never invalidated and
  // its points are preserved. Strict resolution makes a configured external
  // store fail cleanup when unreachable instead of silently falling back to
  // local; only search/indexing keep the non-strict fallback. Returns true when
  // an external store is active and cleanup ran.
  private async _reconcileTextOnlyExternal(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    fenceVersion?: bigint,
  ): Promise<boolean> {
    const store = await this._resolveStore(true);
    if (store.kind !== 'external') return false;
    const indexVersion =
      fenceVersion ??
      (await this._aiRagRepository.getCurrentSourceVersion(
        organizationId,
        sourceType,
        sourceId,
      ));
    await store.adapter.removeSource(organizationId, sourceType, sourceId, {
      below: indexVersion,
    });
    return true;
  }

  private async _computeEmbeddings(
    chunks: string[],
    organizationId: string,
    scope: string = 'utility',
    userId?: string,
  ): Promise<number[][]> {
    try {
      const rag = await this._getRagSettings();
      const dimension = await this._getEmbeddingDimension();
      // The provider resolves the embedding model (an explicit RAG override,
      // else its catalog's embedding entry) and throws `CapabilityNotAvailable`
      // when it cannot embed at all; the catch below maps that to text-only.
      const model = await this._aiModelProvider.embeddingModel('utility', organizationId, {
        modelId: rag.embeddingModel,
        dimension,
      });
      if (!model) {
        throw new EmbeddingUnavailableError('No embedding model available for RAG indexing');
      }

      const batchSize = 20;
      const allEmbeddings: number[][] = [];
      // Batches whose provider reported usage were already charged by the AI
      // facade under the serving provider. Estimate only the batches where the
      // provider omitted usage, grouped by the provider/model that served them.
      const estimatedBatches = new Map<
        string,
        { providerId?: string; modelId?: string; chunks: string[] }
      >();

      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        const result = await (model as any).doEmbed({ values: batch });

        if (!result?.usage) {
          // Read the identity after the call: a deferred fallback can switch
          // providers for this batch, and the facade updates it on success.
          const providerId = (model as any)?.providerId;
          const modelId = (model as any)?.modelId;
          const key = `${providerId ?? ''}\u0000${modelId ?? ''}`;
          let group = estimatedBatches.get(key);
          if (!group) {
            group = { providerId, modelId, chunks: [] };
            estimatedBatches.set(key, group);
          }
          group.chunks.push(...batch);
        }

        if (result?.embeddings && Array.isArray(result.embeddings)) {
          for (const emb of result.embeddings) {
            if (Array.isArray(emb)) {
              allEmbeddings.push(emb as number[]);
            }
          }
        }
      }

      // §3.6/#25/#16 — spend-tag embedding usage. Backfill spend is recorded with
      // scope='backfill' (exempt from the interactive hard cap by BudgetService) and
      // attributed to the initiating admin (userId). Best-effort: a failed ledger write
      // must never fail indexing.
      for (const group of estimatedBatches.values()) {
        await this._recordEmbeddingSpend(
          group.chunks,
          organizationId,
          scope,
          userId,
          allEmbeddings.length,
          group.modelId,
          group.providerId,
        );
      }

      // The vector column has one fixed width. A provider whose catalog entry
      // does not declare a dimension (hubs, custom endpoints) can still return
      // vectors the store would reject. That is a permanent configuration
      // mismatch for this store, so index the chunks text-only (lexical search
      // still works) under the non-reproducible `:text-only` hash, so a
      // backfill after the dimension is fixed re-indexes with vectors. Spend is
      // recorded above because the provider did the work before the width was
      // known.
      if (allEmbeddings.length > 0 && allEmbeddings[0].length !== dimension) {
        throw new EmbeddingUnavailableError(
          `Embedding dimension ${allEmbeddings[0].length} does not match the RAG vector store ` +
            `dimension ${dimension} for organization ${organizationId}`,
        );
      }

      return allEmbeddings;
    } catch (err) {
      // Callers decide how to degrade: searches fall back to text; indexing
      // fails (so the worker retries) unless the provider simply has no
      // embedding capability, which is a permanent text-only condition.
      if (err instanceof EmbeddingUnavailableError) throw err;
      if (this._isEmbeddingUnavailable(err)) {
        throw new EmbeddingUnavailableError((err as Error).message);
      }
      this._logger.warn(`Failed to compute embeddings: ${(err as Error).message}`);
      throw err;
    }
  }

  private _isEmbeddingUnavailable(err: unknown): boolean {
    if (err instanceof CapabilityNotAvailable) return true;
    // AI-off orgs fail config resolution before the adapter is reached. The
    // provider does not exist for them, so no model change can fix a retry —
    // like a provider without createEmbeddingModel, this is text-only.
    const message = err instanceof Error ? err.message : '';
    return message.includes('AI is not configured for this organization');
  }

  private _embeddingsComplete(
    embeddings: number[][] | null | undefined,
    chunkCount: number,
  ): boolean {
    return (
      Array.isArray(embeddings) &&
      embeddings.length === chunkCount &&
      embeddings.every((embedding) => Array.isArray(embedding) && embedding.length > 0)
    );
  }

  private async _recordEmbeddingSpend(
    chunks: string[],
    organizationId: string,
    scope: string,
    userId: string | undefined,
    embeddedCount: number,
    embeddingModelId?: string,
    embeddingProviderId?: string,
  ): Promise<void> {
    if (embeddedCount === 0) return;
    try {
      const rag = await this._getRagSettings();
      const tokens = chunks.reduce((sum, c) => sum + Math.ceil((c?.length ?? 0) / 4), 0);
      // Embedding pricing ~ $0.00002 / 1k tokens (text-embedding-3-small order of magnitude).
      const costUsd = (tokens / 1000) * 0.00002;
      // Only resolve the active config when the serving model did not carry its
      // own provider identity. Re-resolving here charged fallback work to the
      // active provider, which may be text-only and never served the call.
      const cfg = embeddingProviderId
        ? undefined
        : await this._aiModelProvider.resolveConfigForScope('utility', organizationId);
      await this._budget.recordSpend({
        organizationId,
        userId,
        provider: embeddingProviderId ?? cfg?.providerId,
        model:
          embeddingModelId ??
          cfg?.modelId ??
          (rag.embeddingDimension ? `embedding-${rag.embeddingDimension}` : 'embedding'),
        scope,
        inputTokens: tokens,
        outputTokens: 0,
        costUsd,
      });
    } catch (err) {
      this._logger.warn(`Embedding spend tagging failed: ${(err as Error).message}`);
    }
  }

  private _formatVector(arr: number[]): string {
    return '[' + arr.join(',') + ']';
  }

  private _externalAdapter: VectorStoreAdapter | null = null;
  private _externalKey: string | null = null;
  private _externalProbed: boolean | null = null;
  private _externalProbeRetryAt = 0;

  // Build the configured remote adapter, or null when its required settings are
  // missing. Returns null for the built-in pgvector default.
  private _buildExternalAdapter(rag: RagSettings): VectorStoreAdapter | null {
    const dimension = rag.embeddingDimension || DEFAULT_EMBEDDING_DIMENSION;
    if (rag.vectorStore === 'qdrant' && rag.qdrantUrl) {
      return new QdrantVectorStoreAdapter({
        url: rag.qdrantUrl,
        apiKey: rag.qdrantApiKey,
        collectionName: rag.qdrantCollection || 'postmill_rag',
        dimension,
        distance: rag.distance || 'Cosine',
      });
    }
    if (rag.vectorStore === 'pgvector-remote' && rag.pgUrl) {
      return new RemotePgVectorStoreAdapter({
        connectionString: rag.pgUrl,
        table: rag.pgTable,
        dimension,
      });
    }
    if (rag.vectorStore === 'pinecone' && rag.pineconeApiKey && (rag.pineconeHost || rag.pineconeIndex)) {
      return new PineconeVectorStoreAdapter({
        apiKey: rag.pineconeApiKey,
        host: rag.pineconeHost,
        indexName: rag.pineconeIndex,
        dimension,
      });
    }
    return null;
  }

  // A signature over the settings that affect adapter construction, so the cached
  // adapter (and its pooled connections) is rebuilt only when config changes.
  private _externalSignature(rag: RagSettings): string {
    return JSON.stringify({
      vs: rag.vectorStore,
      d: rag.embeddingDimension,
      qu: rag.qdrantUrl,
      qc: rag.qdrantCollection,
      qk: rag.qdrantApiKey ? 1 : 0,
      pg: rag.pgUrl ? 1 : 0,
      pt: rag.pgTable,
      pk: rag.pineconeApiKey ? 1 : 0,
      pi: rag.pineconeIndex,
      ph: rag.pineconeHost,
    });
  }

  private async _resolveStore(strictExternal = false): Promise<{
    kind: 'local' | 'external';
    adapter: VectorStoreAdapter;
  }> {
    const rag = await this._getRagSettings();
    if (!isExternalStore(rag.vectorStore)) {
      return { kind: 'local', adapter: this._pgVectorAdapter };
    }

    const signature = this._externalSignature(rag);
    if (this._externalKey !== signature) {
      // Settings changed — tear down the previous pool (remote pgvector) and rebuild.
      void this._externalAdapter?.close?.();
      this._externalAdapter = this._buildExternalAdapter(rag);
      this._externalKey = signature;
      this._externalProbed = null;
      this._externalProbeRetryAt = 0;
    }

    if (!this._externalAdapter) {
      if (strictExternal) {
        throw new Error(`${rag.vectorStore} vector store is not configured`);
      }
      return { kind: 'local', adapter: this._pgVectorAdapter };
    }

    // Cleanup must not silently fall back to the local store when the external
    // store is configured but unreachable: that would drop the delete instead of
    // letting the worker retry it.
    if (strictExternal) {
      return { kind: 'external', adapter: this._externalAdapter };
    }

    try {
      const retryDue =
        this._externalProbed === false && Date.now() >= this._externalProbeRetryAt;
      if (this._externalProbed === null || retryDue) {
        this._externalProbed = await this._externalAdapter.probe();
        // Cache a healthy store until the settings change, but only cache a
        // failure for a bounded window so recovery does not require a restart.
        this._externalProbeRetryAt = this._externalProbed
          ? 0
          : Date.now() + EXTERNAL_PROBE_RETRY_MS;
      }
      if (this._externalProbed) {
        return { kind: 'external', adapter: this._externalAdapter };
      }
      this._logger.warn(`${rag.vectorStore} selected but unreachable — falling back to pgvector/text`);
    } catch (err) {
      this._externalProbed = false;
      this._externalProbeRetryAt = Date.now() + EXTERNAL_PROBE_RETRY_MS;
      this._logger.warn(`${rag.vectorStore} store resolution failed: ` + (err as Error).message);
    }
    return { kind: 'local', adapter: this._pgVectorAdapter };
  }

  // An admin-triggered backfill is the recovery path for an external store that
  // was unreachable during an earlier run: forget the cached failure so the next
  // resolution probes the configured store again.
  private _resetExternalProbe(): void {
    this._externalProbed = null;
    this._externalProbeRetryAt = 0;
  }

  // §3.6 — BM25 (Okapi) arm fused with the vector arm via reciprocal-rank fusion
  // (@reaatech/hybrid-rag-retrieval). Org-scoped: BM25 only ever sees this org's chunk
  // rows. Returns null when the library is unavailable or there are no BM25 hits, so the
  // caller keeps its vector-only / text-only result unchanged (no regression).
  private async _bm25Fuse(
    organizationId: string,
    query: string,
    vectorHits: RagHit[],
    limit: number,
    brandProfileId?: string,
  ): Promise<RagHit[] | null> {
    try {
      const rows = await this._aiRagRepository.findChunksForBm25(organizationId, brandProfileId);
      if (!rows.length) return null;

      const { BM25Engine, reciprocalRankFusion } = await import('@reaatech/hybrid-rag-retrieval');
      const engine = new BM25Engine();
      engine.addDocuments(
        rows.map((r) => ({
          id: r.id,
          content: r.chunk || '',
          metadata: { sourceType: r.sourceType, sourceId: r.sourceId, text: r.chunk || '' },
        })),
      );
      const bm25 = engine.search(query, limit);
      if (!bm25.length) return null;

      const vectorResults = vectorHits.map((h, i) => ({
        chunkId: `v-${i}`,
        documentId: h.sourceId,
        content: h.text,
        score: h.score,
        source: 'vector' as const,
        metadata: { sourceType: h.sourceType, sourceId: h.sourceId, text: h.text },
      }));

      const fused: any[] = reciprocalRankFusion(vectorResults as any, bm25 as any);
      return fused.slice(0, limit).map((r) => ({
        text: String(r?.content ?? r?.metadata?.text ?? ''),
        sourceType: String(r?.metadata?.sourceType ?? ''),
        sourceId: String(r?.metadata?.sourceId ?? r?.documentId ?? ''),
        score: typeof r?.score === 'number' ? r.score : 0,
      }));
    } catch (err) {
      this._logger.warn('BM25 fusion unavailable, using vector-only results: ' + (err as Error).message);
      return null;
    }
  }

  async search(
    params: { organizationId: string; query: string; limit?: number; brandProfileId?: string },
  ): Promise<{ text: string; sourceType: string; sourceId: string; score: number }[]> {
    const enabled = await this._isRagEnabled(params.organizationId);
    if (!enabled) {
      throw new BadRequestException('RAG is not enabled for this organization');
    }

    if (!params.organizationId || !params.query) {
      throw new Error('search requires organizationId and query');
    }
    if (params.brandProfileId) {
      await this._brands.getBrandStrict(params.organizationId, params.brandProfileId);
    }

    const limit = params.limit || SEARCH_DEFAULT_LIMIT;
    const store = await this._resolveStore();
    let hits: RagHit[];

    if (store.kind === 'external') {
      try {
        const embeddings = await this._computeEmbeddings([params.query], params.organizationId);
        if (embeddings.length && embeddings[0]?.length) {
          const vectorHits = await store.adapter.search(
            params.organizationId,
            embeddings[0],
            limit,
            params.brandProfileId ? { brandProfileId: params.brandProfileId } : undefined,
          );
          const fused = await this._bm25Fuse(
            params.organizationId,
            params.query,
            vectorHits,
            limit,
            params.brandProfileId,
          );
          hits = (fused ?? vectorHits).slice(0, limit);
          return this._publicHits(hits, params.brandProfileId);
        }
      } catch (err) {
        this._logger.warn('Remote vector search failed, falling back to text: ' + (err as Error).message);
      }
      hits = await this._textSearch(params.organizationId, params.query, limit, params.brandProfileId);
      return this._publicHits(hits, params.brandProfileId);
    }

    const { pgvectorAvailable } = await this._ensureSideTable();

    if (pgvectorAvailable) {
      const vectorHits = await this._vectorSearch(
        params.organizationId,
        params.query,
        limit,
        params.brandProfileId,
      );
      const fused = await this._bm25Fuse(
        params.organizationId,
        params.query,
        vectorHits,
        limit,
        params.brandProfileId,
      );
      hits = (fused ?? vectorHits).slice(0, limit);
      return this._publicHits(hits, params.brandProfileId);
    }

    hits = await this._textSearch(params.organizationId, params.query, limit, params.brandProfileId);
    return this._publicHits(hits, params.brandProfileId);
  }

  private async _vectorSearch(
    organizationId: string,
    query: string,
    limit: number,
    brandProfileId?: string,
  ): Promise<{ text: string; sourceType: string; sourceId: string; score: number }[]> {
    try {
      const embeddings = await this._computeEmbeddings([query], organizationId);
      if (!embeddings.length || !embeddings[0] || embeddings[0].length === 0) {
        return this._textSearch(organizationId, query, limit, brandProfileId);
      }

      const queryVector = this._formatVector(embeddings[0]);

      return await this._aiRagRepository.vectorSearch(organizationId, queryVector, limit, brandProfileId);
    } catch (err) {
      this._logger.warn(`Vector search failed, falling back to text: ${(err as Error).message}`);
      return this._textSearch(organizationId, query, limit, brandProfileId);
    }
  }

  private async _textSearch(
    organizationId: string,
    query: string,
    limit: number,
    brandProfileId?: string,
  ): Promise<{ text: string; sourceType: string; sourceId: string; score: number }[]> {
    const terms = query
      .split(/\s+/)
      .filter((t) => t.length > 2)
      .slice(0, 5);

    if (terms.length === 0) {
      return this._aiRagRepository.textSearchRecent(organizationId, limit, brandProfileId);
    }

    return this._aiRagRepository.textSearchTerms(organizationId, terms, limit, brandProfileId);
  }

  async backfill(organizationId?: string, userId?: string, brandProfileId?: string): Promise<{ indexed: number }> {
    const enabled = await this._isRagEnabled(organizationId);
    if (!enabled) {
      throw new BadRequestException('RAG is not enabled for this organization');
    }

    if (!organizationId) {
      throw new Error('backfill requires a valid organizationId');
    }
    if (brandProfileId) {
      await this._brands.getBrandStrict(organizationId, brandProfileId);
    }

    // Re-probe the configured external store: an admin rerun is the recovery
    // path after an outage, and the previous run may have cached a failure.
    this._resetExternalProbe();

    let indexed = 0;

    const posts = await this._aiRagRepository.findPostsForBackfill(organizationId, brandProfileId);

    for (let i = 0; i < posts.length; i += BACKFILL_BATCH_SIZE) {
      const batch = posts.slice(i, i + BACKFILL_BATCH_SIZE);
      for (const post of batch) {
        const content = [post.title, post.description, post.content].filter(Boolean).join('\n\n');
        indexed += await this._backfillOne(organizationId, 'post', post.id, content, userId, brandProfileId);
      }
      this._logger.log(
        `Backfill: processed ${Math.min(i + BACKFILL_BATCH_SIZE, posts.length)}/${posts.length} posts (${indexed} indexed)`,
      );
    }

    if (brandProfileId) return { indexed };

    // §3.6 — also walk the org's media (alt-text / name) so semantic search covers the
    // media library, not just posts. Same batched + idempotent (contentHash) path.
    const media = await this._aiRagRepository.findMediaForBackfill(organizationId);

    for (let i = 0; i < media.length; i += BACKFILL_BATCH_SIZE) {
      const batch = media.slice(i, i + BACKFILL_BATCH_SIZE);
      for (const m of batch) {
        const content = [m.alt, m.name, m.originalName].filter(Boolean).join('\n\n');
        indexed += await this._backfillOne(organizationId, 'media', m.id, content, userId, brandProfileId);
      }
      this._logger.log(
        `Backfill: processed ${Math.min(i + BACKFILL_BATCH_SIZE, media.length)}/${media.length} media (${indexed} indexed)`,
      );
    }

    return { indexed };
  }

  // Indexes one source for backfill: skips empties, skips unchanged content
  // (including an unchanged text-only row under the same embedding
  // configuration), unless the source is dead-lettered or a plain-hash row has
  // no stored vectors, and tags embedding spend with scope='backfill' + the
  // initiating admin (userId).
  private async _backfillOne(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    content: string,
    userId?: string,
    brandProfileId?: string,
  ): Promise<number> {
    if (!content || !content.trim()) return 0;

    const chunks = this._chunkText(content);
    if (chunks.length === 0) return 0;

    const cfg = await this._aiModelProvider.resolveConfigForScope('utility', organizationId);
    const budgetCheck = await this._budget.checkBudget('backfill', organizationId, cfg?.providerId, { checkOnly: true });
    if (!budgetCheck.allowed) {
      throw new BudgetExceeded(budgetCheck.reason || 'Budget exceeded', 'backfill', organizationId);
    }

    const allContent = chunks.join('\n---CHUNK---\n');
    const contentHash = this._simpleHash(allContent);
    const storedSourceId = this._storedSourceId(sourceId, brandProfileId);

    const existing = await this._aiRagRepository.findContentHash(
      organizationId,
      sourceType,
      storedSourceId,
    );

    let retryingDeadLetter = false;
    if (
      existing &&
      (await this._isContentUnchanged(organizationId, contentHash, existing.contentHash))
    ) {
      const isPlainHash = existing.contentHash === contentHash;
      // A dead-lettered source already committed its stored hash before the
      // failed store write. Re-running the backfill must retry it instead of
      // treating the same text as unchanged.
      retryingDeadLetter = await this._hasDeadLetter({
        organizationId,
        sourceType,
        sourceId: storedSourceId,
        brandProfileId,
      });
      if (!retryingDeadLetter) {
        if (!isPlainHash) {
          // Reconcile an older external generation left behind by a pre-fix
          // text-only replacement before taking the unchanged-content skip.
          await this._reconcileTextOnlyExternal(organizationId, sourceType, storedSourceId);
          return 0;
        }
        // Legacy rows were hashed while embedding resolution was broken, so a
        // matching plain hash can still have no vectors. Re-embed those once; a
        // source that already has vectors (or whose store cannot be checked)
        // keeps the skip.
        if (await this._hasStoredVectors(organizationId, sourceType, storedSourceId)) {
          return 0;
        }
        this._logger.log(
          `Backfill: re-indexing ${sourceType}:${storedSourceId} because its chunks have no vectors`,
        );
      }
    }

    const indexVersion = await this._aiRagRepository.allocateSourceVersion(
      organizationId,
      sourceType,
      storedSourceId,
    );

    let applied: boolean;
    try {
      applied = await this._doIndex(organizationId, sourceType, storedSourceId, chunks, contentHash, indexVersion, 'backfill', userId, brandProfileId);
    } catch (err) {
      // A dead-lettered source that still fails must not abort the rest of the
      // backfill. Its dead letter stays, so the Knowledge page keeps warning.
      if (!retryingDeadLetter || err instanceof BudgetExceeded) throw err;
      this._logger.warn(
        `RAG backfill retry of dead-lettered ${sourceType}:${storedSourceId} failed: ${(err as Error).message}`,
      );
      return 0;
    }
    if (applied) {
      await this._clearDeadLetterForSource({
        organizationId,
        sourceType,
        sourceId: storedSourceId,
        brandProfileId,
        indexVersion,
      });
    }
    return 1;
  }

  // A matching content hash normally means the source is fully indexed. Ask the
  // active store whether it actually has vectors so legacy sources written while
  // embeddings always failed are re-embedded instead of skipped forever.
  private async _hasStoredVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<boolean> {
    try {
      const rag = await this._getRagSettings();
      const store = await this._resolveStore();
      if (store.kind === 'local') {
        // An external store is configured but _resolveStore() fell back to local
        // because it is unreachable or incompletely configured. Local rows for a
        // source indexed while the external store was active legitimately have no
        // embeddings, so consulting them would re-embed the whole organization
        // into the local store. Fail open like an external presence-check error:
        // keep the hash skip until the store recovers and the backfill is rerun.
        if (isExternalStore(rag.vectorStore)) return true;
        // Ensure the side table exists at the configured dimension before the
        // presence query, and treat "pgvector unavailable" as already skipped:
        // re-indexing cannot add vectors there.
        const { pgvectorAvailable } = await this._ensureSideTable();
        if (!pgvectorAvailable) return true;
        return await this._aiRagRepository.sourceHasVectors(
          organizationId,
          sourceType,
          sourceId,
        );
      }
      return await store.adapter.hasSourceVectors(organizationId, sourceType, sourceId);
    } catch (err) {
      // Fail open: a transient presence-check failure must not force every
      // backfill to re-embed the whole organization.
      this._logger.warn(
        `RAG vector presence check failed for ${sourceType}:${sourceId}: ${(err as Error).message}`,
      );
      return true;
    }
  }

  async testConnection(settings: RagSettings): Promise<{ ok: boolean; error?: string }> {
    if (isExternalStore(settings.vectorStore)) {
      // Required-field guards with friendly messages before probing.
      if (settings.vectorStore === 'qdrant' && !settings.qdrantUrl) {
        return { ok: false, error: 'Qdrant URL is required' };
      }
      if (settings.vectorStore === 'pgvector-remote' && !settings.pgUrl) {
        return { ok: false, error: 'PostgreSQL connection string is required' };
      }
      if (
        settings.vectorStore === 'pinecone' &&
        (!settings.pineconeApiKey || !(settings.pineconeHost || settings.pineconeIndex))
      ) {
        return { ok: false, error: 'Pinecone API key and index (or host) are required' };
      }
      const adapter = this._buildExternalAdapter(settings);
      if (!adapter) {
        return { ok: false, error: 'Missing required settings for the selected store' };
      }
      try {
        const ok = await adapter.probe();
        return ok ? { ok: true } : { ok: false, error: 'Vector store unreachable' };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      } finally {
        // Tear down any transient pool (remote pgvector) opened for the probe.
        void adapter.close?.();
      }
    }

    const ok = await this._pgVectorAdapter.probe();
    return ok
      ? { ok: true }
      : { ok: false, error: 'pgvector extension is not available in PostgreSQL' };
  }

  onModuleInit(): void {
    // The liveness key must exist before the first pop: peers use it to tell
    // this worker's in-flight list from a crashed worker's leftover list.
    this._startHeartbeat();
    // Recovery is best-effort and must not block application boot when Redis is
    // unreachable. The worker starts once recovery has finished (or failed).
    this._recoveryPromise = this._recoverOrphanedJobs(true)
      .catch((err) => {
        this._logger.warn(`RAG worker recovery failed: ${(err as Error).message}`);
      })
      .finally(() => {
        this._startWorker();
        this._startRecoveryTimer();
      });
  }

  async onModuleDestroy(): Promise<void> {
    this._shuttingDown = true;
    this._workerRunning = false;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = undefined;
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = undefined;
    }
    if (this._recoveryTimer) {
      clearInterval(this._recoveryTimer);
      this._recoveryTimer = undefined;
    }

    // Stop taking new jobs, then give the one in flight a bounded chance to
    // finish. Only after the job settles (or is safely requeued) may the
    // worker's connection close: closing it first would leave the item in the
    // worker's processing list with no lrem/requeue.
    const inFlight = this._inFlightItem;
    const drained = inFlight ? await this._waitForInFlight(this._shutdownGraceMs) : true;
    if (!drained && inFlight) {
      try {
        await this._requeue(inFlight);
        this._logger.warn(
          `RAG worker shutdown timed out after ${this._shutdownGraceMs}ms; requeued ${this._sourceLabel(inFlight)}`,
        );
      } catch (err) {
        this._logger.error(
          `RAG worker shutdown could not requeue the in-flight job: ${(err as Error).message}`,
        );
      }
    }

    // Closing the duplicate client unblocks any in-flight BRPOP so the worker
    // loop can exit instead of hanging on shutdown.
    try {
      await this._workerRedis.quit();
    } catch {
      // Ignore shutdown races.
    }
    if (drained) {
      try {
        await this._workerPromise;
      } catch {
        // Ignore worker errors during shutdown.
      }
    } else {
      // The job is still running and has already been requeued. Do not block
      // shutdown on it; the process is about to exit.
      void this._workerPromise?.catch(() => undefined);
    }
  }

  private _workerRunning = false;
  private _shuttingDown = false;
  private _workerDelayMs = 2000;
  private _shutdownGraceMs = 15_000;
  private _restartTimer?: ReturnType<typeof setTimeout>;
  private _heartbeatTimer?: ReturnType<typeof setInterval>;
  private _recoveryTimer?: ReturnType<typeof setInterval>;
  private _inFlightItem: string | null = null;
  private _inFlightDone: Promise<void> = Promise.resolve();
  private _markInFlightDone: (() => void) | null = null;
  private readonly _workerId = randomUUID();
  private readonly _QUEUE_KEY = 'rag:index:queue';
  private readonly _LEGACY_PROCESSING_KEY = 'rag:index:processing';
  private readonly _PROCESSING_PREFIX = 'rag:index:processing:worker:';
  private readonly _PROCESSING_KEY = `${this._PROCESSING_PREFIX}${this._workerId}`;
  private readonly _WORKER_KEY_PREFIX = 'rag:index:worker:';
  private readonly _WORKER_KEY = `${this._WORKER_KEY_PREFIX}${this._workerId}`;
  private readonly _WORKER_KEY_TTL_SEC = 30;
  private readonly _HEARTBEAT_INTERVAL_MS = 10_000;
  private readonly _RECOVERY_INTERVAL_MS = 60_000;
  private readonly _DELAYED_KEY = 'rag:index:delayed';
  private readonly _DEAD_LETTER_KEY_PREFIX = 'rag:index:dead-letter:';
  // Pre-v2 single deployment-wide hash. Kept for O(1) reads/clears of entries
  // written by older replicas during a rolling deploy; never scanned.
  private readonly _LEGACY_DEAD_LETTER_KEY = 'rag:index:dead-letter';
  private readonly _RECOVERY_LOCK_KEY = 'rag:index:processing:recovery';
  private readonly _RECOVERY_LOCK_TTL_SEC = 30;
  private readonly _workerRedis = ioRedis.duplicate();
  private _workerPromise?: Promise<void>;
  private _recoveryPromise?: Promise<void>;

  // Every worker owns a private processing list and a short-lived liveness
  // key. A crashed or stopped worker's key expires, which lets a peer tell its
  // leftover list apart from a live worker's in-flight job. Recovery requeues
  // only lists whose liveness key is gone, so a rolling deploy or scale-out
  // never requeues work another replica is still running.
  private _startHeartbeat(): void {
    const renew = () => {
      ioRedis
        .set(this._WORKER_KEY, '1', 'EX', this._WORKER_KEY_TTL_SEC)
        .catch((err) => {
          this._logger.warn(`RAG worker heartbeat failed: ${(err as Error).message}`);
        });
    };
    renew();
    this._heartbeatTimer = setInterval(renew, this._HEARTBEAT_INTERVAL_MS);
    this._heartbeatTimer.unref?.();
  }

  private _startRecoveryTimer(): void {
    if (this._recoveryTimer || this._shuttingDown) return;
    this._recoveryTimer = setInterval(() => {
      // A worker that crashed moments before a fast restart still had a live
      // liveness key at boot, so boot recovery skipped its list. Keep sweeping:
      // a crashed replica never runs boot recovery itself.
      this._recoverOrphanedJobs(false).catch((err) => {
        this._logger.warn(`RAG worker recovery failed: ${(err as Error).message}`);
      });
    }, this._RECOVERY_INTERVAL_MS);
    this._recoveryTimer.unref?.();
  }

  private async _orphanedProcessingKeys(): Promise<string[]> {
    const orphaned: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await ioRedis.scan(
        cursor,
        'MATCH',
        `${this._PROCESSING_PREFIX}*`,
        'COUNT',
        100,
      );
      cursor = next;
      for (const key of keys) {
        if (key === this._PROCESSING_KEY) continue;
        const workerId = key.slice(this._PROCESSING_PREFIX.length);
        if (!workerId) continue;
        if (await ioRedis.exists(`${this._WORKER_KEY_PREFIX}${workerId}`)) continue;
        orphaned.push(key);
      }
    } while (cursor !== '0');
    return orphaned;
  }

  // Recovery runs on the shared client: the periodic sweep overlaps the worker's
  // BRPOPLPUSH, and a command sent on the blocked worker connection waits for
  // the pop to time out. SCAN, EXISTS and RPOPLPUSH never block, so the shared
  // client is safe.
  //
  // Move orphaned processing items back to the queue. The short distributed
  // lock keeps the sweep single-flight, so concurrent recoverers do not drain
  // the same processing list. Requeued jobs are idempotent: versioned index
  // writes no-op when a newer submission won, and versioned deletes only touch
  // points at or below their captured version.
  private async _recoverOrphanedJobs(includeLegacy = false): Promise<void> {
    let owner: string | null;
    try {
      owner = await acquireLockWithOwner(this._RECOVERY_LOCK_KEY, this._RECOVERY_LOCK_TTL_SEC);
    } catch (err) {
      this._logger.warn(`RAG worker recovery lock failed: ${(err as Error).message}`);
      return;
    }
    if (!owner) {
      this._logger.debug('RAG worker recovery skipped: another replica holds the lock');
      return;
    }

    try {
      const orphaned = await this._orphanedProcessingKeys();
      const keys = includeLegacy
        ? [this._LEGACY_PROCESSING_KEY, ...orphaned]
        : orphaned;
      let requeued = 0;
      for (const key of keys) {
        for (;;) {
          const item = await ioRedis.rpoplpush(key, this._QUEUE_KEY);
          if (!item) break;
          requeued += 1;
        }
      }
      if (requeued > 0) {
        this._logger.warn(
          `Requeued ${requeued} RAG index job(s) left in an orphaned processing list by a previous run`,
        );
      }
    } catch (err) {
      this._logger.warn(`RAG worker recovery failed: ${(err as Error).message}`);
    } finally {
      try {
        await releaseLock(this._RECOVERY_LOCK_KEY, owner);
      } catch {
        // The lock TTL will reclaim it.
      }
    }
  }

  private async _startWorker(): Promise<void> {
    if (this._workerRunning || this._shuttingDown) return;
    this._workerRunning = true;

    // Drain the queue on a dedicated duplicate Redis client using a blocking
    // list command. This removes the tight non-blocking poll loop on the shared
    // ioRedis client that could stall pipelined commands such as the throttler.
    this._workerPromise = this._runWorker().catch((err) => {
      this._logger.error(`RAG worker crashed: ${err.message}`);
      this._workerRunning = false;
      if (this._shuttingDown) return;
      this._restartTimer = setTimeout(() => {
        this._restartTimer = undefined;
        this._startWorker();
      }, 10_000);
      this._restartTimer.unref?.();
    });
  }

  private _beginInFlight(item: string): void {
    this._inFlightItem = item;
    this._inFlightDone = new Promise<void>((resolve) => {
      this._markInFlightDone = resolve;
    });
  }

  private _endInFlight(): void {
    this._inFlightItem = null;
    const resolve = this._markInFlightDone;
    this._markInFlightDone = null;
    resolve?.();
  }

  private async _waitForInFlight(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this._inFlightDone.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Used for shutdown and recovery: put the item back at the head of the queue
  // without consuming an attempt. Failure handling uses _scheduleRetry instead.
  // Push before removing from processing: if the process dies or Redis fails in
  // between, recovery may requeue a duplicate, but the job is never in neither
  // list. Duplicates are safe because jobs are versioned/idempotent.
  private async _requeue(item: string): Promise<void> {
    await this._workerRedis.lpush(this._QUEUE_KEY, item);
    await this._workerRedis.lrem(this._PROCESSING_KEY, 1, item);
  }

  private _sourceLabel(item: string | RagQueueJob | undefined): string {
    if (!item) return 'unknown item';
    try {
      const job = typeof item === 'string' ? JSON.parse(item) : item;
      return `${job.sourceType}:${job.sourceId}`;
    } catch {
      return 'unknown item';
    }
  }

  private _retryDelayMs(attempt: number): number {
    return Math.min(
      RAG_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
      RAG_RETRY_MAX_DELAY_MS,
    );
  }

  private _deadLetterField(job: {
    kind?: string;
    organizationId: string;
    sourceType: string;
    sourceId: string;
    brandProfileId?: string;
  }): string {
    return [
      job.kind ?? 'index',
      job.organizationId,
      job.sourceType,
      job.sourceId,
      job.brandProfileId ?? '',
    ].join(':');
  }

  private _deadLetterKey(organizationId: string): string {
    return `${this._DEAD_LETTER_KEY_PREFIX}${organizationId || 'unknown'}`;
  }

  private _truncateError(message: string): string {
    return message.length > RAG_DEAD_LETTER_MAX_ERROR_CHARS
      ? `${message.slice(0, RAG_DEAD_LETTER_MAX_ERROR_CHARS)}…`
      : message;
  }

  // Move jobs whose backoff has elapsed from the delayed sorted set back to the
  // runnable queue. ZRANGEBYSCORE is only a candidate list: each member is
  // claimed atomically with the Lua script so two replicas reading the same due
  // member cannot both enqueue it.
  private async _promoteDueJobs(): Promise<void> {
    const now = Date.now();
    const due = (await this._workerRedis.zrangebyscore(
      this._DELAYED_KEY,
      '-inf',
      now,
      'LIMIT',
      0,
      RAG_PROMOTE_BATCH_SIZE,
    )) as string[];
    for (const item of due) {
      await this._workerRedis.eval(
        RAG_PROMOTE_DUE_JOB_SCRIPT,
        2,
        this._DELAYED_KEY,
        this._QUEUE_KEY,
        item,
        String(now),
      );
    }
  }

  private async _scheduleRetry(
    item: string,
    job: RagQueueJob,
    attempt: number,
    err: Error,
  ): Promise<void> {
    const delay = this._retryDelayMs(attempt);
    const next = JSON.stringify({
      ...job,
      attempts: attempt,
      lastError: this._truncateError(err.message),
      lastFailedAt: new Date().toISOString(),
    });
    // zadd before lrem: if the process dies between the two, recovery later moves
    // the processing copy back to the queue and the job simply runs twice.
    await this._workerRedis.zadd(this._DELAYED_KEY, Date.now() + delay, next);
    await this._workerRedis.lrem(this._PROCESSING_KEY, 1, item);
    // Removal and reconciliation-prune jobs retry until the store accepts the
    // delete and never dead-letter, so they have no attempt cap to report.
    const attemptLabel =
      job.kind === 'delete-source' || job.kind === 'prune-source'
        ? `attempt ${attempt}`
        : `attempt ${attempt}/${RAG_MAX_JOB_ATTEMPTS}`;
    this._logger.warn(
      `RAG worker will retry ${job.sourceType}:${job.sourceId} in ${delay}ms ` +
        `(${attemptLabel}) after: ${err.message}`,
    );
  }

  private async _deadLetter(
    item: string,
    job: RagQueueJob | undefined,
    attempt: number,
    err: Error,
  ): Promise<void> {
    const entry: RagDeadLetterEntry = {
      organizationId: job?.organizationId ?? '',
      sourceType: job?.sourceType ?? 'unknown',
      sourceId: job?.sourceId ?? 'unknown',
      brandProfileId: job?.brandProfileId,
      kind: job?.kind ?? 'index',
      indexVersion:
        job?.indexVersion !== undefined && job?.indexVersion !== null
          ? String(job.indexVersion)
          : undefined,
      attempts: attempt,
      lastError: this._truncateError(err.message),
      lastFailedAt: new Date().toISOString(),
    };
    // Write the durable dead letter before dropping the processing copy. The
    // compare-and-set and TTL/trim run in one Redis script: a newer
    // generation's warning is kept when a delayed older job also exhausts
    // retries, and a failed bound sweep cannot strand the processing copy. If
    // the write fails the item stays in processing for recovery; if only lrem
    // fails the same request is retried and updates the same registry field.
    await this._applyDeadLetterOp(
      this._workerRedis,
      [this._deadLetterKey(entry.organizationId)],
      'set',
      this._deadLetterField(entry),
      job?.indexVersion,
      JSON.stringify(entry),
    );
    await this._workerRedis.lrem(this._PROCESSING_KEY, 1, item);
    this._logger.error(
      `RAG worker dead-lettered ${entry.sourceType}:${entry.sourceId} after ` +
        `${attempt} attempt(s): ${err.message}`,
    );
  }

  private async _handleJobFailure(
    item: string,
    job: RagQueueJob | undefined,
    err: Error,
  ): Promise<void> {
    const attempt = Number(job?.attempts ?? 0) + 1;
    // A removal or reconciliation-prune job must never be dropped: the local
    // rows are already gone or point at text-only content while the external
    // store still holds orphaned points with their text payload, so dropping it
    // keeps deleted or replaced content searchable. It costs no embeddings, so
    // it retries at the capped backoff indefinitely.
    if (job?.kind === 'delete-source' || job?.kind === 'prune-source') {
      await this._scheduleRetry(item, job, attempt, err);
      return;
    }
    if (!job || attempt >= RAG_MAX_JOB_ATTEMPTS) {
      await this._deadLetter(item, job, attempt, err);
      return;
    }
    await this._scheduleRetry(item, job, attempt, err);
  }

  // Atomic compare-and-set/delete in Redis: a slower job can neither downgrade
  // a newer dead-letter generation nor delete a warning written concurrently.
  // Writes target only the per-org key; clears cover the per-org key and the
  // legacy global key atomically so entries from older replicas still clear.
  private async _applyDeadLetterOp(
    client: { eval: typeof ioRedis.eval },
    keys: string[],
    op: 'set' | 'clear',
    field: string,
    indexVersion: bigint | string | number | null | undefined,
    value = '',
  ): Promise<boolean> {
    const version =
      indexVersion === undefined || indexVersion === null || indexVersion === ''
        ? '0'
        : String(indexVersion);
    const ttl = op === 'set' ? String(RAG_DEAD_LETTER_TTL_SEC) : '0';
    const maxEntries = op === 'set' ? String(RAG_DEAD_LETTER_MAX_ENTRIES) : '0';
    const result = await client.eval(
      RAG_DEAD_LETTER_LUA,
      keys.length,
      ...keys,
      op,
      field,
      version,
      value,
      ttl,
      maxEntries,
    );
    return Number(result) === 1;
  }

  private _deadLetterClearKeys(job: { organizationId: string }): string[] {
    return [this._deadLetterKey(job.organizationId), this._LEGACY_DEAD_LETTER_KEY];
  }

  // A successful retry clears the failure record for that source, so a stale
  // dead letter does not keep warning the user after content is indexed again.
  private async _clearDeadLetter(job: RagQueueJob): Promise<void> {
    if (!job.organizationId || !job.sourceType || !job.sourceId) return;
    try {
      await this._applyDeadLetterOp(
        this._workerRedis,
        this._deadLetterClearKeys(job),
        'clear',
        this._deadLetterField(job),
        job.indexVersion,
      );
    } catch (err) {
      this._logger.warn(`RAG worker could not clear the dead letter: ${(err as Error).message}`);
    }
  }

  // Request-path callers (backfill, delete) index directly
  // instead of through the worker, so they clear the entry themselves. Use the
  // shared client: the worker's duplicate may be blocked in BRPOPLPUSH.
  private async _clearDeadLetterForSource(job: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    brandProfileId?: string;
    indexVersion?: bigint | string;
  }): Promise<void> {
    if (!job.organizationId || !job.sourceType || !job.sourceId) return;
    try {
      await this._applyDeadLetterOp(
        ioRedis,
        this._deadLetterClearKeys(job),
        'clear',
        this._deadLetterField(job),
        job.indexVersion,
      );
    } catch (err) {
      this._logger.warn(`RAG could not clear the dead letter: ${(err as Error).message}`);
    }
  }

  // A dead-lettered index job has already committed its content hash locally,
  // so re-saving the same text would otherwise look unchanged and never retry.
  // Read through the shared client: this runs on the request path, where the
  // worker's duplicate connection may be blocked in BRPOPLPUSH.
  private async _hasDeadLetter(job: {
    kind?: string;
    organizationId: string;
    sourceType: string;
    sourceId: string;
    brandProfileId?: string;
  }): Promise<boolean> {
    if (!job.organizationId || !job.sourceType || !job.sourceId) return false;
    try {
      const field = this._deadLetterField(job);
      if ((await ioRedis.hexists(this._deadLetterKey(job.organizationId), field)) === 1) {
        return true;
      }
      // Fall back to the legacy global hash with an O(1) field lookup so a
      // dead-lettered source written before the per-org split still retries.
      return (await ioRedis.hexists(this._LEGACY_DEAD_LETTER_KEY, field)) === 1;
    } catch (err) {
      this._logger.debug(`RAG dead-letter check failed: ${(err as Error).message}`);
      return false;
    }
  }

  private async _runWorker(): Promise<void> {
    while (this._workerRunning) {
      try {
        await this._promoteDueJobs();
      } catch (err) {
        if (!this._workerRunning) return;
        this._logger.error(
          `RAG worker could not promote delayed jobs: ${(err as Error).message}`,
        );
        await new Promise((r) => setTimeout(r, this._workerDelayMs));
        continue;
      }

      let item: string | null = null;
      try {
        item = await this._workerRedis.brpoplpush(
          this._QUEUE_KEY,
          this._PROCESSING_KEY,
          5,
        );
      } catch (err) {
        if (!this._workerRunning) return;
        this._logger.error(
          `RAG worker Redis error: ${(err as Error).message}`,
        );
        await new Promise((r) => setTimeout(r, this._workerDelayMs));
        continue;
      }

      if (!item) {
        // Timeout expired with no work; loop back and check _workerRunning.
        continue;
      }

      if (this._shuttingDown) {
        // Shutdown began while we were blocked in BRPOPLPUSH. Do not start the
        // popped job: it stays in this worker's processing list, and recovery
        // requeues it once this worker's liveness key expires.
        return;
      }

      this._beginInFlight(item);
      let job: RagQueueJob | undefined;
      try {
        try {
          job = JSON.parse(item);
        } catch (err) {
          // A poison payload can never succeed. Dead-letter it immediately
          // instead of spinning on it forever.
          await this._deadLetter(item, undefined, 1, err as Error);
          continue;
        }

        let applied = true;
        if (job.kind === 'delete-source') {
          // Removal jobs are idempotent. Jobs queued before versioning existed
          // have no indexVersion and keep the unfiltered delete; newer jobs only
          // remove points at or below the version allocated by deleteItem.
          const deleteVersion =
            job.indexVersion !== undefined && job.indexVersion !== null
              ? BigInt(job.indexVersion)
              : undefined;
          await this._removeSourceVectors(
            job.organizationId,
            job.sourceType,
            job.sourceId,
            deleteVersion,
          );
        } else if (job.kind === 'prune-source') {
          // Reconciliation prune retries only remove points older than the
          // fixed fence version captured by the failed unchanged-save path, so
          // newer generations written while retries are pending are preserved.
          const pruneVersion =
            job.indexVersion !== undefined && job.indexVersion !== null
              ? BigInt(job.indexVersion)
              : BigInt(0);
          await this._pruneSourceVectorsBelow(
            job.organizationId,
            job.sourceType,
            job.sourceId,
            pruneVersion,
          );
        } else {
          // Jobs queued before this fix have no captured version. Treat them as
          // the oldest possible submission (version 0) instead of allocating a
          // fresh version while processing: a pre-deploy job must never outrank a
          // submission made after the upgrade. With no version row it still
          // applies (as it did before this fix); once any version row exists, it
          // came from a post-upgrade submission and wins.
          const indexVersion =
            job.indexVersion !== undefined && job.indexVersion !== null
              ? BigInt(job.indexVersion)
              : BigInt(0);
          applied = await this._doIndex(
            job.organizationId,
            job.sourceType,
            job.sourceId,
            job.chunks ?? [],
            job.contentHash ?? '',
            indexVersion,
            'utility',
            undefined,
            job.brandProfileId,
          );
        }
        await this._workerRedis.lrem(this._PROCESSING_KEY, 1, item);
        if (applied) await this._clearDeadLetter(job);
      } catch (err) {
        this._logger.error(
          `RAG worker failed for ${this._sourceLabel(job ?? item)}: ${(err as Error).message}`,
        );
        await this._handleJobFailure(item, job, err as Error);
      } finally {
        this._endInFlight();
      }
    }
  }

  enqueueIndexJob(params: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    content: string;
    brandProfileId?: string;
  }): void {
    this.indexContent(params).catch((err) => {
      this._logger.error(
        `[RAG] indexContent failed for ${params.sourceType}:${params.sourceId}`,
        { error: (err as Error).message },
      );
    });
  }

  private _simpleHash(str: string): string {
    return createHash('sha256').update(str).digest('hex');
  }

  // A text-only source has no vectors by design, so its committed content hash
  // also records the embedding configuration that produced it. The suffix can
  // never be produced from content alone, so no caller mistakes a text-only row
  // for a vectorized one.
  private _textOnlyContentHash(contentHash: string, signature: string): string {
    return `${contentHash}:text-only:${signature}`;
  }

  // The stored signature for `contentHash`, or null when the stored hash is a
  // plain (vectorized) hash or belongs to different content.
  private _storedTextOnlySignature(storedHash: string, contentHash: string): string | null {
    const prefix = `${contentHash}:text-only`;
    if (!storedHash.startsWith(prefix)) return null;
    // Legacy bare `:text-only` rows yield '' and therefore re-index once.
    return storedHash.slice(prefix.length).replace(/^:/, '');
  }

  // Cheap (no provider request) identity of the embedding configuration. A
  // change — a model being configured, the vector-store dimension changing, the
  // provider switching — is the only reason a text-only source can now gain
  // vectors.
  private async _embeddingConfigSignature(organizationId: string): Promise<string> {
    try {
      const rag = await this._getRagSettings();
      const dimension = rag.embeddingDimension || DEFAULT_EMBEDDING_DIMENSION;
      const resolved = await this._aiModelProvider.resolveEmbeddingModel('utility', organizationId, {
        modelId: rag.embeddingModel,
        dimension,
      });
      return resolved
        ? `${resolved.providerId}/${resolved.modelId}@${dimension}`
        : `none@${dimension}`;
    } catch {
      // A failed probe must never make a source look indexed forever: `unknown`
      // signatures never compare equal, so the next run retries it.
      return 'unknown';
    }
  }

  /**
   * True when the stored hash still covers this exact content for the current
   * embedding configuration. A text-only row is unchanged only while the
   * configuration that produced it is unchanged; otherwise a backfill/save
   * re-indexes it so it can gain vectors.
   */
  private async _isContentUnchanged(
    organizationId: string,
    contentHash: string,
    storedHash: string | null | undefined,
  ): Promise<boolean> {
    if (!storedHash) return false;
    if (storedHash === contentHash) return true;

    const storedSignature = this._storedTextOnlySignature(storedHash, contentHash);
    if (!storedSignature || storedSignature === 'unknown') return false;
    return storedSignature === (await this._embeddingConfigSignature(organizationId));
  }

  private async _isRagEnabled(organizationId?: string): Promise<boolean> {
    const ragSettings = await this._getRagSettings();
    if (!ragSettings.enabled) return false;
    if (!organizationId) return true;
    const org = await this._aiRagRepository.getOrgRagEnabled(organizationId);
    return org?.ragEnabled !== false;
  }

  async setOrgRagEnabled(organizationId: string, enabled: boolean | null) {
    return this._aiRagRepository.setOrgRagEnabled(organizationId, enabled);
  }

  /**
   * Indexes the org's top-performing posts into RAG so the "write like our best
   * posts" feature can retrieve them by semantic similarity. Returns the number
   * of newly indexed sources.
   */
  async indexTopPerformingPosts(
    organizationId: string,
    limit: number = 10,
    userId?: string,
  ): Promise<{ indexed: number }> {
    const enabled = await this._isRagEnabled(organizationId);
    if (!enabled) {
      throw new BadRequestException('RAG is not enabled for this organization');
    }

    const posts = await this._aiRagRepository.findTopPerformingPosts(organizationId, limit);
    let indexed = 0;

    for (const post of posts) {
      const content = [post.title, post.description, post.content].filter(Boolean).join('\n\n');
      if (!content.trim()) continue;

      const chunks = this._chunkText(content);
      if (chunks.length === 0) continue;

      const allContent = chunks.join('\n---CHUNK---\n');
      const contentHash = this._simpleHash(allContent);

      const existing = await this._aiRagRepository.findContentHash(
        organizationId,
        'brand_memory',
        post.id,
      );

      if (
        existing &&
        (await this._isContentUnchanged(organizationId, contentHash, existing.contentHash))
      ) {
        const isPlainHash = existing.contentHash === contentHash;
        if (!isPlainHash) {
          // Reconcile an older external generation left behind by a pre-fix
          // text-only replacement before taking the unchanged-content skip.
          await this._reconcileTextOnlyExternal(organizationId, 'brand_memory', post.id);
          continue;
        }
        // Legacy brand-memory rows were hashed while embeddings always failed,
        // so a matching plain hash can still have no vectors. Re-embed those on
        // an explicit reindex; a source with vectors (or whose store cannot be
        // checked) keeps the skip.
        if (await this._hasStoredVectors(organizationId, 'brand_memory', post.id)) {
          continue;
        }
        this._logger.log(
          `Brand memory: re-indexing brand_memory:${post.id} because its chunks have no vectors`,
        );
      }

      const indexVersion = await this._aiRagRepository.allocateSourceVersion(
        organizationId,
        'brand_memory',
        post.id,
      );

      await this._doIndex(organizationId, 'brand_memory', post.id, chunks, contentHash, indexVersion, 'brand_memory', userId);
      indexed++;
    }

    return { indexed };
  }

  /**
   * Performs a RAG search scoped to "brand_memory" sources — the org's
   * top-performing post content. Used by the "write like our best posts"
   * feature to retrieve relevant snippets.
   */
  async searchBrandMemory(
    organizationId: string,
    query: string,
    limit: number = 5,
    brandProfileId?: string,
  ): Promise<{ text: string; sourceType: string; sourceId: string; score: number }[]> {
    const enabled = await this._isRagEnabled(organizationId);
    if (!enabled) {
      throw new BadRequestException('RAG is not enabled for this organization');
    }

    if (!organizationId || !query) {
      throw new Error('searchBrandMemory requires organizationId and query');
    }

    const allResults = await this.search({
      organizationId,
      query,
      limit: limit * 3,
      brandProfileId,
    });

    return allResults
      .filter((r) => r.sourceType === 'brand_memory')
      .slice(0, limit);
  }

  private async _getDeadLetters(
    organizationId: string,
    brandProfileId?: string,
    unassigned = false,
  ): Promise<RagDeadLetterEntry[]> {
    try {
      // Request path (`GET /rag/status`, `/rag/settings`, reindex tool): use the
      // shared client, never the worker's duplicate that can be blocked in
      // BRPOPLPUSH for up to 5 s per call. Read only this org's bounded hash,
      // never a deployment-wide registry.
      const values = (await ioRedis.hvals(this._deadLetterKey(organizationId))) as string[];
      return values
        .map((value) => {
          try {
            return JSON.parse(value) as RagDeadLetterEntry;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is RagDeadLetterEntry => !!entry && entry.organizationId === organizationId)
        .filter((entry) =>
          brandProfileId
            ? entry.brandProfileId === brandProfileId
            : unassigned
              ? !entry.brandProfileId
              : true,
        );
    } catch (err) {
      this._logger.warn(`RAG dead-letter status unavailable: ${(err as Error).message}`);
      return [];
    }
  }

  async getStatus(organizationId: string, brandProfileId?: string, unassigned = false): Promise<{
    enabled: boolean;
    globalEnabled: boolean;
    organizationEnabled: boolean | null;
    indexedItems: number;
    lastIndexed: string | null;
    embeddingModel: string;
    vectorStore: string;
    failedJobs: number;
    failedSources: Array<{
      sourceType: string;
      sourceId: string;
      attempts: number;
      lastFailedAt: string | null;
    }>;
  }> {
    if (!organizationId) {
      throw new Error('getStatus requires a valid organizationId');
    }
    if (brandProfileId) await this._brands.getBrandOwnedStrict(organizationId, brandProfileId);

    const [rag, org, entries, deadLetters] = await Promise.all([
      this._getRagSettings(),
      this._aiRagRepository.getOrgRagEnabled(organizationId),
      this._aiRagRepository.getOrgContentIndexEntries(organizationId, brandProfileId, unassigned),
      this._getDeadLetters(organizationId, brandProfileId, unassigned),
    ]);
    const enabled = rag.enabled && org?.ragEnabled !== false;
    const lastIndexed = entries.length > 0
      ? entries.reduce((latest, e) =>
        new Date(e.updatedAt) > new Date(latest.updatedAt) ? e : latest,
      ).updatedAt.toISOString()
      : null;

    const embedding = await this._aiModelProvider.resolveEmbeddingModel(
      'utility',
      organizationId,
      {
        modelId: rag.embeddingModel,
        dimension: rag.embeddingDimension || DEFAULT_EMBEDDING_DIMENSION,
      },
    );

    return {
      enabled,
      globalEnabled: rag.enabled,
      organizationEnabled: org?.ragEnabled ?? null,
      indexedItems: new Set(entries.map((entry) => `${entry.sourceType}:${entry.sourceId}`)).size,
      lastIndexed,
      // The model the provider would actually use for embeddings (never the
      // utility chat model). Empty when the provider cannot embed at the
      // configured vector-store dimension — indexing stays text-only.
      embeddingModel: embedding ? `${embedding.providerId}/${embedding.modelId}` : '',
      vectorStore: rag?.vectorStore || 'pgvector',
      failedJobs: deadLetters.length,
      failedSources: deadLetters.slice(0, 20).map((entry) => ({
        sourceType: entry.sourceType,
        sourceId: this._publicSourceId(entry.sourceId, brandProfileId),
        attempts: entry.attempts,
        lastFailedAt: entry.lastFailedAt ?? null,
      })),
    };
  }

  async getItems(
    organizationId: string,
    params: { sourceType?: string; limit?: number; offset?: number; brandProfileId?: string; unassigned?: boolean },
  ): Promise<{
    items: Array<{ sourceId: string; sourceType: string; indexedDate: string; chunkCount: number; charCount: number }>;
    total: number;
    offset: number;
    limit: number;
  }> {
    if (!organizationId) {
      throw new Error('getItems requires a valid organizationId');
    }
    if (params.brandProfileId) {
      await this._brands.getBrandOwnedStrict(organizationId, params.brandProfileId);
    }

    const parsedOffset = Math.max(0, params.offset ?? 0);
    const parsedLimit = Math.min(100, Math.max(1, params.limit ?? 20));

    const filter = {
      sourceType: params.sourceType,
      brandProfileId: params.brandProfileId,
      unassigned: params.unassigned,
    };
    const [rows, total] = await Promise.all([
      this._aiRagRepository.getOrgContentIndexItemsPage(organizationId, {
        ...filter,
        offset: parsedOffset,
        limit: parsedLimit,
      }),
      this._aiRagRepository.countOrgContentIndexItems(organizationId, filter),
    ]);

    const items = rows.map((row) => ({
      sourceId: this._publicSourceId(row.sourceId, params.brandProfileId),
      sourceType: row.sourceType,
      indexedDate: (row.indexedDate instanceof Date
        ? row.indexedDate
        : new Date(row.indexedDate)).toISOString(),
      chunkCount: Number(row.chunkCount),
      charCount: Number(row.charCount),
    }));

    return { items, total: Number(total), offset: parsedOffset, limit: parsedLimit };
  }

  async deleteItem(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    brandProfileId?: string,
    unassigned = false,
  ): Promise<void> {
    if (brandProfileId) await this._brands.getBrandOwnedStrict(organizationId, brandProfileId);
    const storedSourceId = this._storedSourceId(sourceId, brandProfileId);

    // Allocate a version before deleting the local rows — a tombstone. A queued
    // or in-flight index job captured an older version, so replaceSourceChunks
    // rejects it instead of recreating the deleted rows. The removal job carries
    // the version so a retried delete cannot wipe a generation indexed after the
    // delete.
    const indexVersion = await this._aiRagRepository.allocateSourceVersion(
      organizationId,
      sourceType,
      storedSourceId,
    );

    await this._aiRagRepository.deleteContentIndexEntries(
      organizationId,
      sourceType,
      storedSourceId,
      brandProfileId,
      unassigned,
    );

    // The source is gone, so a dead-lettered index job for it can never succeed
    // and its warning must not outlive the item. Best-effort: the warning is
    // user-facing only and must not fail the delete.
    await this._clearDeadLetterForSource({
      organizationId,
      sourceType,
      sourceId: storedSourceId,
      brandProfileId,
      indexVersion,
    });

    // Remove the source's external points through the durable RAG queue. The job
    // retries until the store accepts the delete instead of being dropped after
    // one best-effort call.
    await this._enqueueSourceRemoval(
      organizationId,
      sourceType,
      storedSourceId,
      indexVersion,
    );
  }

  private async _removeSourceVectors(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    atOrBelow?: bigint,
  ): Promise<void> {
    // strictExternal: if a remote store is configured, an unreachable one must
    // surface as a failed remove (and a retry), never a silent local fallback.
    const store = await this._resolveStore(true);
    if (store.kind === 'external') {
      await store.adapter.removeSource(
        organizationId,
        sourceType,
        sourceId,
        atOrBelow !== undefined ? { atOrBelow } : undefined,
      );
    }
  }

  private async _pruneSourceVectorsBelow(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    below: bigint,
  ): Promise<void> {
    const store = await this._resolveStore(true);
    if (store.kind === 'external') {
      await store.adapter.removeSource(organizationId, sourceType, sourceId, {
        below,
      });
    }
  }

  private async _enqueueSourcePrune(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    indexVersion: bigint,
  ): Promise<void> {
    const job = JSON.stringify({
      kind: 'prune-source',
      organizationId,
      sourceType,
      sourceId,
      indexVersion: indexVersion.toString(),
    });
    try {
      await ioRedis.lpush(this._QUEUE_KEY, job);
    } catch (err) {
      // Keep the reconciliation error as the caller's failure; the queue outage
      // is surfaced in logs so the orphaned points are diagnosable.
      this._logger.error(
        `[RAG] failed to queue reconciliation prune for ${sourceType}:${sourceId}: ${(err as Error).message}`,
      );
    }
  }

  private async _enqueueSourceRemoval(
    organizationId: string,
    sourceType: string,
    sourceId: string,
    indexVersion: bigint,
  ): Promise<void> {
    const job = JSON.stringify({
      kind: 'delete-source',
      organizationId,
      sourceType,
      sourceId,
      indexVersion: indexVersion.toString(),
    });
    try {
      await ioRedis.lpush(this._QUEUE_KEY, job);
    } catch (err) {
      // Queue unavailable: try the removal inline so the delete is not lost.
      // If that also fails, surface it — the local rows are already gone, so
      // replaying the delete is safe and will enqueue the removal again.
      this._logger.warn(
        `[RAG] removal queue unavailable for ${sourceType}:${sourceId}, attempting inline: ${(err as Error).message}`,
      );
      try {
        await this._removeSourceVectors(organizationId, sourceType, sourceId, indexVersion);
      } catch (inlineErr) {
        this._logger.error(
          `[RAG] failed to remove external vectors for ${sourceType}:${sourceId}: ${(inlineErr as Error).message}`,
        );
        throw inlineErr;
      }
    }
  }
}
