import type { Readable } from 'stream';

export interface StorageFileEntry {
  key: string;
  name: string;
  size: number;
  mimeType: string;
  lastModified: Date;
}

export interface StorageUploadProvider {
  uploadSimple(path: string): Promise<string>;
  uploadFile(file: unknown): Promise<unknown>;
  removeFile(filePath: string): Promise<void>;
}

export interface StorageCapability extends StorageUploadProvider {
  readonly type: string;
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  listFiles(prefix?: string): Promise<StorageFileEntry[]>;
  getFileUrl(key: string): string;
  deleteFile(key: string): Promise<void>;
  getUsageBytes(): Promise<bigint | null>;
  writeBuffer(buffer: Buffer, contentType?: string): Promise<string>;
  writeFileStream(path: string, contentType?: string): Promise<string>;
  /** Adapter-resolved object identity (bucket key or disk path) for a path/URL or key. */
  resolveStorageObjectKey?(pathOrKey: string): string | undefined;
  readFile(pathOrKey: string): Promise<Buffer>;
  readFileStream(pathOrKey: string): Promise<Readable>;
}

type OptionalStorageMethodName = {
  [K in keyof StorageCapability]-?: StorageCapability extends Required<
    Pick<StorageCapability, K>
  >
    ? never
    : K;
}[keyof StorageCapability];

export type StorageMethodName = Exclude<
  keyof StorageCapability,
  'type' | OptionalStorageMethodName
>;

/**
 * The twelve methods every `StorageCapability` must implement.
 *
 * This is the single source of truth for storage conformance: package specs and
 * `kernel/src/__tests__/all-providers.conformance.spec.ts` both pass it as
 * `requiredMethods` instead of carrying their own copies. Keep it in sync with
 * `StorageCapability` — the compile-time guard below fails the build otherwise.
 */
export const STORAGE_REQUIRED_METHODS = [
  'uploadSimple',
  'uploadFile',
  'removeFile',
  'testConnection',
  'listFiles',
  'getFileUrl',
  'deleteFile',
  'getUsageBytes',
  'writeBuffer',
  'writeFileStream',
  'readFile',
  'readFileStream',
] as const satisfies readonly StorageMethodName[];

type AssertTrue<T extends true> = T;

/**
 * Compile-time exhaustiveness guard: every non-optional method on
 * `StorageCapability` must be listed in `STORAGE_REQUIRED_METHODS`. Adding a
 * method to the interface without adding it here is a type error.
 */
export type StorageRequiredMethodsAreExhaustive = AssertTrue<
  [Exclude<StorageMethodName, (typeof STORAGE_REQUIRED_METHODS)[number]>] extends [never]
    ? true
    : false
>;
