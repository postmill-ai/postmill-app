import {
  mkdirSync,
  unlink,
  writeFileSync,
  readdirSync,
  statSync,
  readFileSync,
  copyFileSync,
  createReadStream,
} from 'fs';
import { randomBytes } from 'crypto';
import type { Readable } from 'stream';
import path from 'path';
import { metadata as providerMetadata } from './metadata';
import {
  ProviderModule,
  ProviderRuntimeContext,
  SafeFetchPort,
  StorageCapability,
  StorageFileEntry,
  CredentialField,
  LoggerPort,
  parseDataUrl,
  fromBuffer,
  fromFile,
  detectTextDocument,
  storedArtifactFile,
  resolveStoredArtifactType,
  STORED_ARTIFACT_ALLOWED_MIME,
  UploadValidationError,
  readRemoteUploadBody,
} from '@postmill-ai/provider-kernel';

const TYPE = 'LOCAL';
const DISPLAY = 'Local Filesystem';
const CREDENTIAL_FIELDS: CredentialField[] = [];

const LOCAL_STORAGE_ALLOWED_MIME = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  // Keep in lockstep with UPLOAD_ALLOWED_MIME_TYPES (helpers/upload-limits.client):
  // the upload pipe accepts these, and this adapter re-sniffs — a mismatch
  // rejects the file at the storage layer after the pipe let it through.
  'video/webm',
  'audio/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
  'audio/x-m4a',
  'audio/aac',
  'audio/x-wav',
  'video/quicktime',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'font/ttf',
  'font/otf',
  'font/woff2',
]);

export class LocalStorage implements StorageCapability {
  readonly type = TYPE;

  constructor(
    private readonly _logger: LoggerPort,
    private uploadDirectory: string,
    private tenantId?: string,
    private _fetch?: SafeFetchPort,
  ) {}

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try {
      mkdirSync(this.uploadDirectory, { recursive: true });
      const testFile = path.join(this.uploadDirectory, '.test-write');
      writeFileSync(testFile, '');
      unlink(testFile, () => {});
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  }

  async listFiles(prefix?: string): Promise<StorageFileEntry[]> {
    const baseDir = this.tenantId
      ? path.join(this.uploadDirectory, this.tenantId)
      : this.uploadDirectory;
    const dir = prefix ? path.join(baseDir, prefix) : baseDir;
    const entries: StorageFileEntry[] = [];

    const walk = (dirPath: string, relativePrefix: string) => {
      let files: string[];
      try {
        files = readdirSync(dirPath);
      } catch {
        return;
      }

      for (const file of files) {
        const fullPath = path.join(dirPath, file);
        let stat: ReturnType<typeof statSync>;
        try {
          stat = statSync(fullPath);
        } catch {
          continue;
        }

        if (stat.isDirectory()) {
          walk(fullPath, path.join(relativePrefix, file));
        } else {
          entries.push({
            key: path.join(relativePrefix, file),
            name: file,
            size: stat.size,
            mimeType: '',
            lastModified: stat.mtime,
          });
        }
      }
    };

    walk(dir, prefix || '');
    return entries;
  }

  getFileUrl(key: string): string {
    return (
      (process.env.FRONTEND_URL || '') + '/uploads/' + key.replace(/^\//, '')
    );
  }

  // Resolve `relative` inside the tenant's upload directory and assert the
  // result stays within it. The public root is shared by every organization, so
  // confinement to `uploadDirectory/<tenantId>` — not just to the upload root —
  // is what stops a known object URL from another tenant being read or removed.
  private _safeJoin(relative: string): string {
    const root = this.tenantId
      ? path.resolve(this.uploadDirectory, this.tenantId)
      : path.resolve(this.uploadDirectory);
    let normalized = relative.replace(/^\/+/, '');
    if (this.tenantId) {
      const tenantPrefix = `${this.tenantId}/`;
      if (normalized === this.tenantId) {
        normalized = '';
      } else if (normalized.startsWith(tenantPrefix)) {
        normalized = normalized.slice(tenantPrefix.length);
      }
    }
    const resolved = path.resolve(root, normalized);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error('Invalid storage key: path traversal detected');
    }
    return resolved;
  }

