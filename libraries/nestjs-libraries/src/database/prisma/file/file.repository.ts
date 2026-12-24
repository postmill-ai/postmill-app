import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { STORED_ARTIFACT_ALLOWED_MIME } from '@postmill-ai/provider-kernel';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { SaveMediaInformationDto } from '@postmill-ai/nestjs-libraries/dtos/file/save.media.information.dto';
import { Prisma, StorageProviderType } from '@prisma/client';
import { randomUUID } from 'crypto';
import { stat } from 'fs/promises';
import { extname, resolve, relative, isAbsolute } from 'path';
import { StorageRepository } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.repository';
import {
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
  storedFileStorageIdentityKeys,
  storageObjectCandidateFlatKeyScopes,
  storageObjectIdentityKeys,
  storagePathVariants,
  unresolvedStorageIdentityKey,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from './storage-object-path';

// Resolve a (possibly user-influenced) path and confine it to `root`, returning the
// resolved path only when it stays inside the root (else null). The containment test is a
// `path.relative` escape check — the sanitizer shape CodeQL's js/path-injection query
// recognizes — and callers must feed the RETURNED value into fs sinks, never the raw input.
const READY_NOTICE_CLAIM_STALE_MS = 10 * 60 * 1000;

const confineToRoot = (root: string, p: string): string | null => {
  const resolved = resolve(p);
  const rel = relative(root, resolved);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? resolved : null;
};

const MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  // file-type reports TIFF as ext 'tif', so the upload pipe renames these to
  // `*.tif`. Both spellings must map to image/tiff or the row is saved as a
  // document.
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  // Keep in lockstep with the accepted upload MIME list: file-type sniffs M4A
  // as audio/x-m4a, and storage normalizes the stored object to a `.m4a` name.
  '.m4a': 'audio/x-m4a',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
};

export type StorageReferenceLookupResult =
  // Keep the property on both branches: this project compiles with
  // strictNullChecks off, where boolean-literal union narrowing is unavailable.
  | { id: string; matched: true; guard?: undefined }
  | {
      id: string;
      matched: false;
      guard: 'stale-identity' | 'unresolved-identity';
    };

export type StorageReferenceGuardReason =
  | 'stale-identity'
  | 'unresolved-identity';

export interface ReferencedStoragePathsResult {
  /** Candidate paths confirmed to be referenced by another File row. */
  referencedPaths: Set<string>;
  /**
   * Set when any candidate lookup hit a conservative identity guard instead of
   * a confirmed match. The lookup is inconclusive: callers must retain the
   * File row (unclaimed and undeleted) and retry once the guard is healed.
   */
  guard: { fileId: string; reason: StorageReferenceGuardReason } | null;
}

const IMAGE_EXTS = new Set(['.jpg','.jpeg','.png','.gif','.webp','.avif','.bmp','.tif','.tiff']);
const VIDEO_EXTS = new Set(['.mp4','.webm','.mov','.avi','.mkv']);

export function mimeFromName(name: string): string {
  const ext = extname(name).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

/**
 * Recover the best-known MIME for a stored file. Uploads persist the sniffed
 * MIME in `metadata.mimeType`; older rows and generated media may only have the
 * extension in `name`/`originalName`. Category values (`File.type`) are not
 * MIMEs and must never be returned here.
 */
export function mimeFromStoredFile(file: {
  name?: string | null;
  originalName?: string | null;
  metadata?: unknown;
}): string | undefined {
  const metadata =
    file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
      ? (file.metadata as Record<string, unknown>)
      : {};
  const stored =
    typeof metadata.mimeType === 'string'
      ? metadata.mimeType
      : typeof metadata.mime === 'string'
        ? metadata.mime
        : undefined;
  // Only a type the stored-artifact allowlist admits may become the
  // destination's Content-Type hint: `name` is client-settable via bulk-save,
  // so `x.svg` must not turn into an inline `image/svg+xml` object on R2.
  if (stored && STORED_ARTIFACT_ALLOWED_MIME.has(stored)) {
    return stored;
  }
  for (const candidate of [file.name, file.originalName]) {
    if (!candidate) continue;
    const mime = mimeFromName(candidate);
    if (STORED_ARTIFACT_ALLOWED_MIME.has(mime)) return mime;
  }
  return undefined;
}

/** The bare category stored in `File.type`, derived from a full MIME type. */
export function mediaCategoryFromMime(mime: string): string {
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('application/') || mime.startsWith('text/')) return 'document';
  return 'image';
}

/**
 * `File.type` holds two vocabularies: uploads store a bare category ('image'),
 * while generated media used to store a full MIME ('image/png'). An exact match
 * would hide every one of those rows, so match both forms.
 */
function typeFilterClause(type: string) {
  const prefixes: Record<string, string[]> = {
    image: ['image/'],
    video: ['video/'],
    audio: ['audio/'],
    document: ['application/', 'text/'],
  };
  const matching = prefixes[type];
  // An unknown value ('other') has no MIME form — exact match is all it can be.
  if (!matching) return { type };
  return {
    OR: [{ type }, ...matching.map((prefix) => ({ type: { startsWith: prefix } }))],
  };
}

export function libraryVisibilityClauses(includeAiDesigner = false) {
  return [
    ...(!includeAiDesigner
      ? [{ NOT: { metadata: { path: ['aiDesigner'], not: Prisma.AnyNull } } }]
      : []),
    { NOT: { metadata: { path: ['internal'], not: Prisma.AnyNull } } },
  ];
}

type StorageBytesOptions = {
  excludeFileId?: string;
  byoEntitled?: boolean;
};

@Injectable()
export class FileRepository {
  private readonly _logger = new Logger(FileRepository.name);

  constructor(
    private _file: PrismaRepository<'file' | '$queryRaw'>,
    private _fileFolder: PrismaRepository<'fileFolder' | 'design'>,
    private _transaction: PrismaTransaction,
    @Optional() private _storageRepository?: StorageRepository,
  ) {}

