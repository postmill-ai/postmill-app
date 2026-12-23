import { BadRequestException, ConflictException, HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import {
  FileRepository,
  mediaCategoryFromMime,
  mimeFromStoredFile,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { FileUsageAction, FileUsageRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file-usage.repository';
import { Organization } from '@prisma/client';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { SaveMediaInformationDto } from '@postmill-ai/nestjs-libraries/dtos/file/save.media.information.dto';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import {
  CappedStreamError,
  readResponseCapped,
} from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import { detectTextDocument, STORED_ARTIFACT_ALLOWED_MIME } from '@postmill-ai/provider-kernel';
import { parsePostmillFileMetadataStream } from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import { DESIGN_IMPORT_MAX_BYTES } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { getPlatformStorageConfig } from '@postmill-ai/helpers/storage/platform-storage';
import { redactErrorForTelemetry } from '@postmill-ai/nestjs-libraries/utils/url-redaction';
import {
  canonicalizeStorageObjectPath,
  canonicalizeStoragePrefix,
  canonicalStoragePath,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storageObjectCandidateFlatKeyScopes,
  storageObjectIdentityKeys,
  storagePathForLog,
  storagePathVariants,
  storageProviderTypeUsesFlatKey,
  unresolvedStorageIdentityKey,
  type StorageConfigIdentityMetadata,
  type StoredStorageIdentityOptions,
  type StoredStorageObjectIdentityOptions,
} from './storage-object-path';
import { isStoragePathWithinPrefixes } from '@postmill-ai/nestjs-libraries/upload/storage-path';
import { Readable } from 'stream';

export {
  canonicalStoragePath,
  storagePathForLog,
  storagePathVariants,
} from './storage-object-path';

export interface CopyCleanupOutcome {
  /** True when the copied destination object is no longer in storage. */
  removed: boolean;
  /** Copied path left untracked in storage when removal failed. */
  path?: string;
}

export interface ImportFromPathResult {
  buffer: Buffer;
  fileSize: number;
  /** Destination storage config for the folder (null = platform/root). */
  configId: string | null;
  /** Path to record on the File row. Differs from the request when the bytes
   * had to be copied into the destination folder's storage provider. */
  path: string;
  /**
   * Folder to file the row in when it differs from the requested folder. Set
   * only by the fallback that keeps the row at the owning provider's root.
   * `null` means the library root (the base provider's root).
   */
  folderId?: string | null;
  /** User-facing notice explaining a fallback destination. */
  notice?: string;
  /**
   * Best-effort removal of a copied object when the File row cannot be saved.
   * Resolves true when the copy was removed, false when removal failed and the
   * copied object remains in storage. Never throws.
   */
  cleanup?: () => Promise<boolean>;
  /** Best-effort removal of an unreferenced source export after the File row
   * is committed. Never removes a path still referenced by a File row. */
  removeSource?: () => Promise<void>;
}

/**
 * True when the resolved adapter reduces any URL/path to its last path segment
 * before reading or removing it. Org-mounted S3-family, R2, and MediaLocker
 * adapters extract the basename (flat key), while LOCAL and the platform S3
 * base adapter keep the tenant/path-relative key. Unknown adapters (for
 * example lightweight test doubles) are treated as flat-key conservatively so
 * a tracked object is never unlinked, but their identity is still scoped to the
 * path origin or directory so equal basenames in other namespaces do not match.
 */
function adapterUsesFlatObjectKey(
  adapter: { type?: unknown } | null | undefined,
  configId: string | null | undefined,
): boolean {
  const type = typeof adapter?.type === 'string' ? adapter.type : undefined;
  if (!type) {
    return true;
  }
  if (type === 'LOCAL') {
    return false;
  }
  // The platform S3 base adapter has no provider config id and maps
  // tenant-prefixed paths; an org-mounted S3 config has a config id.
  if (type === 'S3' && (configId === null || configId === undefined)) {
    return false;
  }
  return true;
}

/**
 * Add each variant's relative path under every owned canonical prefix so raw
 * row lookups see all equivalent public-base spellings of the same object.
 * Matching runs on the canonical spelling of both the variant and the prefix,
 * so uppercase hosts, padded URLs, and pchar path characters (for example `@`
 * or `&`) still expand correctly.
 */
function expandStorageAliasVariants(
  variants: Set<string>,
  canonicalPrefixes: readonly string[],
): void {
  for (const variant of [...variants]) {
    const canonicalVariant = canonicalStoragePath(variant);
    const candidates = new Set([variant]);
    if (canonicalVariant) candidates.add(canonicalVariant);
    for (const candidate of candidates) {
      for (const prefix of canonicalPrefixes) {
        if (!candidate.startsWith(prefix)) continue;
        const relativePath = candidate.slice(prefix.length);
        if (!relativePath) continue;
        for (const targetPrefix of canonicalPrefixes) {
          variants.add(`${targetPrefix}${relativePath}`);
        }
      }
    }
  }
}

// NOTE (6.3): `image/svg+xml` is intentionally NOT allowed. Iconify serves icons
// as raw SVG, and SVG is an active document (it can carry <script>/onload/xlink
// payloads) served from our own origin — importing it verbatim would be stored
// XSS. So icon "Save to Files" is a dead path by design: it must be RASTERIZED
// client-side (SVG → PNG on a canvas) before hitting /files/import, or ingested
// through a dedicated server-side SVG sanitizer. Do NOT "fix" the dead save by
// adding 'image/svg+xml' here without one of those in place.
// The one server-side exception is `rasterizeSvg` on importFromUrl (licensed
// content-pack downloads): the SVG is rendered to a PNG and only the PNG is stored.
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'image/bmp', 'image/tiff', 'video/mp4',
  // Keep in lockstep with UPLOAD_ALLOWED_MIME_TYPES (helpers/upload-limits.client).
  'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/ogg', 'audio/webm',
  'audio/x-m4a', 'audio/aac', 'audio/x-wav',
  'application/pdf',
]);

const MAX_IMPORT_SIZE = 512 * 1024 * 1024; // 512 MB

// Retention hard-purge: bounded pages so a backlog cannot hold the sweep or
// blow the Inngest step timeout (the next cron tick continues from the tail).
const FILE_PURGE_BATCH = 500;
const FILE_PURGE_MAX_BATCHES = 50; // <= 25k rows/run
const MEDIA_QUEUE_PURGE_BATCH = 25;
const MEDIA_QUEUE_PURGE_TIME_BUDGET_MS = 5 * 60 * 1000;
const MEDIA_QUEUE_PURGE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/**
 * True only when the provider has told us the object is already absent, so
 * dropping the File row cannot strand stored bytes. S3/R2 `DeleteObject` is
 * idempotent and reports success for a missing key; local storage rejects with
 * ENOENT, and MediaLocker reports a missing key with a typed message. Any other
 * failure (outage, auth, unknown 404 such as a missing bucket) is NOT absence
 * and must stay retryable.
 */
export function isStorageObjectAlreadyAbsent(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    Code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  return (
    e.code === 'ENOENT' ||
    e.code === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.name === 'NoSuchKey' ||
    (typeof e.message === 'string' &&
      e.message.startsWith('MediaLocker object not found for key '))
  );
}

const SVG_RASTER_MAX_EDGE = 2048;

// Canonical display extension per stored MIME (only types with one obvious extension).
const MIME_EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/tiff': ['tif', 'tiff'],
  'video/mp4': ['mp4'],
  'video/webm': ['webm'],
  'video/quicktime': ['mov'],
  'audio/mpeg': ['mp3'],
  'audio/wav': ['wav'],
  'audio/x-wav': ['wav'],
  'audio/ogg': ['ogg'],
  'application/pdf': ['pdf'],
};
const KNOWN_EXTENSIONS = new Set([...Object.values(MIME_EXTENSIONS).flat(), 'svg']);

/**
 * Keep the display name's extension truthful about what was stored: when the
 * name ends in a known media extension that disagrees with the stored MIME
 * (e.g. `x.jpg` for a rasterized SVG stored as PNG), swap it. Unknown or
 * absent extensions are left alone.
 */
export function nameMatchingMime(name: string, mime: string): string {
  const exts = MIME_EXTENSIONS[mime];
  const match = /\.([a-z0-9]{2,5})$/i.exec(name);
  if (!exts || !match) return name;
  const ext = match[1].toLowerCase();
  if (!KNOWN_EXTENSIONS.has(ext) || exts.includes(ext)) return name;
  return `${name.slice(0, -ext.length)}${exts[0]}`;
}

/**
 * Render an SVG download to PNG (never store the active SVG document). Returns
 * null when the bytes are not an SVG. The header can be wrong, so sharp's own
 * format detection is the authority.
 */