  async deleteFile(key: string): Promise<void> {
    const filePath = this._safeJoin(key.replace(/^\//, ''));
    return new Promise((resolve, reject) => {
      unlink(filePath, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async getUsageBytes(): Promise<bigint | null> {
    try {
      let total = BigInt(0);
      const rootDir = this.tenantId
        ? path.join(this.uploadDirectory, this.tenantId)
        : this.uploadDirectory;
      const walk = (dirPath: string) => {
        let files: string[];
        try {
          files = readdirSync(dirPath);
        } catch {
          return;
        }
        for (const file of files) {
          const fullPath = path.join(dirPath, file);
          let stat: ReturnType<typeof statSync>;
          try {
            stat = statSync(fullPath);
          } catch {
            continue;
          }
          if (stat.isDirectory()) {
            walk(fullPath);
          } else {
            total += BigInt(stat.size);
          }
        }
      };
      walk(rootDir);
      return total;
    } catch {
      return null;
    }
  }

  async uploadSimple(path: string) {
    const dataUrl = path.startsWith('data:') ? parseDataUrl(path) : null;

    let body: Buffer;
    if (dataUrl) {
      body = dataUrl.buffer;
    } else {
      if (!this._fetch) throw new Error('No fetch implementation available');
      const loadImage = await this._fetch(path);
      body = await readRemoteUploadBody(loadImage);
    }

    const detected = await fromBuffer(body);
    if (!detected || !LOCAL_STORAGE_ALLOWED_MIME.has(detected.mime)) {
      throw new UploadValidationError('Unsupported file type.');
    }
    const findExtension = detected.ext;

    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');

    const tenantPart = this.tenantId ? `/${this.tenantId}` : '';
    const innerPath = `${tenantPart}/${year}/${month}/${day}`;
    const dir = `${this.uploadDirectory}${innerPath}`;
    mkdirSync(dir, { recursive: true });

    const randomName = randomBytes(16).toString('hex');

    const filePath = `${dir}/${randomName}.${findExtension}`;
    const publicPath = `${innerPath}/${randomName}.${findExtension}`;
    writeFileSync(filePath, body);

    return process.env.FRONTEND_URL + '/uploads' + publicPath;
  }

  async uploadFile(file: any): Promise<any> {
    try {
      let detected: { ext: string; mime: string } | undefined;
      let isBufferPath = true;

      if (file.buffer && Buffer.isBuffer(file.buffer)) {
        detected = await fromBuffer(file.buffer);
      } else if (file.path) {
        detected = (await fromFile(file.path)) as any;
        isBufferPath = false;
      } else {
        throw new UploadValidationError('Invalid file upload.');
      }
      detected ??= await detectTextDocument(file);

      if (!detected || !LOCAL_STORAGE_ALLOWED_MIME.has(detected.mime)) {
        throw new UploadValidationError('Unsupported file type.');
      }
      const safeExt = `.${detected.ext}`;
      const safeMime = detected.mime;

      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');

      const tenantPart = this.tenantId ? `/${this.tenantId}` : '';
      const innerPath = `${tenantPart}/${year}/${month}/${day}`;
      const dir = `${this.uploadDirectory}${innerPath}`;
      mkdirSync(dir, { recursive: true });

      const randomName = randomBytes(16).toString('hex');

      const filePath = `${dir}/${randomName}${safeExt}`;
      const publicPath = `${innerPath}/${randomName}${safeExt}`;

      if (isBufferPath) {
        writeFileSync(filePath, file.buffer);
      } else {
        copyFileSync(file.path!, filePath);
      }

      return {
        filename: `${randomName}${safeExt}`,
        path: process.env.FRONTEND_URL + '/uploads' + publicPath,
        mimetype: safeMime,
        originalname: `${randomName}${safeExt}`,
      };
    } catch (err) {
      this._logger.warn(`Local storage upload failed: ${(err as Error).message}`);
      throw err;
    }
  }

  private _localKey(pathOrKey: string): string {
    let targetPath = pathOrKey;
    if (/^[\s\u0000-\u0020]*https?:\/\//i.test(pathOrKey)) {
      try {
        // Mirror platform-S3/WHATWG URL parsing: trims surrounding C0/space,
        // treats backslashes as separators, and collapses dot segments.
        const parsed = new URL(pathOrKey);
        targetPath = `${parsed.origin}${parsed.pathname}`;
      } catch {
        // Malformed URL: keep the original path for the checks below.
      }
    }
    let isPublicPath = false;
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    const platformPublicUrl = (process.env.S3_PUBLIC_URL || '').replace(/\/+$/, '');
    if (platformPublicUrl && targetPath.startsWith(platformPublicUrl + '/')) {
      targetPath = targetPath.slice((platformPublicUrl + '/').length);
      isPublicPath = true;
    } else if (frontendUrl && targetPath.startsWith(frontendUrl + '/uploads/')) {
      targetPath = targetPath.slice((frontendUrl + '/uploads/').length);
      isPublicPath = true;
    } else if (targetPath.startsWith('/uploads/')) {
      targetPath = targetPath.slice('/uploads/'.length);
      isPublicPath = true;
    }
    const key = decodeURIComponent(targetPath.split('?')[0].split('#')[0]);
    // A public object URL always carries its owning tenant's directory. Treat
    // any other tenant's key as foreign instead of silently mapping it into the
    // caller's own directory (and then reporting a confusing ENOENT).
    if (isPublicPath && this.tenantId) {
      const clean = key.replace(/^\/+/, '');
      if (clean !== this.tenantId && !clean.startsWith(`${this.tenantId}/`)) {
        throw new Error('Storage object does not belong to this organization');
      }
    }
    return key;
  }

  resolveStorageObjectKey(pathOrKey: string): string | undefined {
    try {
      return this._safeJoin(this._localKey(pathOrKey));
    } catch {
      return undefined;
    }
  }

  async removeFile(filePath: string): Promise<void> {
    const targetPath = this._safeJoin(this._localKey(filePath));
    return new Promise((resolve, reject) => {
      unlink(targetPath, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async readFile(pathOrKey: string): Promise<Buffer> {
    return readFileSync(this._safeJoin(this._localKey(pathOrKey)));
  }

  async readFileStream(pathOrKey: string): Promise<Readable> {
    return createReadStream(this._safeJoin(this._localKey(pathOrKey)));
  }

  async writeBuffer(buffer: Buffer, contentType?: string): Promise<string> {
    const { mime, ext } = await resolveStoredArtifactType(buffer, contentType);
    // Same stored-artifact invariant as the other storage adapters: never
    // persist an active/unrecognized type (e.g. XML/XHTML) under /uploads.
    if (!STORED_ARTIFACT_ALLOWED_MIME.has(mime)) {
      throw new UploadValidationError(`Unsupported stored artifact type: ${mime}`);
    }

    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');

    const tenantPart = this.tenantId ? `/${this.tenantId}` : '';
    const innerPath = `${tenantPart}/${year}/${month}/${day}`;
    const dir = `${this.uploadDirectory}${innerPath}`;
    mkdirSync(dir, { recursive: true });

    const randomName = randomBytes(16).toString('hex');
    const filePath = `${dir}/${randomName}.${ext}`;
    writeFileSync(filePath, buffer);

    const publicPath = `${innerPath}/${randomName}.${ext}`;
    return (process.env.FRONTEND_URL || '') + '/uploads' + publicPath;
  }

  async writeFileStream(sourcePath: string, contentType?: string): Promise<string> {
    const { ext } = await storedArtifactFile(sourcePath, contentType);
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const tenantPart = this.tenantId ? `/${this.tenantId}` : '';
    const innerPath = `${tenantPart}/${year}/${month}/${day}`;
    const dir = `${this.uploadDirectory}${innerPath}`;
    mkdirSync(dir, { recursive: true });
    const randomName = randomBytes(16).toString('hex');
    copyFileSync(sourcePath, `${dir}/${randomName}.${ext}`);
    return (process.env.FRONTEND_URL || '') + `/uploads${innerPath}/${randomName}.${ext}`;
  }
}

class LocalStorageCapability implements StorageCapability {
  readonly type = TYPE;
  private adapter?: LocalStorage;

  constructor(private ctx: ProviderRuntimeContext) {}

  private get a(): LocalStorage {
    if (!this.adapter) {
      this.adapter = new LocalStorage(
        this.ctx.logger,
        process.env.UPLOAD_DIRECTORY || './uploads',
        this.ctx.orgId,
        this.ctx.fetch,
      );
    }
    return this.adapter;
  }

  uploadSimple(path: string) {
    return this.a.uploadSimple(path);
  }
  uploadFile(file: unknown) {
    return this.a.uploadFile(file);
  }
  removeFile(filePath: string) {
    return this.a.removeFile(filePath);
  }
  testConnection() {
    return this.a.testConnection();
  }
  listFiles(prefix?: string) {
    return this.a.listFiles(prefix);
  }
  getFileUrl(key: string) {
    return this.a.getFileUrl(key);
  }
  deleteFile(key: string) {
    return this.a.deleteFile(key);
  }
  getUsageBytes() {
    return this.a.getUsageBytes();
  }
  writeBuffer(buffer: Buffer, contentType?: string) {
    return this.a.writeBuffer(buffer, contentType);
  }
  writeFileStream(path: string, contentType?: string) {
    return this.a.writeFileStream(path, contentType);
  }
  readFile(pathOrKey: string) {
    return this.a.readFile(pathOrKey);
  }
  readFileStream(pathOrKey: string) {
    return this.a.readFileStream(pathOrKey);
  }
  resolveStorageObjectKey(pathOrKey: string) {
    return this.a.resolveStorageObjectKey(pathOrKey);
  }
}

export const localStorageModule: ProviderModule<
  Record<string, never>,
  StorageCapability
> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'storage',
    providerId: TYPE.toLowerCase(),
    version: 'v1',
    displayName: DISPLAY,
    status: 'active',
    credentialFields: CREDENTIAL_FIELDS,
    capabilities: {},
  },
  create: (ctx) => new LocalStorageCapability(ctx),
};
