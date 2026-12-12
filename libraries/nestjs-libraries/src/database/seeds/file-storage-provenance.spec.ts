import { describe, it, expect } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import { createStorageProvenanceResolver } from './file-storage-provenance';

const frontend = 'https://app.example.com';

const r2 = {
  id: 'r2-1',
  organizationId: 'org-1',
  type: StorageProviderType.CLOUDFLARE_R2,
  publicUrl: 'https://cdn.r2.example.com',
  bucket: 'byo-bucket',
  region: 'auto',
};

const local = {
  id: 'local-1',
  organizationId: 'org-1',
  type: StorageProviderType.LOCAL,
  publicUrl: null,
  bucket: null,
  region: null,
};

describe('createStorageProvenanceResolver — KAN-1171 migration fixtures', () => {
  it('case A: platform-generated file moved into a BYO folder resolves to the BYO backend', () => {
    const resolve = createStorageProvenanceResolver([r2, local], { provider: 'local' }, frontend);

    // metadata.storageProviderId was JSON-null (platform) at generation, but the
    // path was rewritten to the R2 public URL when the file moved.
    expect(resolve('org-1', 'https://cdn.r2.example.com/2026/12/key.png')).toBe('r2-1');
  });

  it('case B: BYO-generated file moved to the Files root resolves to platform storage', () => {
    const resolve = createStorageProvenanceResolver([r2, local], { provider: 'local' }, frontend);

    // metadata.storageProviderId still says r2-1, but the path is now platform.
    expect(resolve('org-1', 'https://app.example.com/uploads/org-1/key.png')).toBeNull();
  });

  it('maps a LOCAL config to null when local disk is the platform base', () => {
    const resolve = createStorageProvenanceResolver([r2, local], { provider: 'local' }, frontend);

    expect(resolve('org-1', 'https://app.example.com/uploads/org-1/key.png')).toBeNull();
    expect(resolve('org-1', '/uploads/org-1/key.png')).toBeNull();
  });

  it('keeps legacy /uploads URLs on platform storage when the platform base is S3', () => {
    const resolve = createStorageProvenanceResolver(
      [r2, local],
      { provider: 's3', publicUrl: 'https://platform-bucket.example.com' },
      frontend,
    );

    // The local-to-S3 cutover leaves old `/uploads` keys readable through the
    // platform adapter's legacy URL; the org's LOCAL row is a distinct backend.
    expect(resolve('org-1', 'https://app.example.com/uploads/org-1/key.png')).toBeNull();
    expect(resolve('org-1', '/uploads/org-1/key.png')).toBeNull();
    expect(resolve('org-1', 'https://platform-bucket.example.com/key.png')).toBeNull();
    expect(resolve('org-1', 'https://cdn.r2.example.com/key.png')).toBe('r2-1');
  });

  it('leaves an unmatched path for the caller to keep the folder-derived value', () => {
    const resolve = createStorageProvenanceResolver([r2, local], { provider: 'local' }, frontend);

    expect(resolve('org-1', 'https://unknown.example.com/key.png')).toBeUndefined();
    expect(resolve('org-2', 'https://cdn.r2.example.com/key.png')).toBeUndefined();
  });

  it('falls back to the platform prefix for an org with no storage rows', () => {
    const resolve = createStorageProvenanceResolver([r2], { provider: 'local' }, frontend);

    expect(resolve('org-2', 'https://app.example.com/uploads/org-2/key.png')).toBeNull();
  });

  it('uses the default S3 virtual-host URL when a config has no public URL', () => {
    const s3 = {
      id: 's3-1',
      organizationId: 'org-1',
      type: StorageProviderType.S3,
      publicUrl: null,
      bucket: 'bucket',
      region: 'us-east-1',
    };
    const resolve = createStorageProvenanceResolver([s3], { provider: 'local' }, frontend);

    expect(resolve('org-1', 'https://bucket.s3.us-east-1.amazonaws.com/key.png')).toBe('s3-1');
  });
});
