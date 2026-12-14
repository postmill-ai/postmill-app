import { BadRequestException, HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { FileRepository, mediaCategoryFromMime } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { FileUsageAction, FileUsageRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file-usage.repository';
import { Organization } from '@prisma/client';
import { SaveMediaInformationDto } from '@postmill-ai/nestjs-libraries/dtos/file/save.media.information.dto';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { parsePostmillFileMetadataStream } from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import { DESIGN_IMPORT_MAX_BYTES } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { getPlatformStorageConfig } from '@postmill-ai/helpers/storage/platform-storage';
import { posix as pathPosix } from 'path';
import { Readable } from 'stream';

export interface ImportFromPathResult {
  buffer: Buffer;
  fileSize: number;
  /** Canonical adapter-resolved spelling of the client-supplied path. */
  path: string;
}

const STORAGE_URL_PREFIX = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+)([\s\S]*)$/;

/**
 * Collapse dot segments and repeated separators in a storage path while
 * preserving the URL origin, matching the object key both local (path.resolve)
 * and platform-S3 (URL pathname + segment validation) adapters resolve.
 *
 * Platform S3 parses http(s) URLs with the WHATWG URL parser, which also trims
 * leading/trailing C0 controls and treats backslashes as separators for these
 * special schemes before resolving dot segments. Mirror that parse first so a
 * path alias that adapter accepts resolves to the same tracked object spelling.
 */
function normalizeStoragePath(filePath: string): string {
  if (!filePath) {
    return filePath;
  }
  if (/^https?:\/\//i.test(filePath)) {
    try {
      const parsed = new URL(filePath);
      const normalizedPath = pathPosix.normalize(parsed.pathname || '/');
      return `${parsed.origin}${normalizedPath}`;
    } catch {
      // Malformed URL: fall through to the generic path normalization below.
    }
  }
  const url = STORAGE_URL_PREFIX.exec(filePath);
  if (!url) {
    return pathPosix.normalize(filePath);
  }
  const origin = url[1];
  const rawPath = url[2];
  if (!rawPath) {
    return origin;
  }
  const normalizedPath = pathPosix.normalize(
    rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
  );
  return `${origin}${normalizedPath}`;
}

// RFC 3986 path pchar, plus brackets (WHATWG URLs leave them literal in paths).
// Literal characters such as `+` and `@` must stay literal: org-mounted
// S3-family adapters read the URL pathname verbatim as the object key, so
// escaping them with encodeURIComponent would change the key.
const STORAGE_PATH_SAFE_CHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:@[\]]$/;

function encodeStoragePathSegments(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) =>
      Array.from(segment)
        .map((char) => {
          // `%` is the escape marker itself; `?`/`#` would change the URL's
          // query/fragment boundary; whitespace/control/non-ASCII get encoded.
          if (char === '%') return '%25';
          if (STORAGE_PATH_SAFE_CHAR.test(char)) return char;
          return encodeURIComponent(char);
        })
        .join('')
    )
    .join('/');
}

/**
 * Canonical adapter-resolved spelling of a storage path. This is the value a
 * File row should persist: trim surrounding whitespace/C0 controls (WHATWG URL
 * parsing does this for http(s)), strip query/fragment, decode percent escapes,
 * collapse dot/repeated segments, and re-encode URL delimiters only (keeping
 * literal `+`/`@`/etc. that org-mounted S3-family adapters resolve verbatim).
 * Keeping stored rows canonical means later refusal cleanup can match them by
 * object identity instead of by the exact spelling a client happened to submit.
 */
export function canonicalStoragePath(filePath: string): string {
  if (!filePath) {
    return filePath;
  }
  if (/^[\s\u0000-\u0020]*https?:\/\//i.test(filePath)) {
    try {
      const parsed = new URL(filePath);
      let pathname = parsed.pathname || '/';
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // Malformed percent-encoding: adapters reject it; keep the URL pathname.
      }
      pathname = pathPosix.normalize(pathname);
      if (!pathname.startsWith('/')) {
        pathname = `/${pathname}`;
      }
      return `${parsed.origin}${encodeStoragePathSegments(pathname)}`;
    } catch {
      // Malformed URL: fall through to the generic path normalization below.
    }
  }
  const stripped = filePath.trim().split(/[?#]/, 1)[0];
  if (!stripped) {
    return stripped;
  }
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    // Malformed percent-encoding: adapters reject it; keep the stripped path.
  }
  return encodeStoragePathSegments(pathPosix.normalize(decoded));
}

