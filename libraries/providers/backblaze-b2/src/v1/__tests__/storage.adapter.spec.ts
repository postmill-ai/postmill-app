import { beforeEach, describe, expect, it, vi } from 'vitest';

const s3ClientConfigs: any[] = [];
const send = vi.fn().mockResolvedValue({});

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = send;
    constructor(public config: any) {
      s3ClientConfigs.push(config);
    }
  },
  PutObjectCommand: class {
    constructor(public config: any) {}
  },
  GetObjectCommand: class {
    constructor(public config: any) {}
  },
  DeleteObjectCommand: class {
    constructor(public config: any) {}
  },
  ListObjectsV2Command: class {
    constructor(public config: any) {}
  },
  HeadBucketCommand: class {
    constructor(public config: any) {}
  },
}));

import { backblazeb2StorageModule } from '../storage.adapter';

const runtime = (credentials: Record<string, string>, region = 'us-west-004') =>
  ({
    credentials,
    extras: { bucket: 'my-bucket', region },
    fetch: async () => new Response(),
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  }) as any;

describe('Backblaze B2 storage module credential contract', () => {
  beforeEach(() => {
    s3ClientConfigs.length = 0;
    send.mockClear();
  });

  it('authenticates the S3 client with the declared keyId/applicationKey fields', async () => {
    const capability: any = backblazeb2StorageModule.create(
      runtime({ keyId: 'b2-key-id', applicationKey: 'b2-application-key' }),
    );

    await capability.testConnection();

    expect(s3ClientConfigs[0].credentials).toEqual({
      accessKeyId: 'b2-key-id',
      secretAccessKey: 'b2-application-key',
    });
    expect(s3ClientConfigs[0].endpoint).toBe(
      'https://s3.us-west-004.backblazeb2.com',
    );
    expect(s3ClientConfigs[0].forcePathStyle).toBe(true);
  });

  it('rejects generic S3 key names so only the B2 contract is accepted', () => {
    const capability: any = backblazeb2StorageModule.create(
      runtime({ accessKeyId: 'wrong-key', secretAccessKey: 'wrong-secret' }),
    );

    expect(() => capability.testConnection()).toThrow(
      'Missing or invalid credential "Key ID" (keyId)',
    );
  });

  it('exposes B2 credential fields in the manifest', () => {
    expect(backblazeb2StorageModule.manifest.credentialFields).toEqual([
      { key: 'keyId', label: 'Key ID', type: 'password', required: true },
      {
        key: 'applicationKey',
        label: 'Application Key',
        type: 'password',
        required: true,
      },
    ]);
  });
});
