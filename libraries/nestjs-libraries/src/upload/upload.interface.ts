import { StorageProviderType } from '@prisma/client';
import type {} from 'multer';
import type { Readable } from 'stream';

export interface StorageFileEntry {
  key: string;
  name: string;
  size: number;
  mimeType: string;
  lastModified: Date;
}

export interface IUploadProvider {
  uploadSimple(path: string): Promise<string>;
  uploadFile(file: Express.Multer.File): Promise<any>;
  removeFile(filePath: string): Promise<void>;
}

export interface IStorageAdapter extends IUploadProvider {
  readonly type: StorageProviderType;
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  listFiles(prefix?: string): Promise<StorageFileEntry[]>;
  getFileUrl(key: string): string;
  deleteFile(key: string): Promise<void>;
  getUsageBytes(): Promise<bigint | null>;
  writeBuffer(buffer: Buffer, contentType?: string): Promise<string>;
  writeFileStream(path: string, contentType?: string): Promise<string>;
  /**
   * Resolve the adapter's object identity (bucket key or disk path) for a
   * public storage path/URL or key. Optional so lightweight test doubles keep
   * working; refusal cleanup uses it to avoid deleting tracked bytes under a
   * different URL alias of the same object.
   */
  resolveStorageObjectKey?(pathOrKey: string): string | undefined;
  // Read raw bytes for a stored object by its public path/URL or key. Used by
  // cross-provider migration so source bytes are read through the owning adapter
  // (disk read for local, GetObject for S3-family) rather than via safeFetch.
  readFile(pathOrKey: string): Promise<Buffer>;
  readFileStream(pathOrKey: string): Promise<Readable>;
}