/**
 * The candidate spellings a storage path may resolve to the same object key.
 * Local and platform-S3 adapters ignore query/fragment, trim surrounding
 * whitespace (platform S3), decode percent escapes, and collapse dot/repeated
 * segments, so a client can submit a tracked object's URL through an alias.
 * Tracking/ownership checks must compare every form before a refusal cleanup is
 * allowed to unlink an object.
 */
export function storagePathVariants(filePath: string): string[] {
  const variants = new Set<string>();
  const add = (value: string) => {
    if (value) {
      variants.add(value);
    }
  };
  const addNormalized = (value: string) => {
    add(value);
    add(normalizeStoragePath(value));
    add(canonicalStoragePath(value));
  };

  const bases = [filePath];
  const trimmed = filePath.trim();
  if (trimmed && trimmed !== filePath) {
    bases.push(trimmed);
  }
  for (const base of bases) {
    add(base);
    const stripped = base.split(/[?#]/, 1)[0];
    addNormalized(stripped);
    if (!stripped) {
      continue;
    }
    try {
      addNormalized(decodeURIComponent(stripped));
    } catch {
      // Malformed percent-encoding: adapters reject it too; keep raw/stripped.
    }
  }
  return [...variants];
}

/**
 * Flat-bucket key extraction used by org-mounted S3/R2/MediaLocker adapters:
 * the last pathname segment (query/fragment stripped, but NOT percent-decoded).
 * Kept as the fallback when an adapter does not expose its own key resolver.
 */
function flatStorageObjectKey(value: string): string | undefined {
  if (!value) {
    return undefined;
  }
  let pathname: string;
  try {
    pathname = new URL(value).pathname;
  } catch {
    pathname = value.split(/[?#]/, 1)[0];
  }
  const key = pathname.includes('/') ? pathname.split('/').pop() : pathname;
  return key || undefined;
}

type StorageObjectKeyResolver = {
  resolveStorageObjectKey?: (pathOrKey: string) => string | undefined;
};

/**
 * The adapter-resolved object identity for a storage path. Comparing this
 * identity catches aliases that map to the same object key despite different
 * URL spellings (for example org-mounted S3 flat keys where `/dir1/a.png` and
 * `/dir2/a.png` both resolve to key `a.png`).
 */
function adapterStorageObjectKey(adapter: unknown, value: string): string | undefined {
  const resolver = (adapter as StorageObjectKeyResolver | null | undefined)
    ?.resolveStorageObjectKey;
  if (typeof resolver === 'function') {
    try {
      return resolver.call(adapter, value) || undefined;
    } catch {
      return undefined;
    }
  }
  return flatStorageObjectKey(value);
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

const SVG_RASTER_MAX_EDGE = 2048;

// Canonical display extension per stored MIME (only types with one obvious extension).
const MIME_EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/avif': ['avif'],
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

@Injectable()
export class FileService {
  private readonly _logger = new Logger(FileService.name);

  constructor(
    private _fileRepository: FileRepository,
    private _storageService: StorageService,
    @Optional() private _fileUsageRepository?: FileUsageRepository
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
   * Permanently delete a file: remove the underlying storage object, then
   * hard-delete the DB row. This is the lifecycle endpoint for trash emptying.
   */
  async deleteFile(org: string, id: string) {
    const file = await this._fileRepository.getFileById(org, id);
    if (!file) {
      throw new HttpException('File not found', 404);
    }

    const adapter = await this._storageService.resolveAdapterForFolder(
      file.folderId,
      org
    );

    try {
      await adapter.removeFile(file.path);
    } catch (err) {
      // Log but continue: the DB row must still be removable even if the
      // storage object is already gone. This prevents a missing object from
      // blocking trash emptying.
      this._logger?.warn?.(
        `Could not remove storage object for file ${id}: ${(err as Error).message}`
      );
    }

    return this._fileRepository.hardDelete(org, id);
  }

  getFileById(org: string, id: string) {
    return this._fileRepository.getFileById(org, id);
  }

  getByIds(org: string, ids: string[]) {
    return this._fileRepository.getByIds(org, ids);
  }

  getDesignExportFiles(org: string, designId: string) {
    return this._fileRepository.findDesignExportFiles(org, designId);
  }

  getSubmissionFileByJob(org: string, jobId: string) {
    return this._fileRepository.findSubmissionFileByJob(org, jobId);
  }

  hardDeleteFileRecord(org: string, id: string) {
    return this._fileRepository.hardDelete(org, id);
  }

  findVideosWithoutThumbnail(org: string, limit: number) {
    return this._fileRepository.findVideosWithoutThumbnail(org, limit);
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
    const maxFiles = 100;
    let cursor: string | undefined;

    while (stats.scanned < maxFiles) {
      const rows = await this._fileRepository.findDesignFilesForMetadataBackfill(
        org,
        Math.min(batchSize, maxFiles - stats.scanned),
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
          const adapter = await this._storageService.resolveAdapterForFolder(file.folderId, org);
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

          const result = await this._fileRepository.updateFileMetadata(org, file.id, {
            ...existing,
            ...metadata,
          });
          if (result.count === 1) stats.updated++;
          else stats.skipped++;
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
      internal?: 'design-preview' | 'design-asset' | 'design-submission';
      source?: string;
      attribution?: Record<string, unknown>;
      aiDesigner?: 'reference';
      designId?: string;
      outputId?: string;
      formatId?: string;
      pageNumber?: number;
      sourceDesignName?: string;
    }
  ) {
    await this._storageService.assertWithinQuota(org, fileSize ?? 0);
    const ownedFolderId = await this.resolveOwnedFolderId(org, folderId);
    return this._fileRepository.saveFile(org, fileName, filePath, originalName, ownedFolderId, fileSize, options);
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
    includeAiDesigner?: boolean
  ) {
    return this._fileRepository.getFiles(org, page, search, folderId, type, tag, sort, order, limit, includeAiDesigner);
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

  saveMediaInformation(org: string, data: SaveMediaInformationDto) {
    return this._fileRepository.saveMediaInformation(org, data);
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
    await this._fileRepository.updateFileMetadata(org, data.id, {
      ...metadata,
      generatedPosterUrl: data.generatedPosterUrl,
    });
    return this._fileRepository.saveMediaInformation(org, {
      id: data.id,
      thumbnail: data.thumbnail,
      thumbnailTimestamp: data.thumbnailTimestamp,
      alt: data.alt || '',
    });
  }

  findInlineAssetByHash(org: string, hash: string) {
    return this._fileRepository.findInlineAssetByHash(org, hash);
  }

  async saveGeneratedMedia(
    org: string,
    data: {
      name: string;
      path: string;
      type: string;
      folderId?: string | null;
      fileSize?: number;
      metadata?: Record<string, unknown>;
    },
  ) {
    await this._storageService.assertWithinQuota(org, data.fileSize ?? 0);
    return this._fileRepository.saveGeneratedMedia(org, data);
  }

  // ── Folder Operations ────────────────────────────────────────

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

    const source = await this._storageService.resolveAdapterForFolderWithConfigId(
      file.folderId,
      org
    );
    const destination =
      await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org);

    if (source.configId === destination.configId) {
      return this._fileRepository.moveFile(org, fileId, folderId);
    }

    return this.#migrateFileBytes(org, file, folderId, source, destination);
  }

  /**
   * Cross-provider move: copy the bytes through the adapters and repoint the
   * row. A read/write failure throws before any DB change, so the file stays
   * in place; a failed source cleanup afterwards is warn-only (same trade-off
   * as deleteFile — the row already points at the destination).
   */
  async #migrateFileBytes(
    org: string,
    file: { id: string; path: string },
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
      destination.configId
    );

    // writeBuffer sniffs the MIME from the magic bytes itself — File.type is a
    // category ('image'), not a MIME, so it is deliberately not passed along.
    let newPath: string;
    try {
      newPath = await destination.adapter.writeBuffer(bytes);
    } catch (err) {
      throw new HttpException(
        `Could not write the file to the destination storage: ${(err as Error).message}`,
        502
      );
    }

    const moved = await this._fileRepository.moveFileWithPath(org, file.id, folderId, newPath);

    try {
      await source.adapter.removeFile(file.path);
    } catch (err) {
      this._logger?.warn?.(
        `Could not remove source storage object for file ${file.id}: ${(err as Error).message}`
      );
    }

    return moved;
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
      return this._fileRepository.bulkMove(org, ids, folderId);
    }

    // Every file lands on the same destination provider; resolve it once.
    const destination =
      await this._storageService.resolveAdapterForFolderWithConfigId(folderId, org);

    // Files already on the destination provider take the batched cheap path;
    // the rest get their bytes migrated one by one. Per-file failures are
    // logged and skipped so one bad object doesn't block the rest — the
    // response keeps the repository's `{ count }` shape (frontend ignores the
    // body), counting only files that actually moved.
    const cheapIds: string[] = [];
    let migrated = 0;
    for (const id of ids) {
      const file = await this._fileRepository.getFileById(org, id);
      if (!file) {
        this._logger?.warn?.(`bulkMove: file ${id} not found, skipped`);
        continue;
      }
      const source = await this._storageService.resolveAdapterForFolderWithConfigId(
        file.folderId,
        org
      );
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
      }
    }

    let moved = 0;
    if (cheapIds.length) {
      moved = (await this._fileRepository.bulkMove(org, cheapIds, folderId)).count;
    }
    return { count: moved + migrated };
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

  async bulkSave(
    org: string,
    items: Array<{ name: string; path: string; originalName?: string; fileSize?: number; folderId?: string }>
  ) {
    // Settle every item instead of rejecting on the first failure. The caller
    // removes the objects that never got a row; that cleanup is only safe once
    // no save can still commit under it.
    const results = await Promise.allSettled(
      items.map(async (item) => {
        await this._storageService.assertWithinQuota(org, item.fileSize ?? 0);
        const ownedFolderId = await this.resolveOwnedFolderId(org, item.folderId);
        return this._fileRepository.saveFile(
          org,
          item.name,
          item.path,
          item.originalName,
          ownedFolderId,
          item.fileSize
        );
      })
    );

    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failed) {
      throw failed.reason;
    }

    return results.map(
      (result) => (result as PromiseFulfilledResult<Awaited<ReturnType<FileRepository['saveFile']>>>).value
    );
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
    return this._fileRepository.restoreFile(org, fileId);
  }

  async getTrashed(org: string) {
    return this._fileRepository.getTrashedFiles(org);
  }

  /**
   * Validate a client-supplied storage path belongs to the org and read the object.
   * Throws HttpException(400) when the path does not match an org-owned prefix and
   * HttpException(404) when the object cannot be read.
   */
  async importFromPath(
    orgId: string,
    filePath: string,
    folderId?: string | null,
  ): Promise<ImportFromPathResult> {
    const canonicalPath = canonicalStoragePath(filePath);
    const prefixes = await this._storageService.getOrgStoragePublicPrefixes(orgId);
    const matchesPrefix = prefixes.some((prefix) => canonicalPath.startsWith(prefix));
    if (!matchesPrefix || !this._isInPlatformTenantNamespace(orgId, canonicalPath)) {
      throw new HttpException('Invalid storage path', 400);
    }

    const adapter = await this._storageService.resolveAdapterForFolder(
      folderId,
      orgId,
    );
    try {
      const buffer = await adapter.readFile(canonicalPath);
      await this._storageService.assertWithinQuota(orgId, buffer.length);
      return { buffer, fileSize: buffer.length, path: canonicalPath };
    } catch (err) {
      this._logger.warn(
        `save-media path probe failed for org=${orgId}: ${(err as Error).message}`
      );
      throw new HttpException('Storage object not found', 404);
    }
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
   * Never throws: the caller must surface the original refusal, and a cleanup
   * failure is a logged warning only.
   */
  async discardUntrackedStorageObject(
    orgId: string,
    filePath: string,
    folderId?: string | null,
  ): Promise<boolean> {
    try {
      const canonicalPath = canonicalStoragePath(filePath);
      if (!canonicalPath) {
        return false;
      }
      const prefixes =
        await this._storageService.getOrgStoragePublicPrefixes(orgId);
      // Ownership and tenant confinement are judged on the adapter-resolved
      // canonical spelling (WHATWG URL parsing trims C0/whitespace, collapses
      // backslash/dot segments, and decodes/strips query+fragment), so an alias
      // can neither claim a foreign object nor dodge the tenant namespace.
      const owned = prefixes.some((prefix) => canonicalPath.startsWith(prefix));
      if (!owned || !this._isInPlatformTenantNamespace(orgId, canonicalPath)) {
        return false;
      }

      // The same object is addressable through every public base the org owns
      // (for example the legacy /uploads URL and the platform S3 public URL),
      // so check persisted references under each equivalent owned spelling too.
      const variants = storagePathVariants(filePath);
      const trackingVariants = new Set(variants);
      trackingVariants.add(canonicalPath);
      for (const variant of [...trackingVariants]) {
        for (const prefix of prefixes) {
          if (!variant.startsWith(prefix)) {
            continue;
          }
          const relativePath = variant.slice(prefix.length);
          for (const targetPrefix of prefixes) {
            trackingVariants.add(`${targetPrefix}${relativePath}`);
          }
        }
      }

      let tracked = await this._fileRepository.findAnyByStorageReference(
        [...trackingVariants]
      );
      let adapter: IStorageAdapter | null = null;
      let targetKey: string | undefined;
      if (!tracked) {
        adapter = await this._storageService.resolveAdapterForFolder(
          folderId,
          orgId
        );
        targetKey = adapterStorageObjectKey(adapter, canonicalPath);
      }
      if (!tracked) {
        // Existing rows may still persist a non-canonical alias spelling saved
        // before paths were canonicalized on write, or address the same
        // flat-key object through a different URL directory. Compare those
        // rows by object-identity variants and the adapter-resolved key.
        const referencedRows =
          await this._fileRepository.findStorageReferencesByPrefixes(prefixes);
        tracked =
          referencedRows.find((row) => {
            const references: string[] = [row.path, row.thumbnail].filter(
              (value): value is string => typeof value === 'string' && !!value
            );
            const metadata =
              row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
                ? (row.metadata as Record<string, unknown>)
                : null;
            if (typeof metadata?.generatedPosterUrl === 'string') {
              references.push(metadata.generatedPosterUrl);
            }
            return references.some((reference) => {
              if (
                storagePathVariants(reference).some((variant) =>
                  trackingVariants.has(variant)
                )
              ) {
                return true;
              }
              return (
                !!targetKey &&
                adapterStorageObjectKey(adapter, reference) === targetKey
              );
            });
          }) ?? null;
      }
      if (tracked) {
        return false;
      }

      adapter ??= await this._storageService.resolveAdapterForFolder(
        folderId,
        orgId
      );
      // Use the canonical spelling so adapters that expect WHATWG-normalized
      // paths (local storage trims C0 and collapses backslash/dot segments)
      // unlink the object importFromPath accepted, not a raw alias that fails.
      await adapter.removeFile(canonicalPath);
      return true;
    } catch (err) {
      this._logger.warn(
        `Could not remove untracked storage object ${filePath} for org=${orgId}: ${(err as Error).message}`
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
        orgId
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
      throw new HttpException(
        (e as Error)?.message || 'File too large (max 512 MB)',
        413,
      );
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
    if (buffer.length > MAX_IMPORT_SIZE) {
      throw new HttpException('File too large (max 512 MB)', 413);
    }

    // Quota is checked once, against the bytes actually written — a converted
    // SVG→PNG can be much larger than the download.
    await this._storageService.assertWithinProviderQuota(
      adapter,
      orgId,
      buffer.length,
      configId
    );

    const path = await adapter.writeBuffer(buffer, contentType);

    const fileSize = buffer.length;

    return this._fileRepository.saveGeneratedMedia(orgId, {
      name: nameMatchingMime(data.name, contentType),
      path,
      type: mediaCategoryFromMime(contentType),
      folderId: ownedFolderId,
      fileSize,
      metadata: {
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
  }
}
