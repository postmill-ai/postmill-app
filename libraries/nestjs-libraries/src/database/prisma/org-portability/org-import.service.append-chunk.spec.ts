import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({
  set: vi.fn(),
  eval: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redis,
}));

import { OrgImportService } from './org-import.service';

const directories: string[] = [];
afterEach(() => {
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

describe('OrgImportService.appendChunk', () => {
  it('writes a maximum-size chunk without overflowing the call stack', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'postmill-import-chunk-'));
    directories.push(directory);
    const spoolPath = path.join(directory, 'upload.zip');
    writeFileSync(spoolPath, new Uint8Array());
    const updateProgress = vi.fn().mockResolvedValue(undefined);
    const portability = {
      isOwnerOrAdmin: vi.fn().mockResolvedValue(true),
      getOwnedJob: vi.fn().mockResolvedValue({
        id: 'job-1',
        kind: 'import',
        status: 'uploading',
        spoolPath,
      }),
    };
    redis.set.mockResolvedValue('OK');
    redis.eval.mockResolvedValue(1);
    const service = new OrgImportService(
      portability as any,
      { updateProgress } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const bytes = Buffer.alloc(8 * 1024 * 1024);

    await expect(
      service.appendChunk('org-1', 'owner-1', 'job-1', 0, bytes.toString('base64'))
    ).resolves.toEqual({ uploadedBytes: bytes.length });

    expect(statSync(spoolPath).size).toBe(bytes.length);
    expect(updateProgress).toHaveBeenCalledWith('job-1', { uploadedBytes: bytes.length });
    expect(redis.eval).toHaveBeenCalledOnce();
  });
});
