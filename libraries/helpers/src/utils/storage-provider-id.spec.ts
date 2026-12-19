import { describe, expect, it } from 'vitest';
import { storageProviderTypeToKernelId } from './storage-provider-id';

describe('storageProviderTypeToKernelId', () => {
  it('keeps underscores so multi-word types match their kernel provider id', () => {
    expect(storageProviderTypeToKernelId('BACKBLAZE_B2')).toBe('backblaze_b2');
    expect(storageProviderTypeToKernelId('IDRIVE_E2')).toBe('idrive_e2');
    expect(storageProviderTypeToKernelId('DIGITALOCEAN_SPACES')).toBe('digitalocean_spaces');
    expect(storageProviderTypeToKernelId('S3_COMPATIBLE')).toBe('s3_compatible');
    expect(storageProviderTypeToKernelId('CLOUDFLARE_R2')).toBe('cloudflare_r2');
  });

  it('lowercases single-word types', () => {
    expect(storageProviderTypeToKernelId('LOCAL')).toBe('local');
    expect(storageProviderTypeToKernelId('S3')).toBe('s3');
    expect(storageProviderTypeToKernelId('HETZNER')).toBe('hetzner');
  });
});
