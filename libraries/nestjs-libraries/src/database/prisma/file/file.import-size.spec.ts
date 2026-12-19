import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

vi.mock('@postmill-ai/nestjs-libraries/utils/capped-stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@postmill-ai/nestjs-libraries/utils/capped-stream')>();
  return {
    ...actual,
    readResponseCapped: (
      response: Parameters<typeof actual.readResponseCapped>[0],
      _maxBytes: number,
      reason?: string,
    ) => actual.readResponseCapped(response, 250, reason),
  };
});

import { FileService } from './file.service';

function makeService() {
  const writeBuffer = vi.fn().mockResolvedValue('/uploads/org-1/import.png');
  const saveGeneratedMedia = vi.fn();
  const assertQuota = vi.fn().mockResolvedValue(undefined);
  const fileRepo = {
    saveGeneratedMedia,
    getFolderById: vi.fn().mockResolvedValue(null),
  };
  const storage = {
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter: { writeBuffer },
      configId: null,
    }),
    assertWithinProviderQuota: assertQuota,
  };
  const service = new FileService(fileRepo as any, storage as any);
  return { service, writeBuffer, saveGeneratedMedia, assertQuota };
}

beforeEach(() => mockSafeFetch.mockReset());

describe('FileService.importFromUrl — download size limits', () => {
  it('returns 413 and cancels an over-limit chunked WHATWG body without storing it', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        cancelled = true;
      },
    });
    mockSafeFetch.mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    const { service, writeBuffer, saveGeneratedMedia, assertQuota } = makeService();

    const error = await service
      .importFromUrl('org-1', {
        url: 'https://cdn.example.com/chunked.png',
        name: 'chunked.png',
      })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(413);
    expect((error as HttpException).message).toBe('File too large (max 512 MB)');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
    expect(assertQuota).not.toHaveBeenCalled();
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(saveGeneratedMedia).not.toHaveBeenCalled();
  });
});