async function rasterizeSvgBuffer(buffer: Buffer, contentType: string): Promise<Buffer | null> {
  if (contentType !== 'image/svg+xml' && !buffer.subarray(0, 4096).toString('utf8').includes('<svg')) {
    return null;
  }
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buffer).metadata().catch(() => null);
  if (meta?.format !== 'svg') return null;
  // Render at a density that puts the longest edge near SVG_RASTER_MAX_EDGE
  // (sharp rasterizes SVG at 72 dpi by default — tiny for icon-sized viewBoxes).
  const longest = Math.max(meta.width || 0, meta.height || 0) || SVG_RASTER_MAX_EDGE;
  const density = Math.min(100000, Math.max(1, (72 * SVG_RASTER_MAX_EDGE) / longest)); // sharp caps density at 1e5
  try {
    return await sharp(buffer, { density })
      .resize({ width: SVG_RASTER_MAX_EDGE, height: SVG_RASTER_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    throw new HttpException('Could not convert the SVG download to an image', 415);
  }
}


const storagePathFilename = (filePath: string): string => {
  let pathname: string;
  try {
    pathname = new URL(filePath).pathname;
  } catch {
    pathname = filePath.split('?')[0];
  }
  const segment = pathname.split('/').pop() || '';
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * Resolve the MIME type of an object being copied between storage providers.
 * `file-type` supplies magic-byte detection for media and PDFs; text documents
 * have no magic bytes, so fall back to the same extension+UTF-8 detection the
 * upload pipe uses. Active types (HTML/SVG) never match either path.
 */
const resolveCopyContentType = async (
  buffer: Buffer,
  filePath: string,
): Promise<string | undefined> => {
  const detected = await fromBuffer(buffer);
  if (detected?.mime) return detected.mime;
  const filename = storagePathFilename(filePath);
  const textDocument = await detectTextDocument({
    originalname: filename,
    buffer,
  });
  if (textDocument?.mime) return textDocument.mime;
  const lower = filename.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return undefined;
};

@Injectable()
export class FileService {
  private readonly _logger = new Logger(FileService.name);

  constructor(
    private _fileRepository: FileRepository,
    private _storageService: StorageService,
    @Optional() private _fileUsageRepository?: FileUsageRepository,
    // Optional so direct `new FileService(repo, storage)` in tests stays valid;
    // Nest still injects the provider because it is registered in DatabaseModule.
    @Optional()
    private _notificationService?: NotificationService,
    @Optional() private _aiSettingsService?: AiSettingsService
  ) {}

  async recordUsage(
    org: string,
    fileId: string,
    action: FileUsageAction,
    actionId: string
  ) {
    if (!this._fileUsageRepository) throw new Error('File usage repository is unavailable');
    const result = await this._fileUsageRepository.record(org, fileId, action, actionId);
    if (result === 'missing') throw new HttpException('File not found', 404);
    if (result === 'conflict') throw new HttpException('Action ID was already used for another action', 409);
    return { success: true, recorded: result === 'recorded' };
  }

  /**
   * The composer calls this when an upload finished but the field it was
   * dropped into cannot attach media (the thread finisher stores text only).
   * The File rows already exist and consume quota, so the completed media must
   * not disappear silently: create a persistent in-app notice for the person
   * who uploaded it, pointing at Files.
   *
   * Only ids owned by the organization are announced — an unknown or
   * cross-tenant id is ignored rather than leaking another org's file name.
   */
  async notifySavedWithoutDestination(
    orgId: string,
    userId: string,
    fileIds: string[]
  ): Promise<{ notified: boolean }> {
    const uniqueIds = [...new Set(fileIds)];
    const rows = await this._fileRepository.getByIds(orgId, uniqueIds);
    if (!rows.length || !this._notificationService) {
      return { notified: false };
    }

    const names = rows
      .slice(0, 3)
      .map((row) => row.originalName || row.name);
    const label = names.join(', ');
    const remaining = rows.length - names.length;
    const subject =
      rows.length === 1
        ? `${label} was saved to Files`
        : `${label}${remaining > 0 ? ` and ${remaining} more` : ''} were saved to Files`;

    try {
      await this._notificationService.notify({
        orgId,
        category: 'media',
        title: 'Media saved to Files',
        message: `${subject} because the field it was added to cannot attach media. Open Files to find ${rows.length === 1 ? 'it' : 'them'}.`,
        link: '/files',
        metadata: {
          reason: 'no-media-destination',
          fileIds: rows.map((row) => row.id),
        },
        // Only the member who performed the upload, in-app only: this is a
        // recovery notice for a just-completed action, not an email/push alert.
        targetUserIds: [userId],
        inAppTargetUserId: userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Saved-media notice for org=${orgId} failed: ${(err as Error)?.message}`
      );
      return { notified: false };
    }

    return { notified: true };
  }

  /**
   * A completed composer upload can arrive after the editor that owned it is
   * gone. The File rows already exist (and consumed quota), so record a
   * persistent in-app notice for the uploader pointing at Files instead of
   * leaving the media discoverable only by browsing the library.
   *
   * Only ids owned by the organization are announced — an unknown or
   * cross-tenant id is ignored rather than leaking another org's file name.
   */
  async notifySavedMedia(
    orgId: string,
    userId: string,
    fileIds: string[]
  ): Promise<{ notified: boolean }> {
    const uniqueIds = [...new Set(fileIds)];
    if (!uniqueIds.length || !this._notificationService) {
      return { notified: false };
    }

    const rows = await this._fileRepository.getByIds(orgId, uniqueIds);
    if (!rows.length) {
      return { notified: false };
    }

    const names = rows
      .slice(0, 3)
      .map((row) => row.originalName || row.name);
    const label = names.join(', ');
    const remaining = rows.length - names.length;
    const subject =
      rows.length === 1
        ? `${label} finished uploading to Files but could not be attached to your post`
        : `${label}${remaining > 0 ? ` and ${remaining} more` : ''} finished uploading to Files but could not be attached to your post`;

    try {
      await this._notificationService.notify({
        orgId,
        category: 'media',
        title: 'Upload saved to Files',
        message: `${subject}. Open Files to find ${rows.length === 1 ? 'it' : 'them'}.`,
        link: '/files',
        metadata: {
          reason: 'composer-left',
          fileIds: rows.map((row) => row.id),
        },
        // Only the member who performed the upload, in-app only: this is a
        // recovery notice for a just-completed action, not an email, push or
        // linked-chat alert. Both targeting and the per-recipient delivery row
        // keep it out of every other organization member's bell/list/count.
        targetUserIds: [userId],
        inAppTargetUserId: userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Saved-media notice for org=${orgId} failed: ${(err as Error)?.message}`
      );
      return { notified: false };
    }

    return { notified: true };
  }

  /** Every stored object a File row owns, deduplicated in reference order. */
  #fileStoragePaths(file: {
    path: string;
    thumbnail?: string | null;
    metadata?: unknown;
  }): string[] {
    return [
      ...new Set(
        [
          file.path,
          file.thumbnail,
          generatedPosterUrlFromMetadata(file.metadata),
          originalTiffPathFromMetadata(file.metadata),
        ].filter(
          (path): path is string => typeof path === 'string' && !!path
        )
      ),
    ];
  }

  /**
   * Resolve the owning provider config id for a row's secondary objects
   * (thumbnail, generated poster and retained original TIFF). Cross-provider
   * moves copy only the primary path, so those objects can still live on the
   * source provider; the returned map lets deletion route each one to the
   * adapter that holds it.
   * Unmatched paths are omitted and callers fall back to the row's provenance.
   */
  async #resolveSecondaryStorageOwners(
    orgId: string,
    primaryPath: string,
    paths: readonly string[]
  ): Promise<Map<string, string | null>> {
    const secondary = [...new Set(paths)].filter((path) => path !== primaryPath);
    if (!secondary.length) return new Map();
    const resolver = (this._storageService as unknown as {
      resolveStorageConfigIdsForPaths?: (
        orgId: string,
        filePaths: readonly string[]
      ) => Promise<Map<string, string | null>>;
    }).resolveStorageConfigIdsForPaths;
    if (typeof resolver !== 'function') return new Map();
    return resolver.call(this._storageService, orgId, secondary);
  }

  /**
   * Batch form used by the retention sweep so resolving owner prefixes costs
   * one lookup per organization per page instead of one per row. Failures are
   * reported per org so affected rows stay unclaimed for the next sweep
   * instead of being deleted through the wrong provider.
   */
  async #resolveBatchSecondaryStorageOwners(
    rows: ReadonlyArray<{
      organizationId: string;
      path: string;
      thumbnail?: string | null;
      metadata?: unknown;
    }>
  ): Promise<{
    owners: Map<string, string | null>;
    failedOrgs: Set<string>;
  }> {
    const owners = new Map<string, string | null>();
    const failedOrgs = new Set<string>();
    const resolver = (this._storageService as unknown as {
      resolveStorageConfigIdsForPaths?: (
        orgId: string,
        filePaths: readonly string[]
      ) => Promise<Map<string, string | null>>;
    }).resolveStorageConfigIdsForPaths;
    if (typeof resolver !== 'function') return { owners, failedOrgs };

    const byOrg = new Map<string, Set<string>>();
    for (const file of rows) {
      const secondary = this.#fileStoragePaths(file).filter(
        (path) => path !== file.path
      );
      if (!secondary.length) continue;
      let paths = byOrg.get(file.organizationId);
      if (!paths) {
        paths = new Set();
        byOrg.set(file.organizationId, paths);
      }
      for (const path of secondary) paths.add(path);
    }

    for (const [orgId, paths] of byOrg) {
      try {
        const resolved = await resolver.call(
          this._storageService,
          orgId,
          [...paths]
        );
        for (const [path, configId] of resolved) {
          owners.set(`${orgId}\0${path}`, configId);
        }
      } catch (err) {
        failedOrgs.add(orgId);
        this._logger?.warn?.(
          `Retention: could not resolve storage owners for secondary objects in org ${orgId}; keeping affected files for retry: ${(err as Error)?.message}`
        );
      }
    }

    return { owners, failedOrgs };
  }

  async #loadStorageConfigMetadataFor(
    orgId: string,
    storageProviderIds: readonly (string | null | undefined)[]
  ): Promise<{
    resolverAvailable: boolean;
    metadata: Map<string, StorageConfigIdentityMetadata>;
  }> {
    const metadata = new Map<string, StorageConfigIdentityMetadata>();
    const ids = [
      ...new Set(
        storageProviderIds.filter(
          (id): id is string => typeof id === 'string' && !!id
        )
      ),
    ];
    const resolver = (this._storageService as unknown as {
      getStorageIdentityMetadataForConfigs?: (
        orgId: string,
        providerIds: readonly string[]
      ) => Promise<Map<string, StorageConfigIdentityMetadata>>;
    }).getStorageIdentityMetadataForConfigs;
    if (typeof resolver !== 'function') {
      return { resolverAvailable: false, metadata };
    }
    if (!ids.length) {
      return { resolverAvailable: true, metadata };
    }
    // Do not swallow lookup failures: cleanup callers must fail closed and
    // persistence callers must persist an unresolved (non-v5) identity rather
    // than provider/path-only scopes that can miss same-bucket aliases.
    const resolved = await resolver.call(this._storageService, orgId, ids);
    if (resolved instanceof Map) {
      for (const [id, config] of resolved) {
        if (id) metadata.set(id, config);
      }
    }
    return { resolverAvailable: true, metadata };
  }

  /**
   * True when a resolved provider config is required to build the concrete
   * bucket-scoped identity but its metadata is absent. Minimal test doubles
   * without the metadata resolver retain the legacy provider/path fallback.
   */
  #hasMissingStorageIdentityMetadata(
    loaded: {
      resolverAvailable: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    },
    providerIds: readonly (string | null | undefined)[]
  ): boolean {
    if (!loaded.resolverAvailable) return false;
    return providerIds.some((providerId) => {
      if (typeof providerId !== 'string' || !providerId) return false;
      return !loaded.metadata.has(providerId);
    });
  }

  /** Missing metadata for cleanup candidates that need concrete bucket scopes. */
  #missingFlatKeyCleanupMetadata(
    loaded: {
      resolverAvailable: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    },
    targets: Iterable<{
      adapter: { type?: unknown } | null | undefined;
      configId: string | null;
    }>
  ): string[] {
    if (!loaded.resolverAvailable) return [];
    const missing: string[] = [];
    for (const target of targets) {
      const configId = target.configId;
      if (!configId) continue;
      if (!adapterUsesFlatObjectKey(target.adapter, configId)) continue;
      if (!loaded.metadata.has(configId)) missing.push(configId);
    }
    return [...new Set(missing)];
  }

  /**
   * Canonical directory prefixes for objects the organization actually owns.
   * Used to keep external thumbnail/poster URLs from contributing storage
   * identity keys, and to reject a client-supplied thumbnail outside tenant
   * storage. Optional in minimal test doubles.
   */
  async #storagePrefixesForOrg(
    orgId: string,
  ): Promise<string[] | undefined> {
    const getter = (
      this._storageService as unknown as {
        getOrgStoragePublicPrefixes?: (
          orgId: string,
        ) => Promise<string[] | null | undefined>;
      }
    ).getOrgStoragePublicPrefixes;
    if (typeof getter !== 'function') return undefined;
    try {
      const prefixes = await getter.call(this._storageService, orgId);
      return Array.isArray(prefixes) ? prefixes : undefined;
    } catch (err) {
      this._logger?.warn?.(
        `Could not resolve storage prefixes for org ${orgId}; external secondary URLs may remain keyed: ${(err as Error)?.message}`
      );
      return undefined;
    }
  }

  async #buildStorageIdentityOptions(
    orgId: string,
    entries: ReadonlyArray<{
      path: string | null | undefined;
      storageProviderId: string | null | undefined;
    }>
  ): Promise<StoredStorageIdentityOptions> {
    const providerIds = entries.map((entry) => entry.storageProviderId);
    let loaded: {
      resolverAvailable: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    };
    try {
      loaded = await this.#loadStorageConfigMetadataFor(orgId, providerIds);
    } catch (err) {
      this._logger?.warn?.(
        `Could not resolve storage config metadata for identity persistence in org ${orgId}; persisting the unresolved guard for reconciliation: ${(err as Error)?.message}`
      );
      return { unresolved: true };
    }
    if (this.#hasMissingStorageIdentityMetadata(loaded, providerIds)) {
      this._logger?.warn?.(
        `Storage config metadata is missing for one or more objects in org ${orgId}; persisting the unresolved guard for reconciliation`
      );
      return { unresolved: true };
    }
    const metadata = loaded.metadata;
    const objectOptions = new Map<string, StoredStorageObjectIdentityOptions>();
    const makeOptions = (
      providerId: string | null | undefined
    ): StoredStorageObjectIdentityOptions => {
      const resolvedProviderId = providerId ?? null;
      const config = resolvedProviderId
        ? metadata.get(resolvedProviderId) ?? null
        : null;
      return {
        storageProviderId: resolvedProviderId,
        storageConfig: config,
        flatKey: resolvedProviderId
          ? storageProviderTypeUsesFlatKey(
              config?.type,
              resolvedProviderId
            )
          : false,
      };
    };
    for (const entry of entries) {
      if (!entry.path) continue;
      objectOptions.set(entry.path, makeOptions(entry.storageProviderId));
    }
    const primary = entries.find((entry) => !!entry.path);
    const distinctPaths = new Set(
      entries
        .map((entry) => entry.path)
        .filter((path): path is string => typeof path === 'string' && !!path),
    );
    const storagePrefixes =
      distinctPaths.size > 1
        ? await this.#storagePrefixesForOrg(orgId)
        : undefined;
    return {
      ...makeOptions(primary?.storageProviderId),
      objectOptions,
      ...(storagePrefixes ? { storagePrefixes } : {}),
    };
  }

  async #buildFileStorageIdentityOptions(
    orgId: string,
    input: {
      path: string | null | undefined;
      thumbnail?: string | null;
      metadata?: unknown;
      storageProviderId?: string | null;
      generatedPosterUrl?: string | null;
    }
  ): Promise<StoredStorageIdentityOptions> {
    const primaryPath = input.path ?? '';
    const generatedPosterUrl =
      input.generatedPosterUrl !== undefined
        ? input.generatedPosterUrl
        : generatedPosterUrlFromMetadata(input.metadata);
    const originalTiffPath = originalTiffPathFromMetadata(input.metadata);
    const secondaryPaths = [
      ...new Set(
        [input.thumbnail, generatedPosterUrl, originalTiffPath].filter(
          (path): path is string => typeof path === 'string' && !!path
        )
      ),
    ].filter((path) => path !== primaryPath);
    let owners = new Map<string, string | null>();
    if (primaryPath && secondaryPaths.length) {
      try {
        owners = await this.#resolveSecondaryStorageOwners(
          orgId,
          primaryPath,
          secondaryPaths
        );
      } catch (err) {
        this._logger?.warn?.(
          `Could not resolve storage owners for secondary objects in org ${orgId}; persisting the unresolved guard for reconciliation: ${(err as Error)?.message}`
        );
        return { unresolved: true };
      }
    }
    const entries: Array<{
      path: string;
      storageProviderId: string | null;
    }> = [];
    if (primaryPath) {
      entries.push({
        path: primaryPath,
        storageProviderId: input.storageProviderId ?? null,
      });
    }
    for (const path of secondaryPaths) {
      entries.push({
        path,
        storageProviderId: owners.has(path)
          ? owners.get(path) ?? null
          : input.storageProviderId ?? null,
      });
    }
    return this.#buildStorageIdentityOptions(orgId, entries);
  }

  /**
   * Permanently delete a file: remove the underlying storage objects owned by
   * the row (primary path, separately stored thumbnail, and generated poster),
   * then hard-delete the DB row. Objects still referenced by another File row
   * in any organization — including trashed rows that can be restored, path /
   * identity aliases, and generated posters — are preserved. The reference
   * guard is global and fails closed while legacy identity rows are pending
   * backfill: a conservative guard throws a retryable 503 and retains the row
   * unclaimed/undeleted so its bytes stay tracked until reconciliation heals.
   * This is the lifecycle endpoint for trash emptying.
   *
   * The row is only dropped once every owned object is confirmed gone (deleted
   * now or already absent). A provider outage, auth denial, or unknown failure
   * must leave the row in place so the user can retry — deleting it would
   * strand the object with no path left to reach it. The row is durably claimed
   * before the first object is removed, so a partial removal cannot be restored
   * into a live row that points at missing bytes.
   */
  async deleteFile(org: string, id: string) {
    const file = await this._fileRepository.getFileById(org, id);
    if (!file) {
      throw new HttpException('File not found', 404);
    }

    // Resolve provenance from the File row, not the folder: a folder can be
    // detached/re-parented, but the bytes stay on their original backend.
    const primary = await this._storageService.resolveAdapterForFile(file, org);

    const storagePaths = new Set<string>(this.#fileStoragePaths(file));
    let ownerConfigIds: Map<string, string | null>;
    try {
      ownerConfigIds = await this.#resolveSecondaryStorageOwners(
        org,
        file.path,
        [...storagePaths]
      );
    } catch (err) {
      this._logger?.error?.(
        `Could not resolve storage owners for file ${id}: ${(err as Error).message}`
      );
      throw new HttpException(
        'Could not delete the stored file. Please try again later.',
        503
      );
    }

    const adaptersByConfig = new Map<
      string,
      Promise<{ adapter: IStorageAdapter; configId: string | null }>
    >();
    const adapterForConfig = (configId: string | null) => {
      if (configId === primary.configId) return Promise.resolve(primary);
      const key = configId ?? '';
      let pending = adaptersByConfig.get(key);
      if (!pending) {
        pending = this._storageService.resolveAdapterForFile(
          { folderId: null, storageProviderId: configId },
          org
        );
        adaptersByConfig.set(key, pending);
      }
      return pending;
    };

    const pathIdentities = new Map<
      string,
      {
        flatKey: boolean;
        storageProviderId: string | null;
        storageConfig?: StorageConfigIdentityMetadata | null;
      }
    >();
    const targetByPath = new Map<
      string,
      { adapter: IStorageAdapter; configId: string | null }
    >();
    try {
      for (const storagePath of storagePaths) {
        let ownerConfigId = primary.configId;
        if (storagePath !== file.path && ownerConfigIds.has(storagePath)) {
          ownerConfigId = ownerConfigIds.get(storagePath) ?? null;
        }
        targetByPath.set(storagePath, await adapterForConfig(ownerConfigId));
      }
    } catch (err) {
      this._logger?.error?.(
        `Could not resolve storage adapters for file ${id}: ${(err as Error).message}`
      );
      throw new HttpException(
        'Could not delete the stored file. Please try again later.',
        503
      );
    }
    let loadedStorageMetadata: {
      resolverAvailable: boolean;
      metadata: Map<string, StorageConfigIdentityMetadata>;
    };
    try {
      loadedStorageMetadata = await this.#loadStorageConfigMetadataFor(
        org,
        [...targetByPath.values()].map((target) => target.configId)
      );
    } catch (err) {
      this._logger?.error?.(
        `Could not resolve storage config metadata for file ${id}: ${(err as Error).message}`
      );
      throw new HttpException(
        'Could not delete the stored file. Please try again later.',
        503
      );
    }
    const missingMetadata = this.#missingFlatKeyCleanupMetadata(
      loadedStorageMetadata,
      targetByPath.values()
    );
    if (missingMetadata.length) {
      this._logger?.warn?.(
        `Could not delete file ${id}: storage config metadata is missing for flat-key config(s) ${missingMetadata.join(', ')}; keeping the row for retry`
      );
      throw new HttpException(
        'Could not delete the stored file. Please try again later.',
        503
      );
    }
    const storageMetadata = loadedStorageMetadata.metadata;
    for (const [storagePath, target] of targetByPath) {
      pathIdentities.set(storagePath, {
        flatKey: adapterUsesFlatObjectKey(target.adapter, target.configId),
        storageProviderId: target.configId,
        storageConfig: target.configId
          ? storageMetadata.get(target.configId) ?? null
          : null,
      });
    }
    const referenceScan = await this._fileRepository.findReferencedStoragePaths(
      org,
      id,
      [...storagePaths],
      { pathIdentities }
    );
    if (referenceScan.guard) {
      this._logger?.warn?.(
        `Could not delete file ${id}: storage reference guard (${referenceScan.guard.reason}) from file ${referenceScan.guard.fileId} is unresolved; keeping the row for retry`
      );
      throw new HttpException(
        'Could not delete the stored file. Please try again later.',
        503
      );
    }
    const referencedPaths = referenceScan.referencedPaths;

    // Defence in depth: never let a stored row point a shared adapter at
    // another org's object, even if the row was created before save-media
    // validated paths. Resolve each object's own adapter first: a
    // cross-provider move repoints the row's primary path/provenance while a
    // thumbnail or generated poster can still live on the source provider.
    const removals: Array<{ path: string; adapter: IStorageAdapter }> = [];
    for (const storagePath of storagePaths) {
      if (referencedPaths.has(storagePath)) continue;
      const target = targetByPath.get(storagePath) ?? primary;
      const sharedBase = target.configId === null || target.adapter.type === 'LOCAL';
      if (
        sharedBase &&
        typeof this._storageService.isOrgStoragePath === 'function' &&
        !(await this._storageService.isOrgStoragePath(org, storagePath))
      ) {
        this._logger?.warn?.(
          `Skipping storage removal for file ${id}: path is outside the org's storage namespace`
        );
        continue;
      }
      removals.push({ path: storagePath, adapter: target.adapter });
    }

    // Persist the claim before touching any object. A failure below leaves the
    // row claimed and non-restorable (its bytes may be partially gone); the
    // user can retry DELETE to finish removing the remaining objects and row.
    const claimed = await this._fileRepository.claimFileForDeletion(org, id);
    if (!claimed) {
      throw new HttpException('File not found', 404);
    }

    for (const { path: storagePath, adapter } of removals) {
      try {
        await adapter.removeFile(storagePath);
      } catch (err) {
        if (!isStorageObjectAlreadyAbsent(err)) {
          this._logger?.error?.(
            `Could not remove storage object for file ${id}: ${(err as Error).message}`
          );
          throw new HttpException(
            'Could not delete the stored file. Please try again later.',
            502
          );
        }
        this._logger?.warn?.(
          `Storage object for file ${id} was already absent; removing the database record`
        );
      }
    }

    return this._fileRepository.hardDelete(org, id);
  }

  private async _expireMediaJobQueueArtifact(
    orgId: string,
    jobId: string,
    artifactPath: string
  ): Promise<void> {
    if (!this._aiSettingsService) {
      throw new Error('Media job service is not available');
    }
    const job = await this._aiSettingsService.getMediaJobById(orgId, jobId);
    if (!job) return;
    const patch: Parameters<AiSettingsService['updateMediaJob']>[2] = {};
    if (job.artifactUrl === artifactPath) {
      patch.artifactUrl = null;
      patch.status = 'expired';
      patch.error = 'Artifact expired';
    }
    if (job.extraArtifactsJson) {
      let plan: {
        urls?: string[];
        expired?: number;
        [key: string]: unknown;
      } | null = null;
      try {
        const parsed = JSON.parse(job.extraArtifactsJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          plan = parsed as typeof plan;
        }
      } catch {
        plan = null;
      }
      if (plan && Array.isArray(plan.urls)) {
        const urls = plan.urls.filter((url) => url !== artifactPath);
        const expired = plan.urls.length - urls.length;
        if (expired > 0) {
          patch.extraArtifactsJson = urls.length
            ? JSON.stringify({ ...plan, urls, expired: (plan.expired ?? 0) + expired })
            : null;
        }
      }
    }
    if (Object.keys(patch).length) {
      await this._aiSettingsService.updateMediaJob(orgId, jobId, patch);
    }
  }

  async purgeExpiredMediaQueueArtifacts(now = new Date()): Promise<number> {
    const deadline = Date.now() + MEDIA_QUEUE_PURGE_TIME_BUDGET_MS;
    let afterId: string | undefined;
    let total = 0;
    while (Date.now() < deadline) {
      const rows = await this._fileRepository.findExpiredMediaQueueArtifacts(
        now,
        afterId,
        MEDIA_QUEUE_PURGE_BATCH
      );
      if (!rows.length) break;
      afterId = rows[rows.length - 1].id;
      for (const file of rows) {
        try {
          const claimed = await this._fileRepository.claimExpiredMediaQueueArtifact(
            file.organizationId,
            file.id,
            now
          );
          if (!claimed) continue;
          const metadata = file.metadata as { jobId?: unknown } | null;
          if (typeof metadata?.jobId !== 'string') {
            this._logger.warn(
              `Expired media queue artifact ${file.id} has no owning media job; deleting it without a job patch`
            );
          } else {
            await this._expireMediaJobQueueArtifact(
              file.organizationId,
              metadata.jobId,
              file.path
            );
          }
          await this.deleteFile(file.organizationId, file.id);
          total++;
        } catch (err) {
          this._logger.warn(
            `Could not purge expired media queue artifact ${file.id}: ${(err as Error)?.message}`
          );
          const metadata =
            file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
              ? { ...(file.metadata as Record<string, unknown>) }
              : {};
          const attempts = typeof metadata.queuePurgeAttempts === 'number'
            ? metadata.queuePurgeAttempts + 1
            : 1;
          const backoff = Math.min(
            MEDIA_QUEUE_PURGE_MAX_BACKOFF_MS,
            5 * 60 * 1000 * 2 ** Math.min(attempts - 1, 6)
          );
          metadata.queuePurgeAttempts = attempts;
          metadata.queuePurgeRetryAt = new Date(now.getTime() + backoff).toISOString();
          try {
            await this._fileRepository.deferExpiredMediaQueueArtifact(
              file.organizationId,
              file.id,
              now,
              metadata
            );
          } catch (deferErr) {
            this._logger.warn(
              `Could not back off expired media queue artifact ${file.id}: ${(deferErr as Error)?.message}`
            );
          }
        }
        if (Date.now() >= deadline) break;
      }
      if (rows.length < MEDIA_QUEUE_PURGE_BATCH) break;
    }
    const remaining = await this._fileRepository.countExpiredMediaQueueArtifacts(now);
    if (remaining > 0) {
      this._logger.warn(
        `Media queue artifact purge removed ${total} row(s); ${remaining} expired row(s) remain`
      );
    }
    return total;
  }

  /**
   * Hard-purge files trashed before `cutoff` together with their storage
   * objects owned by the row (primary path, separately stored thumbnail, and
   * generated poster). Objects still referenced by another File row in any
   * organization — including trashed rows that can be restored, path/identity
   * aliases, and generated posters — are preserved through the same global
   * canonical reference guard as `deleteFile`, which fails closed while legacy
   * identity rows are pending backfill: a guard keeps the row unclaimed for
   * the next sweep instead of dropping it and orphaning its bytes. The purge
   * follows the same rule as `deleteFile`: only a confirmed-absent object lets
   * the row go; any other object-delete failure keeps the row (and its
   * path/folder/org) so the next sweep can retry rather than leaking an
   * unreferenced object.
   *
   * Returns the number of rows actually hard-deleted.
   */
  async purgeSoftDeletedFiles(cutoff: Date): Promise<number> {
    let total = 0;
    let afterId: string | undefined;
    // Resolve each row's adapter from its own storageProviderId (not its
    // current folder): a forced folder delete unfiles the row while its bytes
    // stay on the original backend. Cache per org+provider so a large sweep
    // does not rebuild the same adapter for every row.
    const adapters = new Map<
      string,
      Promise<{ adapter: IStorageAdapter; configId: string | null }>
    >();
    const storageMetadataCache = new Map<
      string,
      { resolverAvailable: boolean; config: StorageConfigIdentityMetadata | null }
    >();
    const adapterFor = (file: {
      organizationId: string;
      folderId: string | null;
      storageProviderId: string | null;
    }) => {
      const key = `${file.organizationId}\0${file.storageProviderId ?? ''}`;
      let adapter = adapters.get(key);
      if (!adapter) {
        adapter = this._storageService.resolveAdapterForFile(
          file,
          file.organizationId
        );
        adapters.set(key, adapter);
      }
      return adapter;
    };
    const adapterForProvider = (
      organizationId: string,
      storageProviderId: string | null
    ) => {
      const key = `${organizationId}\0${storageProviderId ?? ''}`;
      let adapter = adapters.get(key);
      if (!adapter) {
        adapter = this._storageService.resolveAdapterForFile(
          { folderId: null, storageProviderId },
          organizationId
        );
        adapters.set(key, adapter);
      }
      return adapter;
    };

    for (let i = 0; i < FILE_PURGE_MAX_BATCHES; i++) {
      const rows = await this._fileRepository.findExpiredTrashedFiles(
        cutoff,
        afterId,
        FILE_PURGE_BATCH
      );
      if (!rows.length) break;
      afterId = rows[rows.length - 1].id;
      const ownerLookup = await this.#resolveBatchSecondaryStorageOwners(rows);

      for (const file of rows) {
        try {
          // Re-check right before touching the object: a file restored during
          // the sweep must keep its bytes, not just its row.
          if (
            !(await this._fileRepository.isExpiredTrashedFile(
              file.organizationId,
              file.id,
              cutoff
            ))
          ) {
            continue;
          }
          const storagePaths = new Set<string>(this.#fileStoragePaths(file));
          if (
            ownerLookup.failedOrgs.has(file.organizationId) &&
            [...storagePaths].some((path) => path !== file.path)
          ) {
            throw new Error('storage owner resolution unavailable');
          }

          const primary = await adapterFor(file);
          const pathIdentities = new Map<
            string,
            {
              flatKey: boolean;
              storageProviderId: string | null;
              storageConfig?: StorageConfigIdentityMetadata | null;
            }
          >();
          const targetByPath = new Map<
            string,
            { adapter: IStorageAdapter; configId: string | null }
          >();
          for (const storagePath of storagePaths) {
            let ownerConfigId = primary.configId;
            if (storagePath !== file.path) {
              const ownerKey = `${file.organizationId}\0${storagePath}`;
              if (ownerLookup.owners.has(ownerKey)) {
                ownerConfigId = ownerLookup.owners.get(ownerKey) ?? null;
              }
            }
            const target =
              ownerConfigId !== primary.configId
                ? await adapterForProvider(
                    file.organizationId,
                    ownerConfigId
                  )
                : primary;
            targetByPath.set(storagePath, target);
          }
          const targetConfigIds = [
            ...new Set(
              [...targetByPath.values()]
                .map((target) => target.configId)
                .filter((configId): configId is string => !!configId)
            ),
          ];
          const missingConfigIds = targetConfigIds.filter(
            (configId) =>
              !storageMetadataCache.has(
                `${file.organizationId}\0${configId}`
              )
          );
          if (missingConfigIds.length) {
            const loadedMetadata = await this.#loadStorageConfigMetadataFor(
              file.organizationId,
              missingConfigIds
            );
            for (const configId of missingConfigIds) {
              storageMetadataCache.set(
                `${file.organizationId}\0${configId}`,
                {
                  resolverAvailable: loadedMetadata.resolverAvailable,
                  config: loadedMetadata.metadata.get(configId) ?? null,
                }
              );
            }
          }
          const cachedMetadata = targetConfigIds.map((configId) => [
            configId,
            storageMetadataCache.get(
              `${file.organizationId}\0${configId}`
            ),
          ] as const);
          const missingMetadata = this.#missingFlatKeyCleanupMetadata(
            {
              resolverAvailable:
                cachedMetadata.length > 0 &&
                cachedMetadata.every(
                  ([, cached]) => cached?.resolverAvailable === true
                ),
              metadata: new Map(
                cachedMetadata
                  .filter(
                    (
                      entry
                    ): entry is readonly [
                      string,
                      {
                        resolverAvailable: boolean;
                        config: StorageConfigIdentityMetadata;
                      },
                    ] => !!entry[1]?.config
                  )
                  .map(([configId, cached]) => [
                    configId,
                    cached.config,
                  ])
              ),
            },
            targetByPath.values()
          );
          if (missingMetadata.length) {
            throw new Error(
              `storage config metadata unavailable for flat-key config(s) ${missingMetadata.join(', ')}`
            );
          }
          for (const [storagePath, target] of targetByPath) {
            pathIdentities.set(storagePath, {
              flatKey: adapterUsesFlatObjectKey(target.adapter, target.configId),
              storageProviderId: target.configId,
              storageConfig: target.configId
                ? storageMetadataCache.get(
                    `${file.organizationId}\0${target.configId}`
                  )?.config ?? null
                : null,
            });
          }
          const referenceScan = await this._fileRepository.findReferencedStoragePaths(
            file.organizationId,
            file.id,
            [...storagePaths],
            { pathIdentities }
          );
          if (referenceScan.guard) {
            this._logger.warn(
              `Retention: keeping file ${file.id} while storage reference guard (${referenceScan.guard.reason}) from file ${referenceScan.guard.fileId} is unresolved; retrying next sweep`
            );
            continue;
          }
          const referencedPaths = referenceScan.referencedPaths;
          // Match deleteFile's defence in depth: a shared base adapter can reach
          // every organization's objects, so a legacy/tampered row whose path
          // falls outside this org's namespace must not unlink someone else's
          // bytes. Each object resolves its own adapter because a thumbnail or
          // generated poster can still live on a provider's pre-move backend.
          const removals: Array<{ path: string; adapter: IStorageAdapter }> = [];
          for (const storagePath of storagePaths) {
            if (referencedPaths.has(storagePath)) continue;
            const target = targetByPath.get(storagePath) ?? primary;
            const sharedBase =
              target.configId === null || target.adapter.type === 'LOCAL';
            if (
              sharedBase &&
              typeof this._storageService.isOrgStoragePath === 'function' &&
              !(await this._storageService.isOrgStoragePath(
                file.organizationId,
                storagePath
              ))
            ) {
              this._logger.warn(
                `Retention: skipping storage removal for file ${file.id}: path is outside the org's storage namespace`
              );
              continue;
            }
            removals.push({ path: storagePath, adapter: target.adapter });
          }

          // Persist the claim before touching any object. A failure below leaves
          // the row claimed and non-restorable (its bytes may be partially
          // gone); the next sweep retries and finishes the purge.
          const claimed = await this._fileRepository.claimExpiredTrashedFile(
            file.organizationId,
            file.id,
            cutoff
          );
          if (!claimed) continue;

          for (const { path: storagePath, adapter } of removals) {
            try {
              await adapter.removeFile(storagePath);
            } catch (err) {
              if (!isStorageObjectAlreadyAbsent(err)) throw err;
              this._logger.warn(
                `Retention: storage object ${storagePath} for file ${file.id} is already gone; removing the row.`
              );
            }
          }
          total += await this._fileRepository.deleteExpiredTrashedFile(
            file.organizationId,
            file.id,
            cutoff
          );
        } catch (err) {
          this._logger.warn(
            `Retention: could not purge file ${file.id}; keeping its row for the next sweep: ${(err as Error)?.message}`
          );
        }
      }

      if (rows.length < FILE_PURGE_BATCH) break;
    }

    if (total > 0) {
      this._logger.log(
        `Retention: purged ${total} expired trashed file(s) with their storage objects.`
      );
    }
    return total;
  }

  getHistoricalUploadOrigins(org: string): Promise<string[]> {
    return this._fileRepository.getHistoricalUploadOrigins(org);
  }

  getFileById(org: string, id: string) {
    return this._fileRepository.getFileById(org, id);
  }

  getFileRecordsByIds(org: string, ids: string[]) {
    return this._fileRepository.getFileRecordsByIds(org, ids);
  }

  async assertFileAvailable(org: string, id: string) {
    const file = await this._fileRepository.getFileById(org, id);
    if (!file || file.deletedAt) {
      throw new BadRequestException('File not found');
    }
  }

  getByIds(org: string, ids: string[]) {
    return this._fileRepository.getByIds(org, ids);
  }

  getDesignExportFiles(org: string, designId: string) {
    return this._fileRepository.findDesignExportFiles(org, designId);
  }

  /**
   * Remove every artifact a failed/crashed design export may have persisted.
   * `deleteFile` owns the whole guarded lifecycle for each row: it scans for
   * references shared with other File rows, durably claims the row, and removes
   * the primary object, separately stored thumbnail, and generated poster
   * through their owning adapters. Best-effort per row: a cleanup failure is
   * logged and the job row stays the source of truth.
   */
  async discardDesignExportArtifacts(
    org: string,
    jobId: string,
    fileId?: string
  ): Promise<number> {
    const files = await this._fileRepository.findDesignExportFilesByJob(org, jobId, fileId);
    let removed = 0;
    for (const file of files) {
      try {
        await this.deleteFile(org, file.id);
        removed++;
      } catch (err) {
        this._logger.warn(
          `Could not discard design export file ${file.id}: ${(err as Error).message}`
        );
      }
    }
    return removed;
  }

  getSubmissionFileByJob(org: string, jobId: string) {
    return this._fileRepository.findSubmissionFileByJob(org, jobId);
  }

  getFilesByJobId(org: string, jobId: string) {
    return this._fileRepository.findFilesByJobId(org, jobId);
  }

  hardDeleteFileRecord(org: string, id: string) {
    return this._fileRepository.hardDelete(org, id);
  }

  findVideosWithoutThumbnail(
    org: string,
    limit: number,
    cursor?: { createdAt: Date; id: string }
  ) {
    return this._fileRepository.findVideosWithoutThumbnail(org, limit, cursor);
  }

  reclassifyFile(
    org: string,
    id: string,
    type: 'image' | 'audio',
    mime: string,
    metadata: unknown,
  ) {
    const existing =
      metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? metadata as Record<string, unknown>
        : {};
    return this._fileRepository.reclassifyFile(org, id, type, {
      ...existing,
      mime,
      mimeType: mime,
    });
  }

  getFileByPath(org: string, filePath: string) {
    return this._fileRepository.getFileByPath(org, filePath);
  }

  getFilesByPaths(org: string, filePaths: string[]) {
    return this._fileRepository.getFilesByPaths(org, filePaths);
  }

  async backfillDesignMetadata(org: string) {
    const stats = { scanned: 0, updated: 0, skipped: 0, failed: 0 };
    const batchSize = 25;
    // Bound the expensive work per run, not the rows we look at. Files that can
    // never be backfilled (missing bytes, over the import cap, or unchanged)
    // stay in the filter, so counting them would let the first 100 disable the
    // sweep for every later file. Page past them and stop after `maxUpdates`
    // successful backfills instead; updated rows leave the filter, so repeated
    // runs make progress until the set is exhausted.
    const maxUpdates = 100;
    let cursor: string | undefined;

    while (stats.updated < maxUpdates) {
      const rows = await this._fileRepository.findDesignFilesForMetadataBackfill(
        org,
        batchSize,
        cursor
      );
      if (!rows.length) break;
      cursor = rows[rows.length - 1].id;

      for (const file of rows) {
        stats.scanned++;
        if (file.fileSize > DESIGN_IMPORT_MAX_BYTES) {
          stats.skipped++;
          continue;
        }
        try {
          const { adapter } = await this._storageService.resolveAdapterForFile(file, org);
          const bytes = await adapter.readFile(file.path);
          const metadata = await parsePostmillFileMetadataStream(Readable.from([bytes]));
          if (!metadata) throw new Error('Invalid design document metadata');

          const existing =
            file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
              ? file.metadata as Record<string, unknown>
              : {};
          if (Object.entries(metadata).every(([key, value]) => existing[key] === value)) {
            stats.skipped++;
            continue;
          }

          const nextMetadata = { ...existing, ...metadata };
          const updateIdentityOptions = file.path
            ? await this.#buildFileStorageIdentityOptions(org, {
                path: file.path,
                thumbnail: (file as { thumbnail?: string | null }).thumbnail,
                metadata: file.metadata,
                storageProviderId: file.storageProviderId,
                generatedPosterUrl:
                  generatedPosterUrlFromMetadata(nextMetadata),
              })
            : undefined;
          const hasProviderScopedObject =
            updateIdentityOptions?.objectOptions instanceof Map &&
            [...updateIdentityOptions.objectOptions.values()].some(
              (options) =>
                typeof options.storageProviderId === 'string' &&
                !!options.storageProviderId
            );
          const shouldRefreshStorageIdentity =
            updateIdentityOptions?.unresolved === true ||
            hasProviderScopedObject;
          const result = shouldRefreshStorageIdentity
            ? await this._fileRepository.updateFileMetadata(
                org,
                file.id,
                nextMetadata,
                updateIdentityOptions
              )
            : await this._fileRepository.updateFileMetadata(
                org,
                file.id,
                nextMetadata
              );
          if (result.count === 1) {
            stats.updated++;
            if (stats.updated >= maxUpdates) break;
          } else {
            stats.skipped++;
          }
        } catch (err) {
          stats.failed++;
          this._logger.warn(
            `Design metadata backfill failed for file ${file.id}: ${(err as Error)?.message}`
          );
        }
      }

      if (rows.length < batchSize) break;
    }

    return stats;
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
      mimeType?: string;
      /**
       * Destination storage config resolved from the folder. Omitted/null for
       * platform writes, which always stay metered against the hosted cap.
       */
      storageConfigId?: string | null;
      /** Durable identity of the client save attempt; unique per organization. */
      saveAttemptKey?: string;
      queueArtifactExpiresAt?: Date;
    },
    tx?: Parameters<FileRepository['saveFile']>[8]
  ) {
    const { storageConfigId, ...metadata } = options ?? {};
    const ownedFolderId = await this.resolveOwnedFolderId(org, folderId);
    const storageProviderId =
      await this._storageService.resolveStorageConfigIdForFolder(
        ownedFolderId,
        org
      );
    const identityOptions = await this.#buildStorageIdentityOptions(org, [
      { path: filePath, storageProviderId },
    ]);
    const write = (tx?: Parameters<FileRepository['saveFile']>[8]) => this._fileRepository.saveFile(
      org,
      fileName,
      filePath,
      originalName,
      ownedFolderId,
      fileSize,
      metadata,
      storageProviderId,
      tx,
      identityOptions
    );
    if (metadata.queueArtifactExpiresAt) return write(tx);
    return this._storageService.withHostedStorageQuota(
      org,
      fileSize ?? 0,
      (tx) => write(tx),
      storageConfigId
    );
  }

  async promoteMediaQueueArtifact(org: string, id: string) {
    const file = await this._fileRepository.getFileById(org, id);
    if (!file) throw new HttpException('File not found', 404);
    if (!file.queueArtifactExpiresAt) return file;
    const metadata = { ...(file.metadata as Record<string, unknown> | null) };
    delete metadata.internal;
    const [promoted] = await this._storageService.withHostedStorageQuota(
      org,
      file.fileSize,
      (tx) => this._fileRepository.promoteMediaQueueArtifact(org, id, metadata, tx),
      file.storageProviderId
    );
    if (promoted) return promoted;
    const current = await this._fileRepository.getFileById(org, id);
    if (!current) throw new HttpException('File not found', 404);
    if (!current.queueArtifactExpiresAt && !current.purgeClaimedAt) return current;
    throw new ConflictException('This queue artifact is being expired. Please generate it again.');
  }

  getFiles(
    org: string,
    page: number,
    search?: string,
    folderId?: string,
    type?: string,
    tag?: string,
    sort?: string,
    order?: string,
    limit?: number,
    includeAiDesigner?: boolean,
    highlight?: string
  ) {
    return this._fileRepository.getFiles(org, page, search, folderId, type, tag, sort, order, limit, includeAiDesigner, highlight);
  }

  /**
   * Soft-delete the AI Designer intermediate files owned by a session, except
   * those still referenced (delivered design docs embed their asset fileIds —
   * pass them via `keepFileIds`). Reference imports carry no sessionId at
   * creation (the session does not exist yet), so callers pass the session
   * config's `referenceFileIds` explicitly; only rows actually stamped
   * `aiDesigner: 'reference'` match. Best-effort caller: row deletion failures
   * surface as throws for the caller to log — never block session teardown.
   */
  async purgeAiDesignerSessionFiles(
    orgId: string,
    sessionId: string,
    opts: { referenceFileIds?: string[]; keepFileIds?: ReadonlySet<string> } = {}
  ): Promise<number> {
    const keep = opts.keepFileIds ?? new Set<string>();
    const [assets, references] = await Promise.all([
      this._fileRepository.findAiDesignerSessionAssetFiles(orgId, sessionId),
      this._fileRepository.findAiDesignerReferenceFiles(
        orgId,
        opts.referenceFileIds ?? []
      ),
    ]);
    const ids = [...assets, ...references]
      .map((f) => f.id)
      .filter((id) => !keep.has(id));
    if (!ids.length) return 0;
    return this._fileRepository.softDeleteMany(orgId, ids);
  }

  findBySaveAttemptKey(org: string, saveAttemptKey: string) {
    return this._fileRepository.findBySaveAttemptKey(org, saveAttemptKey);
  }

  async #canonicalizeSecondaryStoragePath(
    org: string,
    value: string | null | undefined,
    field: string,
  ): Promise<string | null | undefined> {
    if (typeof value !== 'string' || !value) return value;
    const canonical = canonicalizeStorageObjectPath(value);
    if (!canonical) {
      throw new BadRequestException(`Invalid ${field} path`);
    }
    // Legacy publicUrl-less adapters (R2, MediaLocker) persist provider-relative
    // paths (for example `/abc.jpg` or a bare key), which never match the
    // organization's public URL prefixes. Only absolute HTTP(S) URLs can be
    // external references, so apply the prefix rejection to those alone.
    if (!/^https?:\/\//i.test(value)) {
      return canonical;
    }
    const getter = (
      this._storageService as unknown as {
        getOrgStoragePublicPrefixes?: (
          orgId: string,
        ) => Promise<string[] | null | undefined>;
      }
    ).getOrgStoragePublicPrefixes;
    if (typeof getter === 'function') {
      let prefixes: string[] | null | undefined;
      try {
        prefixes = await getter.call(this._storageService, org);
      } catch (err) {
        this._logger?.error?.(
          `Could not resolve storage prefixes for org ${org}: ${(err as Error)?.message}`
        );
        throw new HttpException(
          `Could not verify the ${field.toLowerCase()} storage path. Please try again later.`,
          503
        );
      }
      if (Array.isArray(prefixes)) {
        const canonicalPrefixes = prefixes
          .map((prefix) => canonicalizeStoragePrefix(prefix))
          .filter((prefix): prefix is string => !!prefix);
        if (
          canonicalPrefixes.length &&
          !isStoragePathWithinPrefixes(canonical, canonicalPrefixes)
        ) {
          throw new BadRequestException(
            `${field} must reference a storage object owned by this organization`
          );
        }
      }
    }
    return canonical;
  }

  async saveMediaInformation(org: string, data: SaveMediaInformationDto) {
    const existing = await this._fileRepository.getFileById(org, data.id);
    // The settings dialog resends the row's existing thumbnail on every save
    // (for example when only alt text changed). Legacy rows can sit outside
    // the organization's current storage prefixes, so leave an unchanged
    // thumbnail untouched and validate only a client-supplied change.
    const thumbnailUnchanged =
      data.thumbnail !== undefined && data.thumbnail === existing?.thumbnail;
    // Validate and canonicalize a client thumbnail before it is persisted or
    // feeds the storage-identity writer. An external URL is not a storage
    // object and must not disable cleanup through the unresolved guard.
    const canonicalThumbnail = thumbnailUnchanged
      ? undefined
      : await this.#canonicalizeSecondaryStoragePath(
          org,
          data.thumbnail,
          'Thumbnail',
        );
    const effectiveThumbnail =
      canonicalThumbnail === undefined
        ? existing?.thumbnail
        : canonicalThumbnail;
    const identityOptions = existing?.path
      ? await this.#buildFileStorageIdentityOptions(org, {
          path: existing.path,
          thumbnail: effectiveThumbnail,
          metadata: existing.metadata,
          storageProviderId: existing.storageProviderId,
        })
      : undefined;
    return this._fileRepository.saveMediaInformation(
      org,
      { ...data, thumbnail: canonicalThumbnail },
      identityOptions
    );
  }

  async saveRenderedVideoPoster(
    org: string,
    data: {
      id: string;
      thumbnail: string;
      generatedPosterUrl: string;
      thumbnailTimestamp: number;
      alt?: string | null;
    },
  ) {
    const file = await this._fileRepository.getFileById(org, data.id);
    if (!file) throw new HttpException('File not found', 404);
    const metadata =
      file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? file.metadata as Record<string, unknown>
        : {};
    const generatedPosterUrl = await this.#canonicalizeSecondaryStoragePath(
      org,
      data.generatedPosterUrl,
      'Poster',
    );
    const updateIdentityOptions = file.path
      ? await this.#buildFileStorageIdentityOptions(org, {
          path: file.path,
          thumbnail: file.thumbnail,
          metadata: file.metadata,
          storageProviderId: file.storageProviderId,
          generatedPosterUrl: generatedPosterUrl ?? undefined,
        })
      : undefined;
    await this._fileRepository.updateFileMetadata(
      org,
      data.id,
      {
        ...metadata,
        generatedPosterUrl: generatedPosterUrl ?? data.generatedPosterUrl,
      },
      updateIdentityOptions
    );
    return this.saveMediaInformation(org, {
      id: data.id,
      thumbnail: data.thumbnail,
      thumbnailTimestamp: data.thumbnailTimestamp,
      alt: data.alt || '',
    });
  }

  findInlineAssetByHash(org: string, hash: string) {
    return this._fileRepository.findInlineAssetByHash(org, hash);
  }

  /**
   * Persist a generated artifact together with the backend that received its
   * bytes (`storageProviderId`, null = platform base). A client-chosen folder is
   * honoured only when it resolves to that same backend; a cross-backend
   * combination would record the file under a folder whose adapter cannot read
   * or delete it, so it is dropped instead.
   */
  async saveGeneratedMedia(
    org: string,
    data: {
      name: string;
      path: string;
      type: string;
      folderId?: string | null;
      storageProviderId?: string | null;
      fileSize?: number;
      metadata?: Record<string, unknown>;
      /**
       * Destination storage config resolved by the writer. Omitted/null for
       * platform writes, which always stay metered against the hosted cap.
       */
      storageConfigId?: string | null;
    },
  ) {
    const { storageConfigId, storageProviderId: requestedStorageProviderId, ...media } = data;
    const storageProviderId = await this._storageService.normalizeStorageProviderId(
      org,
      requestedStorageProviderId ?? null
    );
    const folderId = await this.resolveFolderOnStorage(
      org,
      media.folderId,
      storageProviderId
    );
    const identityOptions = await this.#buildFileStorageIdentityOptions(org, {
      path: media.path,
      metadata: media.metadata,
      storageProviderId,
    });
    return this._storageService.withHostedStorageQuota(
      org,
      data.fileSize ?? 0,
      (tx) =>
        this._fileRepository.saveGeneratedMedia(
          org,
          { ...media, folderId, storageProviderId },
          tx,
          identityOptions
        ),
      storageConfigId
    );
  }

  findGeneratedMediaByJobId(org: string, mediaJobId: string, source: string) {
    return this._fileRepository.findGeneratedMediaByJobId(org, mediaJobId, source);
  }

  findGeneratedMediaPendingReadyNotice(limit = 100) {
    return this._fileRepository.findGeneratedMediaPendingReadyNotice(limit);
  }

  claimGeneratedMediaReadyNoticePending(org: string, fileId: string) {
    return this._fileRepository.claimGeneratedMediaReadyNoticePending(org, fileId);
  }

  releaseGeneratedMediaReadyNotice(org: string, fileId: string, token: string) {
    return this._fileRepository.releaseGeneratedMediaReadyNotice(org, fileId, token);
  }

  finalizeGeneratedMediaReadyNotice(org: string, fileId: string, token: string) {
    return this._fileRepository.finalizeGeneratedMediaReadyNotice(org, fileId, token);
  }

  clearGeneratedMediaReadyNoticePending(org: string, fileId: string) {
    return this._fileRepository.clearGeneratedMediaReadyNoticePending(org, fileId);
  }

  /**
   * The live delivery previews a design last registered — one `File` row per
   * page, stamped by `AiDesignerSaverService.registerPreviews`.
   */
  findAiDesignerDeliveryPreviews(org: string, designId: string) {
    return this._fileRepository.findAiDesignerDeliveryPreviews(org, designId);
  }

  // ── Folder Operations ────────────────────────────────────────

  /**
   * Resolve the destination shown in a persistent upload notice: the folder's
   * display name plus the same `/files/<name>/<name>` path the library uses in
   * its address bar. Unknown/foreign ids fall back to the library root.
   */
  async getFolderDestination(
    org: string,
    folderId?: string | null
  ): Promise<{ name: string | null; link: string }> {
    if (!folderId) {
      return { name: null, link: '/files' };
    }
    const tree = await this._fileRepository.getFolderTree(org);
    const path = this._findFolderPath(tree, folderId);
    if (!path) {
      return { name: null, link: '/files' };
    }
    return {
      name: path[path.length - 1].name,
      link: `/files/${path.map((folder) => encodeURIComponent(folder.name)).join('/')}`,
    };
  }

  private _findFolderPath(
    folders: { id: string; name: string; children?: unknown[] }[],
    id: string,
    trail: { id: string; name: string }[] = []
  ): { id: string; name: string }[] | null {
    for (const folder of folders) {
      const here = [...trail, { id: folder.id, name: folder.name }];
      if (folder.id === id) return here;
      const below = this._findFolderPath(
        (folder.children ?? []) as { id: string; name: string; children?: unknown[] }[],
        id,
        here
      );
      if (below) return below;
    }
    return null;
  }

  async createFolder(org: string, data: {
    name: string;
    parentId?: string;
    description?: string;
    tags?: string[];
    color?: string;
    storageProviderId?: string;
  }) {
    if (data.parentId) {
      const parent = await this._fileRepository.getFolder(org, data.parentId);
      if (!parent) {
        throw new HttpException('Parent folder not found', 404);
      }
    }

    // A provider binding makes the folder a mount root; it must not shadow an
    // ancestor's backend, and the config must be an org-owned, mounted one.
    // Mount roots are otherwise created only by StorageService.mount().
    if (data.storageProviderId) {
      if (data.parentId) {
        throw new BadRequestException(
          'A storage-bound folder must be a root folder.'
        );
      }
      await this._storageService.assertFolderProviderBinding(
        data.storageProviderId,
        org
      );
    }

    return this._fileRepository.createFolder(org, data);
  }

  async getFolder(org: string, id: string) {
    const folder = await this._fileRepository.getFolder(org, id);
    if (!folder) {
      throw new HttpException('Folder not found', 404);
    }
    return folder;
  }

  /**
   * The library URL that opens a folder: `/files/<parent>/<folder>`, one
   * URL-encoded segment per folder *name*.
   *
   * The Files route ignores a `?folderId=` (it derives the open folder from the
   * pathname alone — see `FileManager`), so a notification or any other
   * "open in Files" link has to carry the ancestor names. Unknown or deleted
   * folders, and the root, fall back to `/files`.
   *
   * Sibling names are not unique in the tree, so a name path can in principle
   * resolve to the first sibling with that name; that is the same rule the
   * Files page itself applies to its own links.
   */
  async getFolderUrl(org: string, folderId?: string | null): Promise<string> {
    const FILES_ROUTE = '/files';
    const MAX_DEPTH = 20;
    const names: string[] = [];
    const visited = new Set<string>();
    let currentId: string | null = folderId || null;
    while (currentId && names.length < MAX_DEPTH) {
      // A parent cycle would otherwise loop forever on corrupt data.
      if (visited.has(currentId)) return FILES_ROUTE;
      visited.add(currentId);
      const folder = await this._fileRepository.getFolder(org, currentId);
      if (!folder) return FILES_ROUTE;
      names.unshift(folder.name);
      currentId = folder.parentId || null;
    }
    if (!names.length) return FILES_ROUTE;
    // Still walking means the tree is deeper than MAX_DEPTH; a truncated path
    // would open the wrong folder, so fall back rather than guess.
    if (currentId) return FILES_ROUTE;
    return `${FILES_ROUTE}/${names.map((name) => encodeURIComponent(name)).join('/')}`;
  }

  /**
   * 1.3 — Validate a client-supplied `folderId` belongs to `org`. Returns the
   * id when owned, otherwise `undefined` (caller falls back to the org's
   * standard/default folder). Non-throwing so a foreign/bogus id can't 500 a
   * generate/import; it simply never attaches to a foreign org's folder.
   */
  async resolveOwnedFolderId(
    org: string,
    folderId?: string | null,
  ): Promise<string | undefined> {
    if (!folderId) {
      return undefined;
    }
    const folder = await this._fileRepository.getFolder(org, folderId);
    return folder ? folderId : undefined;
  }

  /**
   * Validate a client-supplied import destination before any licensed provider
   * download is minted. Foreign or unknown folder ids fall back to the org's
   * default folder (matching importFromUrl); an owned folder whose storage
   * provider is unmounted rejects with 400 UNMOUNTED_FOLDER_WRITE.
   */
  async assertImportFolderWritable(
    orgId: string,
    folderId?: string | null,
  ): Promise<void> {
    const ownedFolderId = await this.resolveOwnedFolderId(orgId, folderId);
    await this._storageService.resolveStorageConfigIdForFolder(
      ownedFolderId,
      orgId,
      { forWrite: true },
    );
  }

  /**
   * Like `resolveOwnedFolderId`, but only returns a folder whose mount root
   * resolves to `storageProviderId` and is still mounted. Returns undefined for a
   * foreign folder, a folder on another backend, an unmounted provider, or
   * platform storage when a cloud provider was used (and vice versa). Callers
   * fall back to their own default folder.
   */
  async resolveFolderOnStorage(
    org: string,
    folderId: string | null | undefined,
    storageProviderId: string | null,
  ): Promise<string | undefined> {
    const ownedFolderId = await this.resolveOwnedFolderId(org, folderId);
    if (!ownedFolderId) return undefined;
    const binding = await this._storageService.resolveFolderBinding(ownedFolderId, org);
    // Never attach a new file to a folder whose provider the org has detached.
    if (binding.configId && !binding.mounted) return undefined;
    const targetProviderId =
      await this._storageService.normalizeStorageProviderId(org, storageProviderId);
    return binding.configId === targetProviderId ? ownedFolderId : undefined;
  }

  /**
   * Resolve a "/a/b/c"-style path to a folder id, creating missing segments
   * (find-or-create per level, org-scoped). Returns null for an empty path.
   */
  async resolveFolderPath(org: string, path: string): Promise<string | null> {
    const segments = path
      .split('/')
      .map((s) => s.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 10);
    if (segments.length === 0) {
      return null;
    }

    let parentId: string | null = null;
    for (const name of segments) {
      const existing = await this._fileRepository.findFolderByName(
        org,
        name,
        parentId
      );
      if (existing) {
        parentId = existing.id;
        continue;
      }
      const created = await this._fileRepository.createFolder(org, {
        name,
        parentId: parentId ?? undefined,
      });
      parentId = created.id;
    }
    return parentId;
  }

  async updateFolder(org: string, id: string, data: {
    name?: string;
    description?: string;
    tags?: string[];
    color?: string;
  }) {
    const folder = await this._fileRepository.getFolder(org, id);
    if (!folder) {
      throw new HttpException('Folder not found', 404);
    }
    return this._fileRepository.updateFolder(org, id, data);
  }

  async deleteFolder(org: string, id: string, force = false) {
    const folder = await this._fileRepository.getFolder(org, id);
    if (!folder) {
      throw new HttpException('Folder not found', 404);
    }
    if (!force) {
      const { files, designs, children } =
        await this._fileRepository.countFolderActiveContents(org, id);
      if (files > 0 || designs > 0 || children > 0) {
        // BadRequest (not a bare 500) so the message actually reaches the
        // user's toast.
        throw new BadRequestException('Folder is not empty');
      }
    }
    // force: FKs are ON DELETE SET NULL — the row's files/designs unfile and its child
    // folders re-parent to root; the contents themselves are never deleted.
    return this._fileRepository.deleteFolder(org, id);
  }

  async getFolderTree(org: string) {
    return this._fileRepository.getFolderTree(org);
  }

  findFoldersByParent(org: string, parentId: string) {
    return this._fileRepository.findFoldersByParent(org, parentId);
  }

  // ── File Operations ────────────────────────────────────

  async moveFile(org: string, fileId: string, folderId: string | null) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }

    if (folderId) {
      const folder = await this._fileRepository.getFolder(org, folderId);
      if (!folder) {
        throw new HttpException('Folder not found', 404);
      }
    }

    const source = await this._storageService.resolveAdapterForFile(file, org);
    const destination =
      await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org, { forWrite: true });

    if (source.configId === destination.configId) {
      return this._fileRepository.moveFile(org, fileId, folderId);
    }

    return this.#migrateFileBytes(org, file, folderId, source, destination);
  }

  /**
   * Cross-provider move: copy the bytes through the adapters and repoint the
   * row. A read/write failure throws before any DB change, so the file stays
   * in place. A failed row repoint is re-read: if the row already references
   * the destination the move is committed and kept; only a fresh read proving
   * no repoint removes the untracked destination copy, and a failed reread
   * preserves it for reconciliation. A failed source cleanup afterwards is
   * warn-only because the row already points at the destination — the stale
   * source copy is only a leak.
   */
  async #migrateFileBytes(
    org: string,
    file: {
      id: string;
      path: string;
      name?: string | null;
      originalName?: string | null;
      thumbnail?: string | null;
      metadata?: unknown;
      storageProviderId?: string | null;
    },
    folderId: string | null,
    source: { adapter: IStorageAdapter; configId: string | null },
    destination: { adapter: IStorageAdapter; configId: string | null }
  ) {
    let bytes: Buffer;
    try {
      bytes = await source.adapter.readFile(file.path);
    } catch (err) {
      throw new HttpException(
        `Could not read the file from its current storage: ${(err as Error).message}`,
        502
      );
    }

    // Same destination-quota gate as the upload paths — a quota rejection
    // (402/413) propagates before any write or DB change, so the file stays put.
    await this._storageService.assertWithinProviderQuota(
      destination.adapter,
      org,
      bytes.length,
      destination.configId,
      { excludeFileId: file.id }
    );

    // Text documents have no magic bytes for writeBuffer to sniff. Carry the
    // stored MIME (or the extension from the stored name) so a move does not
    // degrade a .md/.csv/.tsv to application/octet-stream and fail on S3.
    // `File.type` is a category ('document'), never a MIME.
    const contentType = mimeFromStoredFile(file);
    let newPath: string;
    try {
      newPath = contentType
        ? await destination.adapter.writeBuffer(bytes, contentType)
        : await destination.adapter.writeBuffer(bytes);
    } catch (err) {
      throw new HttpException(
        `Could not write the file to the destination storage: ${(err as Error).message}`,
        502
      );
    }

    const generatedPosterUrl = generatedPosterUrlFromMetadata(file.metadata);
    const originalTiffPath = originalTiffPathFromMetadata(file.metadata);
    const secondaryPaths = [
      ...new Set(
        [file.thumbnail, generatedPosterUrl, originalTiffPath].filter(
          (path): path is string => typeof path === 'string' && !!path
        )
      ),
    ].filter((path) => path !== file.path && path !== newPath);
    let secondaryOwners = new Map<string, string | null>();
    let secondaryOwnerLookupFailed = false;
    if (secondaryPaths.length) {
      try {
        secondaryOwners = await this.#resolveSecondaryStorageOwners(
          org,
          file.path,
          secondaryPaths
        );
      } catch (err) {
        secondaryOwnerLookupFailed = true;
        this._logger?.warn?.(
          `Could not resolve storage owners for secondary objects of file ${file.id}; persisting the unresolved guard for reconciliation: ${(err as Error).message}`
        );
      }
    }
    const identityOptions: StoredStorageIdentityOptions = secondaryOwnerLookupFailed
      ? { unresolved: true }
      : await this.#buildStorageIdentityOptions(org, [
          { path: newPath, storageProviderId: destination.configId },
          ...secondaryPaths.map((path) => ({
            path,
            storageProviderId: secondaryOwners.has(path)
              ? secondaryOwners.get(path) ?? null
              : source.configId,
          })),
        ]);

    let moved: Awaited<ReturnType<FileRepository['moveFileWithPath']>>;
    try {
      moved = await this._fileRepository.moveFileWithPath(
        org,
        file.id,
        folderId,
        newPath,
        destination.configId,
        identityOptions
      );
    } catch (err) {
      // The update may have committed before its response was lost. Reread the
      // row before treating the destination as untracked; remove it only when
      // a fresh read proves no repoint, and preserve it when the reread fails
      // (KAN-2563).
      let fresh: Awaited<ReturnType<FileRepository['getFileById']>>;
      try {
        fresh = await this._fileRepository.getFileById(org, file.id);
      } catch (readErr) {
        this._logger?.warn?.(
          `Could not determine whether file ${file.id} was repointed to ${newPath}; preserving destination for reconciliation: ${(readErr as Error).message}`
        );
        throw err;
      }
      if (fresh && fresh.path === newPath) {
        this._logger?.warn?.(
          `Repoint for file ${file.id} reported an error but the row already references ${newPath}; treating the move as committed`
        );
        moved = fresh as Awaited<ReturnType<FileRepository['moveFileWithPath']>>;
      } else {
        await this.#removeUntrackedDestination(
          destination.adapter,
          newPath,
          file.id
        );
        throw err;
      }
    }

    // Another File row (same org or another tenant sharing the bucket) may
    // reference the same source object through its path, thumbnail, poster, or
    // an equivalent storage identity alias. Resolve the source adapter/config
    // identity and pass it to the global guard so flat-key aliases match the
    // v5 identities persisted on rows in any organization. Only remove the
    // source when the guard confirms nothing else references it; fail closed
    // if metadata or the guard cannot be resolved.
    let sourceStillReferenced = true;
    try {
      const sourceUsesFlatKey = adapterUsesFlatObjectKey(
        source.adapter,
        source.configId
      );
      const loadedSourceMetadata = await this.#loadStorageConfigMetadataFor(
        org,
        [source.configId]
      );
      if (
        source.configId &&
        (!loadedSourceMetadata.resolverAvailable ||
          !loadedSourceMetadata.metadata.has(source.configId))
      ) {
        throw new Error(
          `storage config metadata unavailable for config ${source.configId}`
        );
      }
      const missingSourceMetadata = this.#missingFlatKeyCleanupMetadata(
        loadedSourceMetadata,
        [
          {
            adapter: source.adapter,
            configId: source.configId ?? null,
          },
        ]
      );
      if (missingSourceMetadata.length) {
        throw new Error(
          `storage config metadata unavailable for flat-key config(s) ${missingSourceMetadata.join(', ')}`
        );
      }
      const sourceConfigMetadata = source.configId
        ? loadedSourceMetadata.metadata.get(source.configId) ?? null
        : null;
      const pathIdentities = new Map([
        [
          file.path,
          {
            flatKey: sourceUsesFlatKey,
            storageProviderId: source.configId,
            storageConfig: sourceConfigMetadata,
          },
        ],
      ]);
      const references = await this._fileRepository.findReferencedStoragePaths(
        org,
        file.id,
        [file.path],
        { pathIdentities }
      );
      sourceStillReferenced =
        references.guard !== null ||
        references.referencedPaths.has(file.path);
    } catch (err) {
      this._logger?.warn?.(
        `Could not check storage references for source object of file ${file.id}; keeping ${storagePathForLog(file.path)}: ${redactErrorForTelemetry(err)}`
      );
    }

    if (!sourceStillReferenced) {
      try {
        await source.adapter.removeFile(file.path);
      } catch (err) {
        this._logger?.warn?.(
          `Could not remove source storage object for file ${file.id}: ${(err as Error).message}`
        );
      }
    }

    return moved;
  }

  /**
   * Best-effort cleanup for a destination object that never became the row's
   * tracked path. A cleanup failure must not mask the original error — the
   * caller rethrows that, and the orphan is logged for follow-up.
   */
  async #removeUntrackedDestination(
    adapter: IStorageAdapter,
    path: string,
    fileId: string
  ) {
    try {
      await adapter.removeFile(path);
    } catch (err) {
      this._logger?.warn?.(
        `Could not remove untracked destination storage object ${path} for file ${fileId}: ${(err as Error).message}`
      );
    }
  }

  async bulkDelete(org: string, ids: string[]) {
    return this._fileRepository.bulkDelete(org, ids);
  }

  async bulkMove(org: string, ids: string[], folderId: string | null) {
    if (folderId) {
      const folder = await this._fileRepository.getFolder(org, folderId);
      if (!folder) {
        throw new HttpException('Folder not found', 404);
      }
    }
    if (!ids.length) {
      const result = await this._fileRepository.bulkMove(org, ids, folderId, null);
      return { count: result.count, failedIds: [] as string[] };
    }

    // Every file lands on the same destination provider; resolve it once.
    const destination =
      await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org, { forWrite: true });

    // Files already on the destination provider take the batched cheap path;
    // the rest get their bytes migrated one by one. Per-file failures are
    // logged and skipped so one bad object doesn't block the rest. The response
    // reports both how many files actually moved and which ones stayed behind,
    // so callers can keep the leftovers selected instead of announcing a full
    // move.
    const cheapIds: string[] = [];
    const failedIds: string[] = [];
    let migrated = 0;
    for (const id of ids) {
      const file = await this._fileRepository.getFileById(org, id);
      if (!file) {
        this._logger?.warn?.(`bulkMove: file ${id} not found, skipped`);
        failedIds.push(id);
        continue;
      }
      const source = await this._storageService.resolveAdapterForFile(file, org);
      if (source.configId === destination.configId) {
        cheapIds.push(id);
        continue;
      }
      try {
        await this.#migrateFileBytes(org, file, folderId, source, destination);
        migrated++;
      } catch (err) {
        this._logger?.warn?.(
          `bulkMove: could not move file ${id}: ${(err as Error).message}`
        );
        failedIds.push(id);
      }
    }

    let moved = 0;
    if (cheapIds.length) {
      moved = (
        await this._fileRepository.bulkMove(
          org,
          cheapIds,
          folderId,
          destination.configId
        )
      ).count;
      // A row can disappear between the ownership read and the batch update.
      // updateMany only returns a count, so re-read just the cheap set in this
      // rare case to name the files that are still in the old folder.
      if (moved < cheapIds.length) {
        const rows = await Promise.all(
          cheapIds.map((id) => this._fileRepository.getFileById(org, id))
        );
        rows.forEach((row, index) => {
          if (!row || row.folderId !== folderId) failedIds.push(cheapIds[index]);
        });
      }
    }

    return {
      count: moved + migrated,
      failedIds: [...new Set(failedIds)],
    };
  }

  searchFiles(org: string, query: string, folderId?: string) {
    return this._fileRepository.searchFiles(org, query, folderId);
  }

  async getFilesByFolder(org: string, folderId: string, page: number) {
    const folder = await this._fileRepository.getFolder(org, folderId);
    if (!folder) {
      throw new HttpException('Folder not found', 404);
    }
    return this._fileRepository.getFilesByFolder(org, folderId, page);
  }

  getFolderContents(org: string, folderId: string) {
    return this._fileRepository.getFolderContents(org, folderId);
  }

  async updateFileTags(org: string, fileId: string, tags: string[]) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }
    return this._fileRepository.updateFileTags(org, fileId, tags);
  }

  async updateFileDescription(org: string, fileId: string, description: string) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }
    return this._fileRepository.updateFileDescription(org, fileId, description);
  }

  async renameFile(org: string, fileId: string, name: string) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }
    return this._fileRepository.renameFile(org, fileId, name);
  }

  /**
   * Save a batch of File rows. Row writes are independent (no transaction), so
   * a failure in one item does not undo its siblings; the caller gets the rows
   * that did commit alongside the first error. `bulkSave` keeps the all-or-
   * nothing contract for callers that cannot use partial results.
   */
  async bulkSaveWithOutcomes(
    org: string,
    items: Array<{
      name: string;
      path: string;
      originalName?: string;
      fileSize?: number;
      folderId?: string | null;
      storageConfigId?: string | null;
      /** User-facing notice explaining a fallback destination. */
      notice?: string;
      /** Remove a cross-provider copy if this item's row cannot be saved.
       * Accepts ImportFromPathResult.cleanup's boolean outcome; false means
       * the copied object could not be removed and remains in storage. */
      cleanup?: () => Promise<boolean | void>;
      /** Remove the source export after this item's row is committed. */
      removeSource?: () => Promise<void>;
    }>
  ): Promise<{
    saved: Array<any>;
    failed: Array<{
      index: number;
      error: unknown;
      /** Outcome of removing the failed item's copied destination object. */
      cleanup?: CopyCleanupOutcome;
    }>;
    error?: unknown;
  }> {
    // Sequential on purpose: each item's check-and-insert takes the org's quota
    // lock, so Promise.all would just queue N transactions on that lock while
    // holding N pool connections. Attempt every item so the caller can safely
    // remove the objects that never got a row: no save is still in flight when
    // the outcome surfaces.
    const saved: Array<any> = [];
    const failed: Array<{ index: number; error: unknown }> = [];
    for (const [index, item] of items.entries()) {
      try {
        const row = await this.saveFile(
          org,
          item.name,
          item.path,
          item.originalName,
          item.folderId ?? undefined,
          item.fileSize,
          { storageConfigId: item.storageConfigId }
        );
        saved.push(item.notice ? { ...row, notice: item.notice } : row);
        await item.removeSource?.();
      } catch (err) {
        let cleanupOutcome: CopyCleanupOutcome | undefined;
        if (item.cleanup) {
          try {
            const removed = await item.cleanup();
            cleanupOutcome =
              removed === false
                ? { removed: false, path: item.path }
                : { removed: true };
          } catch (cleanupErr) {
            this._logger.warn(
              `Failed to remove copied storage object ${storagePathForLog(item.path)} for org=${org} after save failure: ${redactErrorForTelemetry(cleanupErr)}`
            );
            cleanupOutcome = { removed: false, path: item.path };
          }
        }
        failed.push({
          index,
          error: err,
          ...(cleanupOutcome ? { cleanup: cleanupOutcome } : {}),
        });
      }
    }
    return failed.length > 0
      ? { saved, failed, error: failed[0].error }
      : { saved, failed: [] };
  }

  async bulkSave(
    org: string,
    items: Parameters<FileService['bulkSaveWithOutcomes']>[1]
  ) {
    const { saved, error } = await this.bulkSaveWithOutcomes(org, items);
    if (error) {
      throw error;
    }
    return saved;
  }

  async softDelete(fileId: string, org: string) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }
    return this._fileRepository.softDeleteFile(org, fileId);
  }

  async restore(fileId: string, org: string) {
    const file = await this._fileRepository.getFileById(org, fileId);
    if (!file) {
      throw new HttpException('File not found', 404);
    }
    if (file.purgeClaimedAt) {
      throw new ConflictException(
        'This file is being permanently deleted and can no longer be restored'
      );
    }
    const restored = await this._fileRepository.restoreFile(org, fileId);
    if (!restored) {
      // The conditional write lost to a purge claim or hard delete that landed
      // between the lookup above and the update. Distinguish the two for the
      // caller instead of reporting success for a row that is going away.
      const current = await this._fileRepository.getFileById(org, fileId);
      if (current?.purgeClaimedAt) {
        throw new ConflictException(
          'This file is being permanently deleted and can no longer be restored'
        );
      }
      throw new HttpException('File not found', 404);
    }
    return restored;
  }

  async getTrashed(org: string) {
    return this._fileRepository.getTrashedFiles(org);
  }

  /**
   * Validate a client-supplied storage path belongs to the org and read the object.
   * Throws HttpException(400) when the path does not match an org-owned prefix,
   * HttpException(404) when the object cannot be read, and HttpException(402)
   * when the org is at its hosted storage cap.
   *
   * The bytes are read through the provider that owns the stored path, not the
   * folder selected for the File row. When those are different providers (e.g. a
   * Transloadit export in platform storage filed into a BYO mounted folder) the
   * bytes are copied into the destination provider, and `path` points at the
   * copy so later reads through the folder adapter find it.
   */
  async importFromPath(
    orgId: string,
    filePath: string,
    folderId?: string | null,
  ): Promise<ImportFromPathResult> {
    const canonicalPath = canonicalStoragePath(filePath);
    const source =
      await this._storageService.resolveAdapterForPathWithConfigId(
        canonicalPath,
        orgId,
      );
    const ownsPath =
      typeof this._storageService.isOrgStoragePath === 'function'
        ? await this._storageService.isOrgStoragePath(orgId, canonicalPath)
        : true;
    if (
      !source ||
      !ownsPath ||
      !this._isInPlatformTenantNamespace(orgId, canonicalPath)
    ) {
      throw new HttpException('Invalid storage path', 400);
    }

    const destination =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        folderId,
        orgId,
        { forWrite: true },
      );
    const sameProvider = source.configId === destination.configId;

    let buffer: Buffer;
    try {
      buffer = await (sameProvider
        ? destination.adapter
        : source.adapter
      ).readFile(canonicalPath);
    } catch (err) {
      this._logger.warn(
        `save-media path probe failed for org=${orgId}: ${redactErrorForTelemetry(err)}`
      );
      throw new HttpException('Storage object not found', 404);
    }

    if (sameProvider) {
      // Quota failures (402) are real billing responses, not missing objects — let
      // them through unchanged instead of collapsing them into a 404.
      await this._storageService.assertWithinQuota(
        orgId,
        buffer.length,
        destination.configId,
      );
      return {
        buffer,
        fileSize: buffer.length,
        configId: destination.configId,
        path: canonicalPath,
      };
    }

    // Cross-provider save: the object is only readable through its owning
    // adapter, but the row's folder resolves to a different provider. Copy the
    // bytes first so the persisted path is readable through the folder adapter
    // and the destination provider's quota accounts for the new object.
    await this._storageService.assertWithinQuota(
      orgId,
      buffer.length,
      destination.configId,
    );
    const contentType = await resolveCopyContentType(buffer, filePath);
    if (contentType && !STORED_ARTIFACT_ALLOWED_MIME.has(contentType)) {
      this._logger.warn(
        `save-media cross-provider copy rejected unsupported type ${contentType} for org=${orgId}`
      );
      throw new HttpException(
        `Could not copy the file to the destination storage: unsupported type ${contentType}`,
        502
      );
    }

    let copiedPath: string;
    try {
      await this._storageService.assertWithinProviderQuota(
        destination.adapter,
        orgId,
        buffer.length,
        destination.configId
      );
      copiedPath = contentType
        ? await destination.adapter.writeBuffer(buffer, contentType)
        : await destination.adapter.writeBuffer(buffer);
    } catch (err) {
      // The export is already paid for and lives on the owning provider. If it
      // cannot be copied (quota, permissions, provider outage), keep the row on
      // that provider's root and tell the user where it went instead of losing
      // the result behind a bare error.
      const rootFolderId =
        await this._storageService.getMountRootFolderId(
          orgId,
          source.configId
        );
      if (source.configId && !rootFolderId) {
        this._logger.warn(
          `save-media cross-provider copy failed for org=${orgId} and owning provider ${source.configId} has no mount root: ${redactErrorForTelemetry(err)}`
        );
        throw new HttpException(
          'Could not copy the file to the destination storage',
          502
        );
      }

      this._logger.warn(
        `save-media cross-provider copy failed for org=${orgId}; saving at the owning provider root: ${redactErrorForTelemetry(err)}`
      );
      return {
        buffer,
        fileSize: buffer.length,
        configId: source.configId,
        path: canonicalPath,
        folderId: rootFolderId,
        notice:
          'This file could not be copied into the selected folder, so it was saved at its storage root instead.',
      };
    }

    return {
      buffer,
      fileSize: buffer.length,
      configId: destination.configId,
      path: copiedPath,
      cleanup: async () => {
        try {
          await destination.adapter.removeFile(copiedPath);
          return true;
        } catch (err) {
          this._logger.warn(
            `save-media could not remove copied object ${storagePathForLog(copiedPath)} for org=${orgId}: ${redactErrorForTelemetry(err)}`
          );
          return false;
        }
      },
      removeSource: async () => {
        let referenced: boolean;
        try {
          const repository = this._fileRepository as unknown as {
            findStorageReference?: (candidate: {
              identityKeys: string[];
              rawPaths: string[];
              organizationId?: string | null;
              storageProviderId?: string | null;
              storageConfig?: StorageConfigIdentityMetadata | null;
            }) => Promise<unknown>;
            findAnyByStorageReference?: (
              storagePaths: string[]
            ) => Promise<unknown>;
            findStorageReferencesByPrefixes?: (prefixes: string[]) => Promise<
              Array<{
                id: string;
                path?: string | null;
                thumbnail?: string | null;
                metadata?: unknown;
              }>
            >;
          };
          let prefixes: string[] = [];
          if (
            typeof this._storageService.getOrgStoragePublicPrefixes ===
            'function'
          ) {
            const resolved =
              await this._storageService.getOrgStoragePublicPrefixes(orgId);
            prefixes = Array.isArray(resolved) ? resolved : [];
          }

          const canonicalPrefixes = prefixes
            .map((prefix) => canonicalizeStoragePrefix(prefix))
            .filter((prefix): prefix is string => !!prefix);
          // Include every spelling the request might have used and every
          // public alias prefix the org owns, so rows persisted under an alias
          // are matched by raw equality as well as by object identity.
          const trackingVariants = new Set<string>([
            ...storagePathVariants(canonicalPath),
            ...storagePathVariants(filePath),
          ]);
          trackingVariants.add(canonicalPath);
          expandStorageAliasVariants(trackingVariants, canonicalPrefixes);
          const rawPaths = [...trackingVariants];

          // Persisted rows store normalized storage-object identity keys for
          // path, thumbnail, and generated poster references. Derive the same
          // scoped identity shapes from the source path; only a flat-key
          // adapter may match by basename, and a known provider config scopes
          // that identity to its concrete bucket. `unresolved` makes cleanup
          // fail closed when any stored row cannot be canonicalized.
          const sourceUsesFlatKey = adapterUsesFlatObjectKey(
            source.adapter,
            source.configId
          );
          const loadedSourceMetadata = await this.#loadStorageConfigMetadataFor(
            orgId,
            [source.configId]
          );
          const missingSourceMetadata = this.#missingFlatKeyCleanupMetadata(
            loadedSourceMetadata,
            [
              {
                adapter: source.adapter,
                configId: source.configId ?? null,
              },
            ]
          );
          if (missingSourceMetadata.length) {
            throw new Error(
              `storage config metadata unavailable for flat-key config(s) ${missingSourceMetadata.join(', ')}`
            );
          }
          const sourceConfigMetadata = source.configId
            ? loadedSourceMetadata.metadata.get(source.configId) ?? null
            : null;
          const sourceFlatKeyScopes = (candidate: string) =>
            sourceUsesFlatKey
              ? storageObjectCandidateFlatKeyScopes(
                  candidate,
                  source.configId,
                  sourceConfigMetadata
                )
              : undefined;
          const identityKeys = new Set<string>([
            ...storageObjectIdentityKeys(
              canonicalPath,
              canonicalPrefixes,
              orgId,
              {
                flatKey: sourceUsesFlatKey,
                resolveDotSegments: true,
                flatKeyScopes: sourceFlatKeyScopes(canonicalPath),
                storageProviderId: source.configId,
              }
            ),
            ...storageObjectIdentityKeys(
              filePath,
              canonicalPrefixes,
              orgId,
              {
                flatKey: sourceUsesFlatKey,
                resolveDotSegments: true,
                flatKeyScopes: sourceFlatKeyScopes(filePath),
                storageProviderId: source.configId,
              }
            ),
            unresolvedStorageIdentityKey(),
          ]);

          if (typeof repository.findStorageReference === 'function') {
            referenced = Boolean(
              await repository.findStorageReference({
                identityKeys: [...identityKeys],
                rawPaths,
                organizationId: orgId,
                storageProviderId: source.configId ?? null,
                storageConfig: sourceConfigMetadata,
              })
            );
          } else if (
            typeof repository.findAnyByStorageReference === 'function'
          ) {
            referenced = Boolean(
              await repository.findAnyByStorageReference(rawPaths)
            );
            if (
              !referenced &&
              prefixes.length &&
              typeof repository.findStorageReferencesByPrefixes === 'function'
            ) {
              // Compatibility fallback for callers/repositories without the
              // indexed lookup: compare legacy alias rows by object identity.
              const rows =
                await repository.findStorageReferencesByPrefixes(prefixes);
              referenced = rows.some((row) => {
                const metadata =
                  row.metadata &&
                  typeof row.metadata === 'object' &&
                  !Array.isArray(row.metadata)
                    ? (row.metadata as Record<string, unknown>)
                    : null;
                const references = [
                  row.path,
                  row.thumbnail,
                  typeof metadata?.generatedPosterUrl === 'string'
                    ? metadata.generatedPosterUrl
                    : null,
                  typeof metadata?.originalTiffPath === 'string'
                    ? metadata.originalTiffPath
                    : null,
                ].filter(
                  (value): value is string =>
                    typeof value === 'string' && !!value
                );
                return references.some((reference) => {
                  if (
                    storagePathVariants(reference).some((variant) =>
                      trackingVariants.has(variant)
                    )
                  ) {
                    return true;
                  }
                  const storedKeys = storageObjectIdentityKeys(
                    reference,
                    canonicalPrefixes,
                    orgId,
                    {
                      flatKey: sourceUsesFlatKey,
                      resolveDotSegments: true,
                      flatKeyScopes: sourceFlatKeyScopes(reference),
                      storageProviderId: source.configId,
                    }
                  );
                  return [...storedKeys].some((key) =>
                    identityKeys.has(key)
                  );
                });
              });
            }
          } else {
            referenced = Boolean(
              await this._fileRepository.findAnyByPath(orgId, canonicalPath)
            );
          }
        } catch (err) {
          // Fail safe: if we cannot prove the source is unreferenced, keep it.
          this._logger.warn(
            `save-media skipped source cleanup ${canonicalPath} for org=${orgId}: reference check failed: ${redactErrorForTelemetry(err)}`
          );
          return;
        }
        // A path backing any File row (including a trashed, restorable row) is
        // still live data — only remove one-time exports no row points at.
        if (referenced) return;
        try {
          await source.adapter.removeFile(canonicalPath);
        } catch (err) {
          this._logger.warn(
            `save-media could not remove source object ${canonicalPath} for org=${orgId}: ${redactErrorForTelemetry(err)}`
          );
        }
      },
    };
  }

  /**
   * The platform local upload root and platform S3 bucket are shared by every
   * organization, so a path under those deployment-wide roots must also carry
   * the caller's tenant directory. Org-owned provider configs keep their own
   * configured public URL.
   */
  private _isInPlatformTenantNamespace(orgId: string, filePath: string): boolean {
    const roots: Array<{ root: string; tenantRoot: string }> = [];
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    if (frontendUrl) {
      roots.push({
        root: `${frontendUrl}/uploads/`,
        tenantRoot: `${frontendUrl}/uploads/${orgId}/`,
      });
    }

    const platform = getPlatformStorageConfig();
    const platformS3Url =
      platform.provider === 's3'
        ? platform.publicUrl
        : (process.env.S3_PUBLIC_URL || '');
    const s3Base = platformS3Url.replace(/\/+$/, '');
    if (s3Base) {
      roots.push({
        root: `${s3Base}/`,
        tenantRoot: `${s3Base}/${orgId}/`,
      });
    }

    return roots.every(
      ({ root, tenantRoot }) =>
        !filePath.startsWith(root) || filePath.startsWith(tenantRoot),
    );
  }

  /**
   * Remove an exported object whose save was refused, so a definitive refusal
   * never leaves untracked bytes consuming org or provider quota. Only paths
   * inside the caller's tenant storage namespace are eligible (the platform
   * local/S3 root is shared by every org), and an object any File row — in any
   * org — still references (live or trashed) is kept.
   *
   * The reference guard is a bounded indexed lookup over persisted
   * storage-object identity keys plus raw path/thumbnail/poster candidates, so
   * large shared storage prefixes cannot trigger a full-table scan and an
   * unfilled identity backfill fails closed.
   *
   * Never throws: the caller must surface the original refusal, and a cleanup
   * failure is a logged warning only.
   */
  async discardUntrackedStorageObject(
    orgId: string,
    filePath: string,
    folderId?: string | null,
  ): Promise<boolean> {
    let safePath = '[REDACTED_PATH]';
    try {
      const canonicalPath = canonicalStoragePath(filePath);
      if (!canonicalPath) {
        return false;
      }
      safePath = canonicalPath;
      const prefixes =
        await this._storageService.getOrgStoragePublicPrefixes(orgId);
      const canonicalPrefixes = prefixes
        .map((prefix) => canonicalizeStoragePrefix(prefix))
        .filter((prefix): prefix is string => !!prefix);
      // Ownership and tenant confinement are judged on the adapter-resolved
      // canonical spelling (WHATWG URL parsing trims C0/whitespace, collapses
      // backslash/dot segments, and decodes/strips query+fragment), so an alias
      // can neither claim a foreign object nor dodge the tenant namespace.
      const owned = isStoragePathWithinPrefixes(
        canonicalPath,
        canonicalPrefixes
      );
      if (!owned || !this._isInPlatformTenantNamespace(orgId, canonicalPath)) {
        return false;
      }

      // Resolve the storage provider that owns the path before the reference
      // guard: a cross-provider export must be removed through the bucket that
      // actually holds it, not the destination folder's adapter (#2205).
      let owner:
        | { adapter: IStorageAdapter; configId?: string | null }
        | null
        | undefined;
      if (
        typeof this._storageService.resolveAdapterForPathWithConfigId ===
        'function'
      ) {
        owner = await this._storageService.resolveAdapterForPathWithConfigId(
          canonicalPath,
          orgId
        );
        if (owner === null) {
          return false;
        }
      }
      const adapter =
        owner?.adapter ??
        (await this._storageService.resolveAdapterForFolder(folderId, orgId));

      // The same object is addressable through every public base the org owns
      // (for example the legacy /uploads URL and the platform S3 public URL),
      // so include every equivalent owned spelling in the raw candidates too.
      const variants = storagePathVariants(filePath);
      const trackingVariants = new Set(variants);
      trackingVariants.add(canonicalPath);
      expandStorageAliasVariants(trackingVariants, canonicalPrefixes);
      // Persisted keys are scoped to the object's path/org or concrete flat-key
      // bucket (storedFileStorageIdentityKeys), so derive the same candidate
      // keys only when the resolved adapter actually uses flat keys. The
      // unresolved marker makes cleanup fail closed whenever any stored row
      // could not be canonicalized.
      const discardUsesFlatKey = adapterUsesFlatObjectKey(
        adapter,
        owner?.configId ?? null
      );
      const loadedOwnerMetadata = await this.#loadStorageConfigMetadataFor(
        orgId,
        [owner?.configId]
      );
      const missingOwnerMetadata = this.#missingFlatKeyCleanupMetadata(
        loadedOwnerMetadata,
        [
          {
            adapter,
            configId: owner?.configId ?? null,
          },
        ]
      );
      if (missingOwnerMetadata.length) {
        throw new Error(
          `storage config metadata unavailable for flat-key config(s) ${missingOwnerMetadata.join(', ')}`
        );
      }
      const ownerConfigMetadata = owner?.configId
        ? loadedOwnerMetadata.metadata.get(owner.configId) ?? null
        : null;
      const identityKeys = [
        ...new Set([
          ...storageObjectIdentityKeys(
            canonicalPath,
            canonicalPrefixes,
            orgId,
            {
              flatKey: discardUsesFlatKey,
              flatKeyScopes: discardUsesFlatKey
                ? storageObjectCandidateFlatKeyScopes(
                    canonicalPath,
                    owner?.configId ?? null,
                    ownerConfigMetadata
                  )
                : undefined,
              storageProviderId: owner?.configId ?? null,
            }
          ),
          unresolvedStorageIdentityKey(),
        ]),
      ];
      const rawPaths = [...new Set([...trackingVariants, canonicalPath])];

      const repository = this._fileRepository as unknown as {
        findStorageReference?: FileRepository['findStorageReference'];
      };
      if (typeof repository.findStorageReference !== 'function') {
        // Fail closed when the indexed guard is unavailable: an exact-only or
        // prefix scan cannot prove an alias row does not own these bytes.
        this._logger.warn(
          `Could not verify untracked storage object ${safePath} for org=${orgId}: indexed reference lookup unavailable`
        );
        return false;
      }
      const tracked = await repository.findStorageReference({
        identityKeys,
        rawPaths,
        organizationId: orgId,
        storageProviderId: owner?.configId ?? null,
        storageConfig: ownerConfigMetadata,
      });
      if (tracked) {
        return false;
      }

      // Use the canonical spelling so adapters that expect WHATWG-normalized
      // paths (local storage trims C0 and collapses backslash/dot segments)
      // unlink the object importFromPath accepted, not a raw alias that fails.
      await adapter.removeFile(canonicalPath);
      return true;
    } catch (err) {
      this._logger.warn(
        `Could not remove untracked storage object ${safePath} for org=${orgId}: ${redactErrorForTelemetry(err)}`
      );
      return false;
    }
  }

  // ── Import from URL ──────────────────────────────────────────

  async importFromUrl(
    orgId: string,
    data: {
      url: string;
      name: string;
      folderId?: string | null;
      type?: string;
      source?: string;
      attribution?: Record<string, unknown>;
      /**
       * AI Designer intermediate stamp. `'reference'` is client-settable via
       * `/files/import` (ImportFromUrlDto); `'asset'` and
       * `aiDesignerSessionId` are backend-internal — the asset agent stamps
       * them server-side. Stamped rows are hidden from the default library
       * listing and purged when the owning session ends.
       */
      aiDesigner?: 'asset' | 'reference';
      aiDesignerSessionId?: string;
      /**
       * Backend-internal (not on ImportFromUrlDto): render an SVG download to PNG
       * instead of rejecting it. Set only for licensed content-pack downloads,
       * whose format the provider decides.
       */
      rasterizeSvg?: boolean;
    }
  ) {
    // 1.3: never trust a client folderId — attach only to a folder the caller's
    // org owns, else fall back to the org's default folder (null).
    const ownedFolderId = await this.resolveOwnedFolderId(orgId, data.folderId);

    const { adapter, configId } =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        ownedFolderId,
        orgId,
        { forWrite: true }
      );

    const response = await safeFetch(data.url);
    if (!response.ok) {
      throw new HttpException(
        `Could not download the file (source returned ${response.status})`,
        422
      );
    }

    const contentLength = response.headers.get('content-length');
    if (contentLength) {
      const size = parseInt(contentLength, 10);
      if (size > MAX_IMPORT_SIZE) {
        throw new HttpException('File too large (max 512 MB)', 413);
      }
    }

    // 1.6: stream with a running byte cap — content-length is advisory
    // (absent on chunked, spoofable), so abort mid-transfer rather than
    // buffering a multi-GB body into a 2 GB-heap backend.
    let buffer: Buffer;
    try {
      buffer = await readResponseCapped(
        response,
        MAX_IMPORT_SIZE,
        'File too large (max 512 MB)',
      );
    } catch (e) {
      // Only the cap itself is a 413. A connection dropped mid-download (or any
      // other transport/stream failure) must not masquerade as "File too large".
      if (e instanceof CappedStreamError) {
        throw new HttpException(
          e.message || 'File too large (max 512 MB)',
          413,
        );
      }
      // Log the host only: callers pass signed URLs (content packs, AI Designer
      // assets), so the path/query must never reach the logs.
      this._logger.warn(
        `URL import download failed (host=${new URL(data.url).host}): ${(e as Error)?.message}`
      );
      throw new HttpException('Could not download the file', 502);
    }

    // Validate the ACTUAL downloaded MIME, not the caller's category hint
    // (`data.type` is 'photo'/'audio'/… — not a MIME — and would never match).
    let contentType =
      (response.headers.get('content-type') || '').split(';')[0].trim() ||
      'application/octet-stream';
    if (!ALLOWED_MIME_TYPES.has(contentType)) {
      // Some sources mislabel the type (e.g. Jamendo serves an MP3 as text/html).
      // Sniff the real type from the bytes before rejecting.
      const sniffed = await fromBuffer(buffer);
      if (sniffed?.mime) contentType = sniffed.mime;
    }
    if (data.rasterizeSvg && !ALLOWED_MIME_TYPES.has(contentType)) {
      const png = await rasterizeSvgBuffer(buffer, contentType);
      if (png) {
        buffer = png;
        contentType = 'image/png';
      }
    }
    if (!ALLOWED_MIME_TYPES.has(contentType)) {
      throw new HttpException(`File type not allowed: ${contentType}`, 415);
    }

    let dimensions: { width: number; height: number } | undefined;
    // Some sources mislabel TIFF bytes as image/png; writeBuffer re-sniffs the
    // bytes, so decide from the bytes here too rather than trusting the header.
    if ((await fromBuffer(buffer))?.mime === 'image/tiff') {
      contentType = 'image/tiff';
    }
    if (contentType === 'image/tiff') {
      try {
        const png = await convertTiffToPng(buffer);
        buffer = png.data;
        contentType = 'image/png';
        dimensions = { width: png.width, height: png.height };
      } catch {
        throw new HttpException('File type not allowed: image/tiff', 415);
      }
    }

    if (buffer.length > MAX_IMPORT_SIZE) {
      throw new HttpException('File too large (max 512 MB)', 413);
    }

    // Quota is checked once, against the bytes actually written — a converted
    // SVG→PNG or TIFF→PNG can be much larger than the download.
    await this._storageService.assertWithinProviderQuota(
      adapter,
      orgId,
      buffer.length,
      configId
    );

    const path = await adapter.writeBuffer(buffer, contentType);

    const fileSize = buffer.length;

    // `saveGeneratedMedia` owns the authoritative quota check + insert, so a
    // concurrent upload can't slip past the pre-write check. If it rejects,
    // remove the object we already wrote rather than leaking orphan bytes.
    try {
      return await this.saveGeneratedMedia(orgId, {
        name: nameMatchingMime(data.name, contentType),
        path,
        type: mediaCategoryFromMime(contentType),
        folderId: ownedFolderId,
        storageProviderId: configId,
        fileSize,
        // The bytes were written to the folder's resolved provider: forward the
        // destination so an entitled BYO import bypasses the hosted cap (and a
        // platform/root import still enforces it).
        storageConfigId: configId,
        metadata: {
          ...(dimensions ? { dimensions } : {}),
          ...(data.source ? { source: data.source } : {}),
          ...(data.attribution ? { attribution: data.attribution } : {}),
          ...(data.aiDesigner
            ? {
                aiDesigner: data.aiDesigner,
                ...(data.aiDesignerSessionId
                  ? { sessionId: data.aiDesignerSessionId }
                  : {}),
              }
            : {}),
        },
      });
    } catch (err) {
      try {
        await adapter.removeFile(path);
      } catch (cleanupErr) {
        this._logger.warn(
          `Failed to clean up imported object ${path} after save failure: ${(cleanupErr as Error)?.message}`
        );
      }
      throw err;
    }
  }
}
