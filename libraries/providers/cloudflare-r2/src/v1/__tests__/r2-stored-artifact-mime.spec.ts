import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { LoggerPort, ProviderRuntimeContext, SafeFetchPort } from '@postmill-ai/provider-kernel';
import { cloudflarer2StorageModule } from '../storage.adapter';

const logger: LoggerPort = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

const makeCtx = (): ProviderRuntimeContext => ({
  credentials: { accessKeyId: 'akid', secretAccessKey: 'secret' },
  encryption: { encrypt: (v) => v, decrypt: (v) => v },
  fetch: vi.fn() as unknown as SafeFetchPort,
  logger,
  telemetry: { recordCall: vi.fn() },
  extras: {
    bucket: 'media-bucket',
    endpoint: 'https://account-id.r2.cloudflarestorage.com',
    publicUrl: 'https://cdn.example.com',
  },
});

describe('R2 stored-artifact MIME invariant', () => {
  const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);

  afterEach(() => {
    expect(send).not.toHaveBeenCalled();
    send.mockClear();
  });

  it('rejects active HTML declared by the caller before uploading', async () => {
    const cap = cloudflarer2StorageModule.create(makeCtx());
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    await expect(cap.writeBuffer(html, 'text/html')).rejects.toThrow(
      'Unsupported stored artifact type: text/html',
    );
  });

  it('rejects unsniffable bytes with no safe declared type', async () => {
    const cap = cloudflarer2StorageModule.create(makeCtx());
    const bytes = Buffer.from([0x00, 0xff, 0x13, 0x37, 0x00, 0x42]);

    await expect(cap.writeBuffer(bytes)).rejects.toThrow(
      'Unsupported stored artifact type: application/octet-stream',
    );
  });
});