  /**
   * Resolve storage config metadata for stored-object identity keys. Tests
   * and minimal repository constructions may omit the storage repository; the
   * path/provider-scoped fallback still emits safe identities. A failed or
   * partial lookup is reported so callers persist the unresolved guard
   * instead of a v5-complete identity missing its concrete bucket scope.
   */
  async #storageConfigMetadataFor(
    org: string,
    providerIds: readonly (string | null | undefined)[],
  ): Promise<{
    resolverAvailable: boolean;
    failed: boolean;
    metadata: Map<string, StorageConfigIdentityMetadata>;
  }> {
    const ids = new Set(
      providerIds.filter((id): id is string => typeof id === 'string' && !!id),
    );
    const metadata = new Map<string, StorageConfigIdentityMetadata>();
    if (typeof this._storageRepository?.findByOrg !== 'function') {
      return { resolverAvailable: false, failed: false, metadata };
    }
    if (!ids.size) {
      return { resolverAvailable: true, failed: false, metadata };
    }
    try {
      const configs = await this._storageRepository.findByOrg(org);
      for (const config of configs) {
        if (!ids.has(config.id)) continue;
        metadata.set(config.id, {
          type: config.type,
          bucket: config.bucket,
          endpoint: config.endpoint,
          publicUrl: config.publicUrl,
          region: config.region,
        });
      }
      return { resolverAvailable: true, failed: false, metadata };
    } catch {
      return { resolverAvailable: true, failed: true, metadata };
    }
  }

  #identityMetadataMissing(
    loaded: {
      resolverAvailable: boolean;
      failed: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    },
    providerIds: readonly (string | null | undefined)[],
  ): boolean {
    if (loaded.failed) return true;
    if (!loaded.resolverAvailable) return false;
    return providerIds.some(
      (providerId) =>
        typeof providerId === 'string' &&
        !!providerId &&
        !loaded.metadata.has(providerId),
    );
  }

  async #primaryIdentityOptions(
    org: string,
    storageProviderId: string | null | undefined,
  ): Promise<StoredStorageIdentityOptions> {
    const loaded = await this.#storageConfigMetadataFor(org, [
      storageProviderId,
    ]);
    if (this.#identityMetadataMissing(loaded, [storageProviderId])) {
      return { unresolved: true };
    }
    return {
      storageProviderId: storageProviderId ?? null,
      storageConfig:
        storageProviderId && loaded.metadata.has(storageProviderId)
          ? loaded.metadata.get(storageProviderId) ?? null
          : null,
    };
  }

  #identityOptionsForPaths(
    primaryPath: string,
    primaryProviderId: string | null | undefined,
    secondaryPaths: readonly (string | null | undefined)[],
    secondaryProviderId: string | null | undefined,
    loaded: {
      resolverAvailable: boolean;
      failed: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    },
    existingKeys?: readonly string[] | null,
  ): StoredStorageIdentityOptions {
    const entries: Array<{
      path: string;
      providerId: string | null | undefined;
    }> = [{ path: primaryPath, providerId: primaryProviderId }];
    for (const path of secondaryPaths) {
      if (!path) continue;
      const inferred = this.#inferProviderFromStoredKeys(existingKeys, path);
      entries.push({
        path,
        providerId: inferred ?? secondaryProviderId,
      });
    }
    if (
      this.#identityMetadataMissing(
        loaded,
        entries.map((entry) => entry.providerId),
      )
    ) {
      return { unresolved: true };
    }
    const metadata = loaded.metadata;
    const makeOptions = (
      providerId: string | null | undefined,
    ): StoredStorageObjectIdentityOptions => ({
      storageProviderId: providerId ?? null,
      storageConfig:
        providerId && metadata.has(providerId)
          ? metadata.get(providerId) ?? null
          : null,
    });
    const objectOptions = new Map<string, StoredStorageObjectIdentityOptions>();
    for (const entry of entries) {
      objectOptions.set(entry.path, makeOptions(entry.providerId));
    }
    return {
      ...makeOptions(primaryProviderId),
      objectOptions,
    };
  }

  /**
   * Recover the provider owning a secondary object from the row's previously
   * persisted identity keys when the caller did not supply explicit per-object
   * ownership. Keeps a moved thumbnail/poster scoped to its source provider
   * across metadata/thumbnail updates.
   */
  #inferProviderFromStoredKeys(
    keys: readonly string[] | null | undefined,
    path: string | null | undefined,
  ): string | null | undefined {
    if (!keys?.length || !path) return undefined;
    const canonical = canonicalizeStoredStorageObjectPath(path);
    if (!canonical) return undefined;
    const basename = canonical.split('/').filter(Boolean).pop();
    if (!basename) return undefined;
    const suffix = `|${basename}`;
    for (const key of keys) {
      if (!key.startsWith('flat:provider:') || !key.endsWith(suffix)) continue;
      const encoded = key.slice('flat:provider:'.length, -suffix.length);
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    }
    return undefined;
  }

  /**
   * Take the transaction-scoped per-org storage quota lock on a caller-owned
   * transaction. Callers that stage bytes outside the transaction (organization
   * import) use this to hold the same lock until their quota-consuming rows
   * commit; the lock auto-releases when the transaction ends.
   */
  async lockOrgQuota(tx: Prisma.TransactionClient, org: string): Promise<void> {
    // Two-key form keeps quota locks in their own namespace. hashtext gives
    // each org a stable int4 key with no lock-table rows to manage.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('postmill:storage-quota'), hashtext(${org}))`;
  }

  /**
   * Serialise a quota check-and-insert across every backend instance.
   *
   * The hosted quota check reads committed usage and the insert happens later,
   * so concurrent uploads can all pass the check and land over the cap. This
   * takes a transaction-scoped Postgres advisory lock keyed on the org; the
   * callback MUST read usage and insert through `tx` so the lock is held until
   * the row is committed and the next waiter sees it.
   *
   * The lock auto-releases when the transaction ends (including on error), so
   * there is no unlock path to forget.
   */
  async withOrgQuotaLock<T>(
    org: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this._transaction.model.$transaction(
      async (tx) => {
        await this.lockOrgQuota(tx, org);
        return fn(tx);
      },
      // A queued upload waits for the lock holder; allow a large-file insert
      // but fail loudly rather than hang forever on a stuck holder.
      { maxWait: 15_000, timeout: 60_000 }
    );
  }

  /**
   * Verify a client-supplied folder id belongs to `org` before attaching a file
   * to it. Returns the id when owned, otherwise undefined so the file lands
   * unfoldered rather than in another org's folder.
   */
  private async _resolveOwnedFolderId(
    org: string,
    folderId?: string | null,
    tx?: Prisma.TransactionClient
  ): Promise<string | undefined> {
    if (!folderId) return undefined;
    const folderModel = tx ? tx.fileFolder : this._fileFolder.model.fileFolder;
    const folder = await folderModel.findFirst({
      where: { id: folderId, organizationId: org },
      select: { id: true },
    });
    return folder ? folder.id : undefined;
  }

  async saveFile(
    org: string,
    fileName: string,
    filePath: string,
    originalName?: string,
    folderId?: string,
    fileSize?: number,
    options?: {
      internal?: 'design-preview' | 'design-asset' | 'design-submission' | 'media-job-artifact';
      source?: string;
      attribution?: Record<string, unknown>;
      aiDesigner?: 'reference';
      designId?: string;
      outputId?: string;
      formatId?: string;
      pageNumber?: number;
      sourceDesignName?: string;
      jobId?: string;
      // MIME detected from the uploaded bytes (upload endpoints). Preferred
      // over the extension map so a normalized storage filename cannot
      // downgrade a known type to application/octet-stream.
      mimeType?: string;
      // Durable identity of the client save attempt; unique per organization.
      saveAttemptKey?: string;
      queueArtifactExpiresAt?: Date;
    },
    storageProviderId?: string | null,
    /**
     * Transaction client from `withOrgQuotaLock`. When present, the folder
     * lookup and insert run inside the lock's transaction.
     */
    tx?: Prisma.TransactionClient,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    const mimeType = options?.mimeType || mimeFromName(fileName);
    const fileType = mediaCategoryFromMime(mimeType);
    const meta: Record<string, unknown> = {
      mimeType,
      originalName: originalName || fileName,
    };
    // System artifacts (previews and composed design assets) are real File rows
    // — designs reference them — but they are not library content.
    if (options?.internal) meta.internal = options.internal;
    // Stock provenance, same metadata keys FileService.importFromUrl writes.
    if (options?.source) meta.source = options.source;
    if (options?.attribution) meta.attribution = options.attribution;
    if (options?.aiDesigner) meta.aiDesigner = options.aiDesigner;
    if (options?.designId && options.outputId && options.formatId) {
      meta.designId = options.designId;
      meta.outputId = options.outputId;
      meta.formatId = options.formatId;
      if (options.pageNumber !== undefined) meta.pageNumber = options.pageNumber;
    }
    if (options?.sourceDesignName) meta.sourceDesignName = options.sourceDesignName;
    if (options?.jobId) meta.jobId = options.jobId;

    let resolvedFileSize = fileSize ?? 0;

    // Only stat paths inside the configured upload root. Cloud adapters return
    // public URLs (https://…) where stat() will fail; the caller must supply fileSize.
    const uploadRoot = resolve(process.env.UPLOAD_DIRECTORY || './uploads');
    const safePath = confineToRoot(uploadRoot, filePath);
    if (safePath) {
      try {
        const s = await stat(safePath);
        if (!resolvedFileSize) resolvedFileSize = s.size;

        if (IMAGE_EXTS.has(extname(fileName).toLowerCase())) {
          try {
            const sharp = (await import('sharp')).default;
            const metadata = await sharp(safePath).metadata();
            // Intrinsic pixel dims let the designer picker place the image
            // without a blocking client-side probe of the full file.
            meta.dimensions = { width: metadata.width, height: metadata.height };
          } catch {
          }
        }
      } catch {
        this._logger.warn(`Could not stat file for metadata: ${filePath}`);
      }
    }

    meta.fileSize = resolvedFileSize;

    const ownedFolderId = await this._resolveOwnedFolderId(org, folderId, tx);
    const fileModel = tx ? tx.file : this._file.model.file;
    const resolvedIdentityOptions =
      identityOptions ?? (await this.#primaryIdentityOptions(org, storageProviderId));

    const data: any = {
      organization: {
        connect: {
          id: org,
        },
      },
      name: fileName,
      type: fileType,
      path: filePath,
      storageIdentityKeys: storedFileStorageIdentityKeys(
        org,
        filePath,
        null,
        generatedPosterUrlFromMetadata(meta),
        resolvedIdentityOptions,
        originalTiffPathFromMetadata(meta)
      ),
      originalName: originalName || null,
      fileSize: resolvedFileSize,
      metadata: meta as Prisma.InputJsonValue,
      ...(ownedFolderId ? { folder: { connect: { id: ownedFolderId } } } : {}),
      ...(storageProviderId
        ? { storageProvider: { connect: { id: storageProviderId } } }
        : {}),
      ...(options?.saveAttemptKey
        ? { saveAttemptKey: options.saveAttemptKey }
        : {}),
      ...(options?.queueArtifactExpiresAt
        ? { queueArtifactExpiresAt: options.queueArtifactExpiresAt }
        : {}),
    };

    return fileModel.create({
      data,
      select: {
        id: true,
        name: true,
        type: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        folderId: true,
      },
    });
  }

  async saveGeneratedMedia(
    org: string,
    data: {
      name: string;
      path: string;
      type: string;
      folderId?: string | null;
      /** StorageProviderConfig that received the bytes; null = platform base. */
      storageProviderId?: string | null;
      fileSize?: number;
      metadata?: Record<string, unknown>;
    },
    tx?: Prisma.TransactionClient,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    const ownedFolderId = await this._resolveOwnedFolderId(org, data.folderId, tx);
    const fileModel = tx ? tx.file : this._file.model.file;
    const resolvedIdentityOptions =
      identityOptions ??
      (await this.#primaryIdentityOptions(org, data.storageProviderId));
    return fileModel.create({
      data: {
        organization: { connect: { id: org } },
        name: data.name,
        path: data.path,
        storageIdentityKeys: storedFileStorageIdentityKeys(
          org,
          data.path,
          null,
          generatedPosterUrlFromMetadata(data.metadata),
          resolvedIdentityOptions,
          originalTiffPathFromMetadata(data.metadata)
        ),
        // Callers pass either a bare category or a full MIME; only the bare
        // category is stored, so the library's type filter can find the row.
        type: data.type.includes('/') ? mediaCategoryFromMime(data.type) : data.type,
        fileSize: data.fileSize ?? 0,
        ...(ownedFolderId ? { folder: { connect: { id: ownedFolderId } } } : {}),
        ...(data.storageProviderId
          ? { storageProvider: { connect: { id: data.storageProviderId } } }
          : {}),
        ...(data.metadata
          ? { metadata: data.metadata as Prisma.InputJsonValue }
          : {}),
      },
      select: {
        id: true,
        name: true,
        path: true,
        type: true,
        folderId: true,
      },
    });
  }

  // Crash-recovery lookup: generated media carries the owning AIMediaJob id in its
  // metadata (`mediaJobId`), so a completion that stored its artifact but crashed
  // before marking the job completed can reuse the File instead of re-rendering.
  // `source` separates the primary artifact from its thumbnail.
  findGeneratedMediaByJobId(
    org: string,
    mediaJobId: string,
    source: string,
  ) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        deletedAt: null,
        AND: [
          { metadata: { path: ['mediaJobId'], equals: mediaJobId } },
          { metadata: { path: ['source'], equals: source } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, path: true, type: true, metadata: true },
    });
  }

  // Durable ready-notice sweep: generated media artifacts are stamped with
  // `metadata.readyNoticePending: true` when stored and cleared once the
  // persistent in-app notice is delivered (or intentionally suppressed). Any
  // marker left behind after a notification/DB outage is retried by the media
  // job sweep, including when the job row is already `completed`.
  //
  // A live completion or sweep claims the marker before delivering the notice
  // (switching it to a `claimed:<timestamp>:<token>` lease), so two app
  // instances can never both notify/enqueue ancillary work for the same File.
  //
  // Deliberately raw SQL: the minutely sweep must match the partial index
  // `File_readyNoticePending_createdAt_idx` predicate exactly (migration
  // 20261219100000_file_ready_notice_pending_idx). The Prisma `findMany` JSON
  // filter wraps the expression in extra casts/typeof clauses that prevent the
  // planner from using the partial index.
  findGeneratedMediaPendingReadyNotice(limit = 100) {
    return this._file.$queryRaw<
      Array<{
        id: string;
        organizationId: string;
        path: string;
        type: string;
        metadata: unknown;
        createdAt: Date;
      }>
    >`
      SELECT "id", "organizationId", "path", "type", "metadata", "createdAt"
      FROM "File"
      WHERE "deletedAt" IS NULL
        AND (
          "metadata" -> 'readyNoticePending' = 'true'::jsonb
          OR "metadata" ->> 'readyNoticePending' LIKE 'claimed:%'
        )
      ORDER BY "createdAt" ASC
      LIMIT ${limit}
    `;
  }

  async claimGeneratedMediaReadyNoticePending(
    org: string,
    fileId: string,
  ): Promise<{
    claimed: boolean;
    token?: string;
    state: 'claimed' | 'busy' | 'done' | 'missing';
  }> {
    const file = await this._file.model.file.findUnique({
      where: { id: fileId, organizationId: org },
      select: { metadata: true },
    });
    if (!file) return { claimed: false, state: 'missing' };
    const metadata =
      file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? (file.metadata as Record<string, unknown>)
        : {};
    const marker = metadata.readyNoticePending;
    const isClaim =
      typeof marker === 'string' && marker.startsWith('claimed:');
    if (marker === true || isClaim) {
      if (isClaim) {
        const claimedAt = Number(marker.split(':')[1]);
        if (
          Number.isFinite(claimedAt) &&
          Date.now() - claimedAt < READY_NOTICE_CLAIM_STALE_MS
        ) {
          return { claimed: false, state: 'busy' };
        }
      }
      const token = `claimed:${Date.now()}:${randomUUID()}`;
      const next = { ...metadata, readyNoticePending: token };
      const result = await this._file.model.file.updateMany({
        where: {
          id: fileId,
          organizationId: org,
          metadata: {
            path: ['readyNoticePending'],
            equals: marker as Prisma.InputJsonValue,
          },
        },
        data: { metadata: next as Prisma.InputJsonValue },
      });
      if (result.count === 1) return { claimed: true, token, state: 'claimed' };
      return { claimed: false, state: 'busy' };
    }
    if (marker === false || marker === 'delivered') {
      return { claimed: false, state: 'done' };
    }
    return { claimed: false, state: 'missing' };
  }

  async releaseGeneratedMediaReadyNotice(
    org: string,
    fileId: string,
    token: string,
  ): Promise<boolean> {
    const file = await this._file.model.file.findUnique({
      where: { id: fileId, organizationId: org },
      select: { metadata: true },
    });
    if (!file) return false;
    const metadata =
      file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? { ...(file.metadata as Record<string, unknown>) }
        : {};
    if (metadata.readyNoticePending !== token) return false;
    metadata.readyNoticePending = true;
    metadata.readyNoticePendingAt = Date.now();
    const result = await this._file.model.file.updateMany({
      where: {
        id: fileId,
        organizationId: org,
        metadata: { path: ['readyNoticePending'], equals: token },
      },
      data: { metadata: metadata as Prisma.InputJsonValue },
    });
    return result.count === 1;
  }

  async finalizeGeneratedMediaReadyNotice(
    org: string,
    fileId: string,
    token: string,
  ): Promise<boolean> {
    const file = await this._file.model.file.findUnique({
      where: { id: fileId, organizationId: org },
      select: { metadata: true },
    });
    if (!file) return false;
    const metadata =
      file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? { ...(file.metadata as Record<string, unknown>) }
        : {};
    if (metadata.readyNoticePending !== token) return false;
    metadata.readyNoticePending = false;
    delete metadata.readyNoticePendingAt;
    const result = await this._file.model.file.updateMany({
      where: {
        id: fileId,
        organizationId: org,
        metadata: { path: ['readyNoticePending'], equals: token },
      },
      data: { metadata: metadata as Prisma.InputJsonValue },
    });
    return result.count === 1;
  }

  async clearGeneratedMediaReadyNoticePending(org: string, fileId: string) {
    const file = await this._file.model.file.findUnique({
      where: { id: fileId, organizationId: org },
      select: { metadata: true },
    });
    if (!file) return null;
    const metadata =
      file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? { ...(file.metadata as Record<string, unknown>) }
        : {};
    const marker = metadata.readyNoticePending;
    const isClaim = typeof marker === 'string' && marker.startsWith('claimed:');
    if (marker !== true && !isClaim) return file;
    delete metadata.readyNoticePending;
    delete metadata.readyNoticePendingAt;
    return this._file.model.file.updateMany({
      where: {
        id: fileId,
        organizationId: org,
        metadata: {
          path: ['readyNoticePending'],
          equals: marker as Prisma.InputJsonValue,
        },
      },
      data: { metadata: metadata as Prisma.InputJsonValue },
    });
  }

  async getHistoricalUploadOrigins(org: string): Promise<string[]> {
    const rows = await this._file.model.$queryRaw<Array<{ origin: string | null }>>`
      SELECT DISTINCT substring(lower(path) from '^(https?://[^/]+)/(?:api/)?uploads/') AS origin
      FROM "File"
      WHERE "organizationId" = ${org}
        AND lower(path) ~ '^(https?://[^/]+)/(?:api/)?uploads/'
    `;
    return rows.map((row) => row.origin).filter((origin): origin is string => !!origin);
  }

  getFileById(org: string, id: string) {
    return this._file.model.file.findUnique({
      where: {
        id,
        organizationId: org,
      },
      include: {
        folder: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  // Full File records for a set of ids (org-scoped, same row shape as
  // getFileById — including storageProviderId and soft-deleted rows) so internal
  // batch callers can resolve storage provenance and sizes in one query.
  // Prisma does not preserve the input id order; callers must map back onto
  // their requested order.
  async getFileRecordsByIds(org: string, ids: string[]) {
    if (!ids.length) return [];
    return this._file.model.file.findMany({
      where: {
        id: { in: ids },
        organizationId: org,
      },
      include: {
        folder: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  findDesignExportFiles(org: string, designId: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        AND: [
          { metadata: { path: ['designId'], equals: designId } },
          { metadata: { path: ['outputId'], not: Prisma.AnyNull } },
          { metadata: { path: ['formatId'], not: Prisma.AnyNull } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        path: true,
        alt: true,
        thumbnail: true,
        thumbnailTimestamp: true,
        metadata: true,
      },
    });
  }

  /**
   * Live `.pdesign` export artifacts for one media job. The export stamps
   * `mediaJobId` on the File precisely so a failed/crashed runner can find and
   * remove the artifact it may have written before recording the failure.
   */
  findDesignExportFilesByJob(org: string, jobId: string, fileId?: string) {
    return this._file.model.file.findMany({
      where: {
        ...(fileId ? { id: fileId } : {}),
        organizationId: org,
        deletedAt: null,
        AND: [
          { metadata: { path: ['source'], equals: 'design-export' } },
          { metadata: { path: ['mediaJobId'], equals: jobId } },
        ],
      },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        folderId: true,
        storageProviderId: true,
      },
    });
  }

  findDesignFilesForMetadataBackfill(org: string, limit: number, cursor?: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        AND: [
          {
            OR: [
              { name: { endsWith: '.pdesign', mode: 'insensitive' } },
              { originalName: { endsWith: '.pdesign', mode: 'insensitive' } },
            ],
          },
          {
            OR: [
              { metadata: { path: ['mode'], equals: Prisma.AnyNull } },
              {
                AND: [
                  { metadata: { path: ['mode'], equals: 'video' } },
                  { metadata: { path: ['durationMs'], equals: Prisma.AnyNull } },
                ],
              },
            ],
          },
        ],
        // Page by id, not cursor+skip: a successful update writes the metadata
        // this filter is looking for, so the row leaves the result set. A
        // cursor anchor that is gone would make skip: 1 drop the next row.
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: {
        id: true,
        path: true,
        thumbnail: true,
        folderId: true,
        storageProviderId: true,
        fileSize: true,
        metadata: true,
      },
    });
  }

  async updateFileMetadata(
    org: string,
    id: string,
    metadata: Record<string, unknown>,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    // Metadata can add or replace `generatedPosterUrl`, so refresh the stored
    // storage identities in the same write instead of waiting for a follow-up
    // media-information update (which could fail or race a refusal cleanup).
    const existing = await this._file.model.file.findFirst({
      where: { id, organizationId: org, deletedAt: null },
      select: {
        path: true,
        thumbnail: true,
        storageProviderId: true,
        metadata: true,
        storageIdentityKeys: true,
      },
    });
    const poster = generatedPosterUrlFromMetadata(metadata);
    const originalTiffPath = originalTiffPathFromMetadata(metadata);
    let resolvedIdentityOptions = identityOptions;
    if (!resolvedIdentityOptions && existing) {
      const loadedIdentityMetadata = await this.#storageConfigMetadataFor(org, [
        existing.storageProviderId,
      ]);
      resolvedIdentityOptions = this.#identityOptionsForPaths(
        existing.path,
        existing.storageProviderId,
        [existing.thumbnail, poster, originalTiffPath],
        existing.storageProviderId,
        loadedIdentityMetadata,
        existing.storageIdentityKeys
      );
    }
    return this._file.model.file.updateMany({
      where: { id, organizationId: org, deletedAt: null },
      data: {
        metadata: metadata as Prisma.InputJsonValue,
        ...(existing && resolvedIdentityOptions
          ? {
              storageIdentityKeys: storedFileStorageIdentityKeys(
                org,
                existing.path,
                existing.thumbnail,
                poster,
                resolvedIdentityOptions,
                originalTiffPath
              ),
            }
          : {}),
      },
    });
  }

  reclassifyFile(
    org: string,
    id: string,
    type: 'image' | 'audio',
    metadata: Record<string, unknown>,
  ) {
    return this._file.model.file.updateMany({
      where: { id, organizationId: org, deletedAt: null },
      data: { type, metadata: metadata as Prisma.InputJsonValue },
    });
  }

  getFileByPath(org: string, filePath: string) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        path: filePath,
        deletedAt: null as null,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        thumbnailTimestamp: true,
        fileSize: true,
        type: true,
        folderId: true,
        storageProviderId: true,
        queueArtifactExpiresAt: true,
        metadata: true,
      },
    });
  }

  /**
   * Any row referencing this storage path or thumbnail, live or trashed, across
   * every organization. Used when deciding whether an object may be discarded:
   * bytes another row points at must never be removed, and two organizations can
   * share a custom storage provider publicUrl, so the lookup must be path-global.
   * Trashed rows count because restoring one must still find its object.
   */
  /**
   * Exact org-scoped lookup of the File row committed for one client save
   * attempt. Independent of the committed path, which can change during a
   * cross-provider copy or path canonicalization.
   */
  findBySaveAttemptKey(org: string, saveAttemptKey: string) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        saveAttemptKey,
      },
      select: {
        id: true,
        name: true,
        type: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        folderId: true,
      },
    });
  }

  findAnyByPath(org: string, filePath: string) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        path: filePath,
      },
      select: { id: true },
    });
  }

  /**
   * Any row referencing one of these storage paths, in any organization, live
   * or trashed. Path-ownership checks that gate a storage delete must include
   * trashed rows so a restore never points at bytes another save already
   * removed, and must not be org-scoped: a path referenced by another tenant's
   * row is still tracked bytes and must never be unlinked.
   *
   * Besides the primary object path, a File row persists storage references in
   * `thumbnail` (video poster frames) and `metadata.generatedPosterUrl`
   * (rendered video posters); all of them are tracked bytes.
   */
  findAnyByStorageReference(storagePaths: string[]) {
    const paths = [...new Set(storagePaths.filter((p) => !!p))];
    if (!paths.length) {
      return Promise.resolve(null);
    }
    return this._file.model.file.findFirst({
      where: {
        OR: [
          { path: { in: paths } },
          { thumbnail: { in: paths } },
          ...paths.map((path) => ({
            metadata: { path: ['generatedPosterUrl'], equals: path },
          })),
          ...paths.map((path) => ({
            metadata: { path: ['originalTiffPath'], equals: path },
          })),
        ],
      },
      select: { id: true },
    });
  }

  /**
   * Resolve the conservative guard scope for a reference candidate: the
   * candidate's own organization plus every provider config that maps to the
   * same concrete bucket. Shared custom storage can span organizations, while
   * a guard in an unrelated organization or bucket cannot alias the object.
   */
  async #guardScope(candidate: {
    organizationId?: string | null;
    storageProviderId?: string | null;
    storageConfig?: StorageConfigIdentityMetadata | null;
  }): Promise<{
    organizationId: string | null;
    providerIds: string[];
    legacyOrganizationIds: string[];
  } | null> {
    const organizationId =
      typeof candidate.organizationId === 'string' &&
      candidate.organizationId.length > 0
        ? candidate.organizationId
        : null;
    const providerIds = new Set<string>();
    if (
      typeof candidate.storageProviderId === 'string' &&
      candidate.storageProviderId.length > 0
    ) {
      providerIds.add(candidate.storageProviderId);
    }
    if (candidate.storageConfig) {
      const finder = (
        this._storageRepository as unknown as
          | {
              findIdsSharingBucketScope?: (
                metadata: StorageConfigIdentityMetadata,
              ) => Promise<string[]>;
            }
          | undefined
      )?.findIdsSharingBucketScope;
      if (typeof finder === 'function') {
        const ids = await finder.call(
          this._storageRepository,
          candidate.storageConfig,
        );
        for (const id of ids ?? []) {
          if (typeof id === 'string' && id) providerIds.add(id);
        }
      }
    }
    // Rows with NULL provenance in an organization that shares the bucket may
    // still alias the candidate object (legacy rows, or rows a pre-v2 replica
    // wrote before provenance was repaired).
    const legacyOrganizationIds = new Set<string>();
    if (candidate.storageConfig) {
      const orgFinder = (
        this._storageRepository as unknown as
          | {
              findOrganizationIdsSharingBucketScope?: (
                metadata: StorageConfigIdentityMetadata,
              ) => Promise<string[]>;
            }
          | undefined
      )?.findOrganizationIdsSharingBucketScope;
      if (typeof orgFinder === 'function') {
        const ids = await orgFinder.call(
          this._storageRepository,
          candidate.storageConfig,
        );
        for (const id of ids ?? []) {
          if (typeof id === 'string' && id) legacyOrganizationIds.add(id);
        }
      }
    }
    if (!organizationId && !providerIds.size && !legacyOrganizationIds.size) {
      return null;
    }
    return {
      organizationId,
      providerIds: [...providerIds],
      legacyOrganizationIds: [...legacyOrganizationIds],
    };
  }

  /**
   * Bounded, indexed reference lookup for save-media source/refusal cleanup,
   * permanent file deletion, and retention purge. Matches persisted
   * storage-object identity keys (GIN-indexed; normalized at write time so
   * query/fragment/dot-segment/percent-encoded/alias/flat-key variants share
   * identities for path, thumbnail and generated poster) plus raw
   * path/thumbnail equality (B-tree indexed). Generated-poster protection is
   * carried by the persisted `path:` identity for marker-bearing rows; a row
   * without the current marker trips the stale-identity guard below instead of
   * needing an unindexed `metadata.generatedPosterUrl` predicate. The lookup
   * probes each indexed arm as a `UNION ALL ... LIMIT 1` (ordered path,
   * thumbnail, identity keys): an OR over a GIN arm with LIMIT 1 lets the
   * planner prefer a full Seq Scan because it assumes the LIMIT stops early,
   * while the UNION ALL keeps every arm on its index. No organization or
   * deletedAt filter:
   * custom storage can be shared across organizations and a trashed row still
   * owns its restore bytes. Callers removing a specific row pass
   * `excludeFileId` so that row neither blocks itself nor trips the legacy
   * check while it is still present.
   *
   * Confirmed matches (`matched: true`) are returned before the conservative
   * guards so a real reference still completes cleanup without deleting bytes
   * while a guard is pending. When no confirmed row matches, rows that only
   * trip a guard are returned with `matched: false` (stale schema marker or the
   * global unresolved identity key): they may reference the object through an
   * alias the raw path/thumbnail check cannot see, so callers must fail closed
   * until the guard is healed. Callers that retry durable work (storage cleanup)
   * keep the task queued; one-shot cleanup fails closed.
   */
  async findStorageReference(candidate: {
    identityKeys: string[];
    rawPaths: string[];
    excludeFileId?: string;
    /**
     * Scope for the conservative stale/unresolved guards. Confirmed matches
     * stay global (shared storage can be referenced from another org), but a
     * guard row only blocks when it could actually alias this candidate: the
     * candidate's own organization, or a provider config resolving to the same
     * bucket. Omitting it (legacy test doubles) keeps the historical global
     * guard behaviour.
     */
    organizationId?: string | null;
    storageProviderId?: string | null;
    storageConfig?: StorageConfigIdentityMetadata | null;
  }): Promise<StorageReferenceLookupResult | null> {
    const unresolvedKey = unresolvedStorageIdentityKey();
    const identityKeys = [
      ...new Set(
        candidate.identityKeys.filter((key) => !!key && key !== unresolvedKey)
      ),
    ];
    const rawPaths = [...new Set(candidate.rawPaths.filter((path) => !!path))];
    const excludeFileId = candidate.excludeFileId;
    const exclude = excludeFileId ? { id: { not: excludeFileId } } : {};
    const or: Prisma.FileWhereInput[] = [];
    if (identityKeys.length) {
      or.push({
        storageIdentityKeys: { hasSome: identityKeys },
      });
    }
    if (rawPaths.length) {
      // Only indexed equality arms belong here. The generated-poster path is
      // already persisted as a `path:` identity key on marker-bearing rows;
      // unmarked rows fail closed via the stale-identity guard below.
      or.push(
        { path: { in: rawPaths } },
        { thumbnail: { in: rawPaths } }
      );
    }
    if (or.length) {
      const match =
        typeof this._file.$queryRaw === 'function'
          ? await this.#findIndexedStorageReference(
              identityKeys,
              rawPaths,
              excludeFileId
            )
          : await this._file.model.file.findFirst({
              where: { ...exclude, OR: or },
              select: { id: true },
            });
      if (match) {
        return { id: match.id, matched: true };
      }
    }

    const guardScope = await this.#guardScope(candidate);
    const guardScopeWhere: Prisma.FileWhereInput | null = guardScope
      ? {
          OR: [
            ...(guardScope.organizationId
              ? [{ organizationId: guardScope.organizationId }]
              : []),
            ...(guardScope.providerIds.length
              ? [{ storageProviderId: { in: guardScope.providerIds } }]
              : []),
            ...(guardScope.legacyOrganizationIds.length
              ? [
                  {
                    storageProviderId: null,
                    organizationId: { in: guardScope.legacyOrganizationIds },
                  },
                ]
              : []),
          ],
        }
      : null;
    const marker = Prisma.raw(
      `ARRAY['${STORAGE_IDENTITY_KEYS_SCHEMA_KEY.replace(/'/g, "''")}']::text[]`,
    );
    const staleScopeSql = guardScope
      ? Prisma.sql`AND (${Prisma.join(
          [
            ...(guardScope.organizationId
              ? [
                  Prisma.sql`"organizationId" = ${guardScope.organizationId}`,
                ]
              : []),
            ...(guardScope.providerIds.length
              ? [
                  Prisma.sql`"storageProviderId" IN (${Prisma.join(
                    guardScope.providerIds,
                  )})`,
                ]
              : []),
            ...(guardScope.legacyOrganizationIds.length
              ? [
                  Prisma.sql`("storageProviderId" IS NULL AND "organizationId" IN (${Prisma.join(
                    guardScope.legacyOrganizationIds,
                  )}))`,
                ]
              : []),
          ],
          ' OR ',
        )})`
      : Prisma.empty;
    const stale =
      typeof this._file.$queryRaw === 'function'
        ? await this._file.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "File"
            WHERE NOT ("storageIdentityKeys" @> ${marker})
              ${
                excludeFileId
                  ? Prisma.sql`AND "id" <> ${excludeFileId}`
                  : Prisma.empty
              }
              ${staleScopeSql}
            LIMIT 1
          `
        : await this._file.model.file.findFirst({
            where: {
              NOT: {
                storageIdentityKeys: { has: STORAGE_IDENTITY_KEYS_SCHEMA_KEY },
              },
              ...exclude,
              ...(guardScopeWhere ?? {}),
            },
            select: { id: true },
          });
    const staleRow = Array.isArray(stale) ? stale[0] : stale;
    if (staleRow) {
      return { id: staleRow.id, matched: false, guard: 'stale-identity' };
    }

    const unresolvedRow = await this._file.model.file.findFirst({
      where: {
        ...exclude,
        storageIdentityKeys: { has: unresolvedKey },
        ...(guardScopeWhere ?? {}),
      },
      select: { id: true },
    });
    if (unresolvedRow) {
      return {
        id: unresolvedRow.id,
        matched: false,
        guard: 'unresolved-identity',
      };
    }

    return null;
  }

  async #findIndexedStorageReference(
    identityKeys: string[],
    rawPaths: string[],
    excludeFileId?: string
  ): Promise<{ id: string } | null> {
    const exclude = excludeFileId
      ? Prisma.sql`AND "id" <> ${excludeFileId}`
      : Prisma.empty;
    const arms: Prisma.Sql[] = [];
    if (rawPaths.length) {
      arms.push(
        Prisma.sql`SELECT "id" FROM "File" WHERE "path" IN (${Prisma.join(rawPaths)}) ${exclude}`,
        Prisma.sql`SELECT "id" FROM "File" WHERE "thumbnail" IN (${Prisma.join(rawPaths)}) ${exclude}`,
      );
    }
    if (identityKeys.length) {
      arms.push(
        Prisma.sql`SELECT "id" FROM "File" WHERE "storageIdentityKeys" && ARRAY[${Prisma.join(identityKeys)}]::text[] ${exclude}`,
      );
    }
    if (!arms.length) {
      return null;
    }
    const rows = await this._file.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`${Prisma.join(arms, ' UNION ALL ')} LIMIT 1`,
    );
    const row = Array.isArray(rows) ? rows[0] : rows;
    return row ? { id: row.id } : null;
  }

  findInlineAssetByHash(org: string, hash: string) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        deletedAt: null,
        metadata: { path: ['designerInlineSha256'], equals: hash },
      },
      select: { id: true, path: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  // M-03: batched path lookup so callers (e.g. media studio listJobs) can resolve
  // many completed jobs in one query instead of N+1.
  getFilesByPaths(org: string, filePaths: string[]) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        path: { in: filePaths },
        deletedAt: null as null,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        thumbnailTimestamp: true,
        fileSize: true,
        type: true,
        folderId: true,
        storageProviderId: true,
        queueArtifactExpiresAt: true,
        metadata: true,
      },
    });
  }

  /**
   * Of `storagePaths`, return the ones confirmed to still be referenced by
   * another File row as its primary path, thumbnail, or
   * `metadata.generatedPosterUrl` — live or trashed, in any organization,
   * through any path spelling or persisted storage-object identity alias. Only
   * `excludeFileId` (the row being removed) is excluded.
   *
   * Uses the same global canonical storage-reference guard as refused-save
   * cleanup. A conservative guard (`matched: false`) is NOT a confirmed
   * reference: it is returned separately in `guard` so callers retain the row
   * unclaimed/undeleted until the identity backfill/reconciliation heals the
   * guard, rather than treating the guard as a reference and then dropping the
   * row while its bytes remain.
   */
  async findReferencedStoragePaths(
    org: string,
    excludeFileId: string,
    storagePaths: string[],
    options: {
      /**
       * Per-agent object identity for each candidate path. The adapter layer
       * knows whether the path's owning adapter uses flat keys and which
       * concrete provider config holds it; without that knowledge the guard
       * falls back to the safe origin/directory-scoped candidate identity.
       */
      pathIdentities?: ReadonlyMap<
        string,
        {
          flatKey?: boolean;
          storageProviderId?: string | null;
          storageConfig?: StorageConfigIdentityMetadata | null;
        }
      >;
    } = {}
  ): Promise<ReferencedStoragePathsResult> {
    const candidates = [
      ...new Set(storagePaths.filter((path): path is string => !!path)),
    ];
    if (!candidates.length) {
      return { referencedPaths: new Set(), guard: null };
    }

    const referencedPaths = new Set<string>();
    let guard: ReferencedStoragePathsResult['guard'] = null;
    for (const storagePath of candidates) {
      const pathIdentity = options.pathIdentities?.get(storagePath);
      const flatKey = pathIdentity?.flatKey ?? true;
      const storageProviderId = pathIdentity?.storageProviderId ?? null;
      const storageConfig = pathIdentity?.storageConfig ?? null;
      const variants = storagePathVariants(storagePath);
      const identityKeys = new Set<string>([unresolvedStorageIdentityKey()]);
      for (const variant of [...variants, storagePath]) {
        // Query the same scoped identity shapes persisted at write time. A
        // candidate with a resolved provider queries only that provider's flat
        // scope; platform/non-flat adapters pass flatKey:false so no basename
        // identity can match an unrelated directory or organization.
        for (const key of storageObjectIdentityKeys(variant, [], org, {
          flatKey,
          resolveDotSegments: true,
          flatKeyScopes: flatKey
            ? storageObjectCandidateFlatKeyScopes(
                variant,
                storageProviderId,
                storageConfig,
              )
            : undefined,
          storageProviderId,
        })) {
          if (key !== unresolvedStorageIdentityKey()) {
            identityKeys.add(key);
          }
        }
      }
      const match = await this.findStorageReference({
        identityKeys: [...identityKeys],
        rawPaths: [...new Set([...variants, storagePath])],
        excludeFileId,
        organizationId: org,
        storageProviderId,
        storageConfig,
      });
      if (!match) continue;
      if (match.matched) {
        referencedPaths.add(storagePath);
        continue;
      }
      if (!guard) {
        guard = {
          fileId: match.id,
          reason: 'guard' in match ? match.guard : 'stale-identity',
        };
      }
    }
    return { referencedPaths, guard };
  }

  /**
   * Permanently remove the DB row. Callers must delete the underlying storage
   * object before invoking this.
   */
  async hardDelete(org: string, id: string) {
    return this._file.model.file.delete({
      where: {
        id,
        organizationId: org,
      },
    });
  }

  /**
   * One page of expired trashed rows for the retention sweep, ordered by id so
   * a cursor keeps making progress even when every row on a page fails to
   * purge and therefore survives for the next run.
   */
  findExpiredTrashedFiles(
    cutoff: Date,
    afterId: string | undefined,
    take: number
  ) {
    return this._file.model.file.findMany({
      where: {
        deletedAt: { not: null, lt: cutoff },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        folderId: true,
        storageProviderId: true,
        path: true,
        thumbnail: true,
        metadata: true,
      },
      orderBy: { id: 'asc' },
      take,
    });
  }

  promoteMediaQueueArtifact(
    org: string,
    id: string,
    metadata: Record<string, unknown>,
    tx?: Prisma.TransactionClient
  ) {
    const fileModel = tx ? tx.file : this._file.model.file;
    return fileModel.updateManyAndReturn({
      where: {
        id,
        organizationId: org,
        deletedAt: null,
        queueArtifactExpiresAt: { not: null },
        purgeClaimedAt: null,
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
      },
      data: { queueArtifactExpiresAt: null, metadata: metadata as Prisma.InputJsonValue },
    });
  }

  countExpiredMediaQueueArtifacts(now: Date) {
    return this._file.model.file.count({
      where: {
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: now },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
      },
    });
  }

  findExpiredMediaQueueArtifacts(now: Date, afterId: string | undefined, take: number) {
    return this._file.model.file.findMany({
      where: {
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: now },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
        OR: [
          { metadata: { path: ['queuePurgeRetryAt'], equals: Prisma.AnyNull } },
          { metadata: { path: ['queuePurgeRetryAt'], lte: now.toISOString() } },
        ],
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: { id: true, organizationId: true, path: true, metadata: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  async claimExpiredMediaQueueArtifact(org: string, id: string, cutoff: Date): Promise<boolean> {
    const where = {
      id,
      organizationId: org,
      deletedAt: null as null,
      queueArtifactExpiresAt: { not: null as null, lte: cutoff },
      metadata: { path: ['internal'], equals: 'media-job-artifact' },
    };
    const claimed = await this._file.model.file.updateMany({
      where: { ...where, purgeClaimedAt: null },
      data: { purgeClaimedAt: new Date() },
    });
    if (claimed.count > 0) return true;
    const existing = await this._file.model.file.findFirst({
      where: { ...where, purgeClaimedAt: { not: null } },
      select: { id: true },
    });
    return !!existing;
  }

  deferExpiredMediaQueueArtifact(
    org: string,
    id: string,
    cutoff: Date,
    metadata: Record<string, unknown>,
  ) {
    return this._file.model.file.updateMany({
      where: {
        id,
        organizationId: org,
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: cutoff },
        purgeClaimedAt: { not: null },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
      },
      data: { metadata: metadata as Prisma.InputJsonValue },
    });
  }

  /**
   * Re-check, immediately before the object delete, that the row is still a
   * trashed file past the cutoff. A file restored during the sweep must survive
   * with its bytes intact, so it is skipped before the adapter is touched.
   */
  isExpiredTrashedFile(org: string, id: string, cutoff: Date) {
    return this._file.model.file.findFirst({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null, lt: cutoff },
      },
      select: { id: true },
    });
  }

  /**
   * Durably claim an expired trashed row for purging before any storage object
   * is removed. The update commits on its own (outside the purge's storage
   * work), so a later object-delete failure or transaction rollback cannot
   * clear the claim. Restore refuses claimed rows, preventing a live row from
   * pointing at bytes the purge already deleted.
   *
   * Returns true when this sweep owns the claim — either just acquired it or
   * found a claim persisted by an interrupted sweep (so it can retry) — and
   * false when the row was restored or deleted before the claim landed.
   */
  async claimExpiredTrashedFile(
    org: string,
    id: string,
    cutoff: Date
  ): Promise<boolean> {
    const r = await this._file.model.file.updateMany({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: new Date() },
    });
    if ((r?.count ?? 0) > 0) return true;

    // Zero rows updated: either another sweep already claimed the row (retry it)
    // or it is gone/restored (skip it).
    const existing = await this._file.model.file.findFirst({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
      select: { id: true },
    });
    return !!existing;
  }

  /**
   * Durably claim a File row for a manual permanent delete before any of its
   * storage objects are removed. The standalone update commits before the
   * storage work, so a partial object removal leaves the row claimed: restore
   * refuses it and a retry can finish deleting the remaining objects and row.
   *
   * Returns true when the row exists and is claimed (just acquired or left by
   * an interrupted delete), false when it is already gone.
   */
  async claimFileForDeletion(org: string, id: string): Promise<boolean> {
    const r = await this._file.model.file.updateMany({
      where: {
        id,
        organizationId: org,
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: new Date() },
    });
    if ((r?.count ?? 0) > 0) return true;

    // Zero rows updated: either a previous delete already claimed the row
    // (retry it) or it no longer exists.
    const existing = await this._file.model.file.findFirst({
      where: {
        id,
        organizationId: org,
        purgeClaimedAt: { not: null },
      },
      select: { id: true },
    });
    return !!existing;
  }

  /**
   * Hard-delete an expired trashed row after its storage object is gone.
   * The predicate is re-asserted so a file restored between the candidate read
   * and this write is not destroyed; only a claimed row is deleted so a purge
   * that lost the claim race cannot destroy a restored row. Returns the number
   * of rows actually deleted (0 when it was restored or already purged).
   */
  async deleteExpiredTrashedFile(org: string, id: string, cutoff: Date) {
    const r = await this._file.model.file.deleteMany({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
    return r.count;
  }

  async saveMediaInformation(
    org: string,
    data: SaveMediaInformationDto,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    const existing = await this._file.model.file.findFirst({
      where: { id: data.id, organizationId: org },
      select: {
        path: true,
        thumbnail: true,
        metadata: true,
        storageProviderId: true,
        storageIdentityKeys: true,
      },
    });
    const nextThumbnail =
      data.thumbnail === undefined ? existing?.thumbnail : data.thumbnail;
    const poster = existing
      ? generatedPosterUrlFromMetadata(existing.metadata)
      : null;
    const originalTiffPath = existing
      ? originalTiffPathFromMetadata(existing.metadata)
      : null;
    let resolvedIdentityOptions = identityOptions;
    if (!resolvedIdentityOptions && existing) {
      const loadedIdentityMetadata = await this.#storageConfigMetadataFor(org, [
        existing.storageProviderId,
      ]);
      resolvedIdentityOptions = this.#identityOptionsForPaths(
        existing.path,
        existing.storageProviderId,
        [nextThumbnail, poster, originalTiffPath],
        existing.storageProviderId,
        loadedIdentityMetadata,
        existing.storageIdentityKeys
      );
    }
    return this._file.model.file.update({
      where: {
        id: data.id,
        organizationId: org,
      },
      data: {
        alt: data.alt,
        thumbnail: data.thumbnail,
        thumbnailTimestamp: data.thumbnailTimestamp,
        ...(existing && resolvedIdentityOptions
          ? {
              storageIdentityKeys: storedFileStorageIdentityKeys(
                org,
                existing.path,
                nextThumbnail,
                poster,
                resolvedIdentityOptions,
                originalTiffPath
              ),
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        alt: true,
        thumbnail: true,
        path: true,
        thumbnailTimestamp: true,
      },
    });
  }

  async getFiles(
    org: string,
    page: number,
    search?: string,
    folderId?: string,
    type?: string,
    tag?: string,
    sort?: string,
    order?: string,
    limit?: number,
    // AI Designer intermediates (metadata.aiDesigner) flood the library — one
    // run mints ~15 internal files. Hidden by default; internal AI-designer
    // code paths that genuinely need them opt in. Direct access (getFileById,
    // path loads) is unaffected, so delivered designs keep rendering.
    includeAiDesigner?: boolean,
    // A `?highlight=` deep link names one file to surface (agent/studio result
    // cards). It is pinned onto the first page when the folder listing would
    // page it out; see the tail of this method.
    highlight?: string
  ) {
    const pageNum = (page || 1) - 1;
    const pageSize = limit || 18;
    const trimmedSearch = search?.trim();

    const where: any = {
      organizationId: org,
      deletedAt: null as null,
    };

    const and: any[] = libraryVisibilityClauses(includeAiDesigner);

    if (trimmedSearch) {
      where.OR = [
        { originalName: { contains: trimmedSearch, mode: 'insensitive' } },
        { name: { contains: trimmedSearch, mode: 'insensitive' } },
      ];
    }

    if (folderId !== undefined) {
      where.folderId = folderId === 'null' ? null : folderId;
    }

    if (type) {
      // AND, not OR — `where.OR` already carries the search clause above.
      and.push(typeFilterClause(type));
    }

    if (and.length) {
      where.AND = and;
    }

    if (tag) {
      where.tags = { contains: tag, mode: 'insensitive' };
    }

    const direction = order === 'asc' ? 'asc' : 'desc';
    let orderBy: any[];
    if (sort === 'lastUsedAt') {
      orderBy = [
        { lastUsedAt: { sort: direction, nulls: 'last' } },
        { createdAt: direction },
        { id: direction },
      ];
    } else if (sort === 'usageCount') {
      orderBy = [
        { usageCount: direction },
        { lastUsedAt: { sort: direction, nulls: 'last' } },
        { createdAt: direction },
        { id: direction },
      ];
    } else {
      const field =
        sort === 'name' ? 'name' : sort === 'size' ? 'fileSize' : sort === 'type' ? 'type' : 'createdAt';
      orderBy = [{ [field]: direction }, { id: direction }];
    }

    const query = { where };

    // The listing shape shared by the page query and the highlight pin below.
    const listSelect = {
      id: true,
      name: true,
      originalName: true,
      path: true,
      thumbnail: true,
      alt: true,
      thumbnailTimestamp: true,
      fileSize: true,
      type: true,
      tags: true,
      description: true,
      folderId: true,
      createdAt: true,
      // metadata.dimensions lets the designer media picker place an image
      // without a blocking full-image probe.
      metadata: true,
      folder: {
        select: {
          id: true,
          name: true,
        },
      },
    };

    // Count and page are independent reads over the same `where` — awaiting
    // them one after the other doubled the latency of every folder click.
    const [total, results] = await Promise.all([
      this._file.model.file.count(query),
      this._file.model.file.findMany({
        where,
        orderBy,
        select: listSelect,
        skip: pageNum * pageSize,
        take: pageSize,
      }),
    ]);

    // A `?highlight=` deep link must find its file even in a busy folder where
    // the artifact sorts onto a later page. Pin it to page 1 — same `where`, so
    // it stays org-scoped, non-deleted, inside the requested folder and inside
    // the user's filters. Later pages never pin: the user has moved on.
    if (
      highlight &&
      pageNum === 0 &&
      !results.some((file: { id: string }) => file.id === highlight)
    ) {
      const pinned = await this._file.model.file.findMany({
        where: { ...where, id: highlight },
        select: listSelect,
        take: 1,
      });
      if (pinned.length) results.unshift(pinned[0]);
    }

    const pages = Math.ceil(total / pageSize);

    return { pages, results };
  }

  // ── Folder CRUD ──────────────────────────────────────────────

  findFoldersByParent(org: string, parentId: string) {
    return this._fileFolder.model.fileFolder.findMany({
      where: { organizationId: org, parentId },
      select: { id: true, name: true },
    });
  }

  findFolderByName(org: string, name: string, parentId: string | null) {
    return this._fileFolder.model.fileFolder.findFirst({
      where: { organizationId: org, name, parentId },
      select: { id: true },
    });
  }

  createFolder(org: string, data: {
    name: string;
    parentId?: string;
    description?: string;
    tags?: string[];
    color?: string;
    storageProviderId?: string;
  }) {
    return this._fileFolder.model.fileFolder.create({
      data: {
        organizationId: org,
        name: data.name,
        parentId: data.parentId || null,
        description: data.description || null,
        tags: data.tags ? JSON.stringify(data.tags) : null,
        color: data.color || null,
        storageProviderId: data.storageProviderId || null,
      },
    });
  }

  getFolder(org: string, id: string) {
    return this._fileFolder.model.fileFolder.findFirst({
      where: { id, organizationId: org },
      include: {
        _count: {
          select: { files: true, designs: true, children: true },
        },
      },
    });
  }

  updateFolder(
    org: string,
    id: string,
    data: {
      name?: string;
      description?: string;
      tags?: string[];
      color?: string;
    }
  ) {
    return this._fileFolder.model.fileFolder.update({
      where: { id, organizationId: org },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.tags !== undefined ? { tags: JSON.stringify(data.tags) } : {}),
        ...(data.color !== undefined ? { color: data.color } : {}),
      },
    });
  }

  async deleteFolder(org: string, id: string) {
    const folder = await this._fileFolder.model.fileFolder.findUnique({
      where: { id, organizationId: org },
    });

    if (!folder) {
      return null;
    }

    // The folderId/parentId FKs are ON DELETE SET NULL: deleting the row
    // unfiles its files/designs and re-parents child folders to root. The emptiness
    // decision lives in the service (see deleteFolder there).
    return this._fileFolder.model.fileFolder.delete({
      where: { id, organizationId: org },
    });
  }

  // Counts for the service's not-empty guard. Soft-deleted files/designs are excluded:
  // a folder holding only trashed contents counts as empty.
  async countFolderActiveContents(org: string, id: string) {
    const [files, designs, children] = await Promise.all([
      this._file.model.file.count({
        where: { folderId: id, organizationId: org, deletedAt: null, AND: libraryVisibilityClauses() },
      }),
      this._fileFolder.model.design.count({
        where: { folderId: id, organizationId: org, deletedAt: null },
      }),
      this._fileFolder.model.fileFolder.count({
        where: { parentId: id, organizationId: org },
      }),
    ]);
    return { files, designs, children };
  }

  async getFolderTree(org: string) {
    const folders = await this._fileFolder.model.fileFolder.findMany({
      where: { organizationId: org },
      include: {
        _count: {
          select: { files: true, designs: true, children: true },
        },
        storageProvider: {
          // organizationId is selected only to org-scope the join below; it is
          // stripped from the response.
          select: { id: true, type: true, name: true, organizationId: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    const counts = await this._file.model.file.groupBy({
      by: ['folderId'],
      where: { organizationId: org, deletedAt: null, AND: libraryVisibilityClauses() },
      _count: { _all: true },
    });
    const countByFolder = new Map(counts.map((row) => [row.folderId, row._count._all]));
    const visibleFolders = folders.map((folder) => {
      const provider = folder.storageProvider;
      // Defense in depth for rows written before creation validated the
      // binding: never echo another org's provider through the folder tree.
      const ownProvider = provider && provider.organizationId === org ? provider : null;
      return {
        ...folder,
        storageProviderId: ownProvider ? folder.storageProviderId : null,
        storageProvider: ownProvider
          ? { id: ownProvider.id, type: ownProvider.type, name: ownProvider.name }
          : null,
        _count: { ...folder._count, files: countByFolder.get(folder.id) || 0 },
      };
    });
    return this._buildTree(visibleFolders);
  }

  private _buildTree(folders: any[], parentId: string | null = null): any[] {
    return folders
      .filter((f) => f.parentId === parentId)
      .map((f) => ({
        ...f,
        children: this._buildTree(folders, f.id),
      }));
  }

  // ── File Operations ─────────────────────────────────────────

  moveFile(org: string, fileId: string, folderId: string | null) {
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: { folderId },
    });
  }

  // Cross-provider moves relocate the bytes, so the row's `path` changes along
  // with the folder. Refresh the stored storage-object identities too so the
  // old path is no longer protected and the new path is.
  async moveFileWithPath(
    org: string,
    fileId: string,
    folderId: string | null,
    newPath: string,
    storageProviderId: string | null,
    identityOptions?: StoredStorageIdentityOptions,
  ) {
    const existing = await this._file.model.file.findFirst({
      where: { id: fileId, organizationId: org },
      select: {
        path: true,
        thumbnail: true,
        metadata: true,
        storageProviderId: true,
        storageIdentityKeys: true,
      },
    });
    const poster = existing
      ? generatedPosterUrlFromMetadata(existing.metadata)
      : null;
    const originalTiffPath = existing
      ? originalTiffPathFromMetadata(existing.metadata)
      : null;
    let resolvedIdentityOptions = identityOptions;
    if (!resolvedIdentityOptions && existing) {
      // Cross-provider moves copy only the primary object. Any thumbnail,
      // generated poster or retained TIFF that remains behind keeps its
      // previous provider ownership instead of inheriting the destination
      // provider.
      const loadedIdentityMetadata = await this.#storageConfigMetadataFor(org, [
        storageProviderId,
        existing.storageProviderId,
      ]);
      resolvedIdentityOptions = this.#identityOptionsForPaths(
        newPath,
        storageProviderId,
        [existing.thumbnail, poster, originalTiffPath],
        existing.storageProviderId,
        loadedIdentityMetadata,
        existing.storageIdentityKeys
      );
    }
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: {
        folderId,
        path: newPath,
        storageProviderId,
        ...(existing && resolvedIdentityOptions
          ? {
              storageIdentityKeys: storedFileStorageIdentityKeys(
                org,
                newPath,
                existing.thumbnail,
                poster,
                resolvedIdentityOptions,
                originalTiffPath
              ),
            }
          : {}),
      },
    });
  }

  async bulkDelete(org: string, ids: string[]) {
    await this._file.model.file.updateMany({
      where: {
        id: { in: ids },
        organizationId: org,
      },
      data: { deletedAt: new Date() },
    });
    return { success: true };
  }

  // 1.2: org-scoped so a foreign file id can never be relocated/detached, even
  // if a future caller forgets the controller-level ownership pre-filter.
  bulkMove(
    org: string,
    ids: string[],
    folderId: string | null,
    storageProviderId: string | null
  ) {
    return this._file.model.file.updateMany({
      where: { id: { in: ids }, organizationId: org },
      data: { folderId, storageProviderId },
    });
  }

  // Full file records for a set of ids (org-scoped, non-deleted). Same select
  // shape as getFiles() so callers get the FileItem shape used by the /files UI.
  async getByIds(org: string, ids: string[]) {
    if (!ids.length) return [];
    return this._file.model.file.findMany({
      where: { id: { in: ids }, organizationId: org, deletedAt: null as null },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        thumbnailTimestamp: true,
        fileSize: true,
        type: true,
        tags: true,
        description: true,
        folderId: true,
        createdAt: true,
        metadata: true,
        folder: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * Video files with no stored thumbnail yet (org-scoped, non-deleted, oldest
   * first) — the backfill set for video thumbnail generation. Bounded by
   * `limit`; matches both `File.type` vocabularies (see typeFilterClause).
   * Pages by the composite `(createdAt, id)` key because rows that gain a
   * thumbnail leave this filter: a plain `cursor`/`skip` would drop the row
   * after the last processed one.
   */
  findVideosWithoutThumbnail(
    org: string,
    limit: number,
    cursor?: { createdAt: Date; id: string }
  ) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null as null,
        thumbnail: null,
        AND: [
          ...libraryVisibilityClauses(),
          ...(cursor
            ? [{
                OR: [
                  { createdAt: { gt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { gt: cursor.id } },
                ],
              }]
            : []),
        ],
        ...typeFilterClause('video'),
      },
      select: { id: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  }

  async searchFiles(org: string, query: string, folderId?: string) {
    const where: any = {
      organizationId: org,
      deletedAt: null as null,
      AND: libraryVisibilityClauses(),
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { originalName: { contains: query, mode: 'insensitive' } },
        { tags: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
      ],
    };

    if (folderId) {
      where.folderId = folderId;
    }

    return this._file.model.file.findMany({
      where,
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        fileSize: true,
        type: true,
        tags: true,
        description: true,
        folderId: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async getFilesByFolder(org: string, folderId: string, page: number, limit: number = 18) {
    const pageNum = (page || 1) - 1;

    const where = {
      organizationId: org,
      deletedAt: null as null,
      AND: libraryVisibilityClauses(),
      folderId,
    };

    const pages = Math.ceil((await this._file.model.file.count({ where })) / limit);
    const results = await this._file.model.file.findMany({
      where,
      // Newest first; the id tie-breaker keeps tied createdAt rows in a
      // deterministic position across offset pages.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        thumbnailTimestamp: true,
        fileSize: true,
        type: true,
        tags: true,
        description: true,
        folderId: true,
        createdAt: true,
      },
      skip: pageNum * limit,
      take: limit,
    });

    return { pages, results };
  }

  async getFolderContents(org: string, folderId: string) {
    const visibility = libraryVisibilityClauses();
    const [fileCount, childFolders, childCounts] = await Promise.all([
      this._file.model.file.count({
        where: { folderId, organizationId: org, deletedAt: null as null, AND: visibility },
      }),
      this._fileFolder.model.fileFolder.findMany({
        where: { parentId: folderId, organizationId: org },
        select: { id: true, name: true },
      }),
      this._file.model.file.groupBy({
        by: ['folderId'],
        where: { organizationId: org, deletedAt: null, AND: visibility },
        _count: { _all: true },
      }),
    ]);
    const countByFolder = new Map(childCounts.map((row) => [row.folderId, row._count._all]));
    return {
      fileCount,
      childFolders: childFolders.map((folder) => ({
        ...folder,
        _count: { files: countByFolder.get(folder.id) || 0 },
      })),
    };
  }

  updateFileTags(org: string, fileId: string, tags: string[]) {
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: { tags: JSON.stringify(tags) },
    });
  }

  updateFileDescription(org: string, fileId: string, description: string) {
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: { description },
    });
  }

  /**
   * Renames the *display* name only.
   *
   * Every browse surface shows `originalName || name`, and uploads always
   * populate `originalName` — so writing `name` alone (as this used to) changed
   * nothing the user could see. `name` stays untouched on purpose: it holds the
   * randomized storage filename whose extension backs the list view's Type
   * column and the `@@index([name])` search path.
   */
  renameFile(org: string, fileId: string, originalName: string) {
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: { originalName },
    });
  }

  softDeleteFile(org: string, fileId: string) {
    return this._file.model.file.update({
      where: { id: fileId, organizationId: org },
      data: { deletedAt: new Date() },
    });
  }

  /** AI Designer asset intermediates stamped with the given session id. */
  findAiDesignerSessionAssetFiles(org: string, sessionId: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null as null,
        AND: [
          { metadata: { path: ['aiDesigner'], equals: 'asset' } },
          { metadata: { path: ['sessionId'], equals: sessionId } },
        ],
      },
      select: { id: true },
    });
  }

  /**
   * Live delivery `File` rows a design's last preview registration minted —
   * one per page. A revision registers a fresh set, and this is how the
   * superseded set (ALL pages, not just the design's page-1 preview pointer)
   * is found and retired. The stamp deliberately avoids the `aiDesigner` and
   * `internal` metadata keys: delivered previews ARE library files.
   */
  findAiDesignerDeliveryPreviews(org: string, designId: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null as null,
        AND: [
          {
            metadata: {
              path: ['aiDesignerDelivery'],
              equals: 'preview',
            },
          },
          { metadata: { path: ['designId'], equals: designId } },
        ],
      },
      select: { id: true, path: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Of the given ids, the ones actually stamped as AI Designer references. */
  findAiDesignerReferenceFiles(org: string, ids: string[]) {
    if (!ids.length) return Promise.resolve([]);
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null as null,
        id: { in: ids },
        metadata: { path: ['aiDesigner'], equals: 'reference' },
      },
      select: { id: true },
    });
  }

  /** Batch soft-delete; only live rows are touched. Returns the row count. */
  async softDeleteMany(org: string, ids: string[]) {
    if (!ids.length) return 0;
    const r = await this._file.model.file.updateMany({
      where: { id: { in: ids }, organizationId: org, deletedAt: null as null },
      data: { deletedAt: new Date() },
    });
    return r.count;
  }

  /**
   * Restore a trashed file only while no purge has claimed it. The condition is
   * part of the write predicate so a concurrent purge claim wins atomically:
   * when the claim commits first this update matches no row and returns null;
   * when the restore commits first the purge's claim predicate fails.
   */
  async restoreFile(org: string, fileId: string) {
    try {
      return await this._file.model.file.update({
        where: { id: fileId, organizationId: org, purgeClaimedAt: null },
        data: { deletedAt: null },
      });
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'P2025') return null;
      throw err;
    }
  }

  getTrashedFiles(org: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: { not: null },
        AND: libraryVisibilityClauses(),
      },
      orderBy: { deletedAt: 'desc' },
    });
  }

  findSubmissionFileByJob(org: string, jobId: string) {
    return this._file.model.file.findFirst({
      where: {
        organizationId: org,
        deletedAt: null,
        metadata: { path: ['mediaJobId'], equals: jobId },
        AND: [{ metadata: { path: ['internal'], equals: 'design-submission' } }],
      },
    });
  }

  /** Live artifacts stamped with a Bulk Create media-job id (row files + imported row images). */
  findFilesByJobId(org: string, jobId: string) {
    return this._file.model.file.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        metadata: { path: ['jobId'], equals: jobId },
      },
      select: { id: true },
    });
  }

  /**
   * Hosted (Postmill-storage) bytes. Provenance comes from the `File` row's own
   * `storageProviderId`, never its folder ancestry: force-deleting a BYO folder
   * sets `folderId = null` while its bytes stay in the BYO bucket.
   *
   * `byoEntitled` is the org's current live BYO-storage entitlement. When
   * entitled, files owned by an org-owned non-LOCAL provider are excluded (they
   * live in the org's own bucket); platform (`NULL`) and `LOCAL` bytes, plus
   * rows with foreign provider configs, stay counted. When unentitled, every
   * live library row is counted so a downgraded org cannot keep excluding
   * provider-backed bytes from hosted usage. Job-owned queue artifacts are
   * operational data with their own retention and are always excluded.
   *
   * `excludeFileId` removes one row from the total. A cross-provider migration
   * moves an existing `File` row between backends: its bytes are already part
   * of the org total when the destination quota is checked, so a caller
   * admitting the copied object must discount that row to avoid counting the
   * same file twice.
   */
  async getMediaQueueArtifactBytes(org: string, tx?: Prisma.TransactionClient): Promise<number> {
    const fileModel = tx ? tx.file : this._file.model.file;
    const result = await fileModel.aggregate({
      _sum: { fileSize: true },
      where: {
        organizationId: org,
        deletedAt: null,
        queueArtifactExpiresAt: { not: null },
      },
    });
    return result._sum.fileSize ?? 0;
  }

  async getStorageBytes(
    org: string,
    txOrOptions?: Prisma.TransactionClient | StorageBytesOptions,
    options?: { byoEntitled?: boolean },
  ): Promise<number> {
    const isTx =
      !!txOrOptions &&
      typeof txOrOptions === 'object' &&
      'file' in (txOrOptions as Record<string, unknown>);
    const tx = isTx ? (txOrOptions as Prisma.TransactionClient) : undefined;
    const opts: StorageBytesOptions = isTx
      ? (options ?? {})
      : (txOrOptions as StorageBytesOptions | undefined) ?? {};
    const { excludeFileId } = opts;
    const byoEntitled = opts.byoEntitled === true;
    const fileModel = tx ? tx.file : this._file.model.file;
    const result = await fileModel.aggregate({
      _sum: { fileSize: true },
      where: {
        organizationId: org,
        deletedAt: null,
        queueArtifactExpiresAt: null,
        ...(excludeFileId ? { id: { not: excludeFileId } } : {}),
        ...(byoEntitled
          ? {
              OR: [
                { storageProviderId: null },
                {
                  storageProvider: {
                    is: { organizationId: { not: org } },
                  },
                },
                {
                  storageProvider: {
                    is: {
                      organizationId: org,
                      type: StorageProviderType.LOCAL,
                    },
                  },
                },
              ],
            }
          : {}),
      },
    });
    return result._sum.fileSize ?? 0;
  }
}
