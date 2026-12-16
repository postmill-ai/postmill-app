/**
 * Kernel providerId for a storage provider type.
 *
 * `StorageProviderType` enum values are UPPER_SNAKE while kernel storage
 * provider ids are lower_snake (`BACKBLAZE_B2` → `backblaze_b2`,
 * `S3_COMPATIBLE` → `s3_compatible`). Keep the underscores — stripping them
 * makes multi-word types miss their catalog/registry entry.
 *
 * Single source of truth for both the backend resolution path
 * (`StorageService`) and the Settings → Storage UI.
 */
export function storageProviderTypeToKernelId(type: string): string {
  return type.toLowerCase();
}
