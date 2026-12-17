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
  endpoint: null,
};

const local = {
  id: 'local-1',
  organizationId: 'org-1',
  type: StorageProviderType.LOCAL,
  publicUrl: null,
  bucket: null,
  region: null,
  endpoint: null,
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
      endpoint: null,
    };
    const resolve = createStorageProvenanceResolver([s3], { provider: 'local' }, frontend);

    expect(resolve('org-1', 'https://bucket.s3.us-east-1.amazonaws.com/key.png')).toBe('s3-1');
  });
});

describe('createStorageProvenanceResolver — custom-endpoint S3 path-style fixtures (KAN-2310)', () => {
  const s3CompatibleMinio = {
    id: 'byo-1',
    organizationId: 'org-1',
    type: StorageProviderType.S3_COMPATIBLE,
    publicUrl: null,
    bucket: 'media',
    region: 'us-east-1',
    endpoint: 'https://minio.example.com',
  };

  it('resolves an S3-compatible path-style URL to the custom-endpoint config', () => {
    const resolve = createStorageProvenanceResolver(
      [s3CompatibleMinio],
      { provider: 'local' },
      frontend,
    );

    expect(
      resolve('org-1', 'https://minio.example.com/media/org-1/video.mp4'),
    ).toBe('byo-1');
  });

  it('encodes the bucket segment and tolerates a trailing slash on the endpoint', () => {
    const config = {
      ...s3CompatibleMinio,
      bucket: 'org media',
      endpoint: 'https://minio.example.com/',
    };
    const resolve = createStorageProvenanceResolver(
      [config],
      { provider: 'local' },
      frontend,
    );

    expect(
      resolve('org-1', 'https://minio.example.com/org%20media/org-1/video.mp4'),
    ).toBe('byo-1');
    expect(
      resolve('org-1', 'https://minio.example.com/org media/org-1/video.mp4'),
    ).toBeUndefined();
  });

  it('prefers a custom endpoint path-style prefix over native AWS virtual hosting', () => {
    const s3CustomEndpoint = {
      id: 's3-custom',
      organizationId: 'org-1',
      type: StorageProviderType.S3,
      publicUrl: null,
      bucket: 'bucket',
      region: 'us-east-1',
      endpoint: 'https://s3.custom.example.com',
    };
    const resolve = createStorageProvenanceResolver(
      [s3CustomEndpoint],
      { provider: 'local' },
      frontend,
    );

    expect(
      resolve('org-1', 'https://s3.custom.example.com/bucket/key.png'),
    ).toBe('s3-custom');
    expect(
      resolve('org-1', 'https://bucket.s3.us-east-1.amazonaws.com/key.png'),
    ).toBeUndefined();
  });

  it.each([
    [
      'Backblaze B2',
      StorageProviderType.BACKBLAZE_B2,
      'https://s3.us-west-004.backblazeb2.com',
    ],
    [
      'DigitalOcean Spaces',
      StorageProviderType.DIGITALOCEAN_SPACES,
      'https://nyc3.digitaloceanspaces.com',
    ],
    [
      'Wasabi',
      StorageProviderType.WASABI,
      'https://s3.us-east-1.wasabisys.com',
    ],
    [
      'Storj',
      StorageProviderType.STORJ,
      'https://gateway.storjshare.io',
    ],
  ])(
    'resolves a moved file from a %s custom endpoint with no publicUrl',
    (_name, type, endpoint) => {
      const config = {
        id: 's3-family-1',
        organizationId: 'org-1',
        type,
        publicUrl: null,
        bucket: 'byo-bucket',
        region: 'us-east-1',
        endpoint,
      };
      const resolve = createStorageProvenanceResolver(
        [config],
        { provider: 'local' },
        frontend,
      );

      expect(
        resolve('org-1', `${endpoint}/byo-bucket/2026/12/moved.png`),
      ).toBe('s3-family-1');
    },
  );

  it('does not invent a custom-endpoint prefix for R2, whose adapter returns publicUrl or root-relative keys', () => {
    const r2PathLess = {
      id: 'r2-no-public',
      organizationId: 'org-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      publicUrl: null,
      bucket: 'byo-bucket',
      region: 'auto',
      endpoint: 'https://account.r2.cloudflarestorage.com',
    };
    const resolve = createStorageProvenanceResolver(
      [r2PathLess],
      { provider: 'local' },
      frontend,
    );

    expect(
      resolve(
        'org-1',
        'https://account.r2.cloudflarestorage.com/byo-bucket/key.png',
      ),
    ).toBeUndefined();
  });
});
