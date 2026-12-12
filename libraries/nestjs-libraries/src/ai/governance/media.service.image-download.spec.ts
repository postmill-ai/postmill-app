import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { IMAGE_SOURCE_MAX_BYTES } from '@postmill-ai/nestjs-libraries/media/image-source.limits';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: safeFetchMock,
}));

import { AiMediaService } from './media.service';

const CHUNK_SIZE = 1024 * 1024;
const MAGIC_GRAB_CAP = 25 * 1024 * 1024;

function bareService(): AiMediaService {
  return new AiMediaService(
    {} as never,
    {} as never,
    {} as never,
    { resolveMedia: () => undefined } as never,
    undefined as never,
  );
}

/**
 * A chunked response with no content-length. `produced` records how many bytes
 * the source was asked for, so a whole-body `arrayBuffer()` read fails the
 * assertion while a running-cap read stops one chunk past the limit.
 */
function chunkedResponse(cap: number) {
  let produced = 0;
  const chunk = Buffer.alloc(CHUNK_SIZE, 1);
  const body = (async function* () {
    for (;;) {
      produced += chunk.length;
      yield chunk;
      if (produced > cap + CHUNK_SIZE * 2) return;
    }
  })();
  const arrayBuffer = vi.fn();
  return {
    response: {
      ok: true,
      status: 200,
      headers: new Headers(),
      body,
      arrayBuffer,
    } as unknown as Response,
    arrayBuffer,
    bytesRead: () => produced,
  };
}

describe('AiMediaService image downloads', () => {
  beforeEach(() => {
    safeFetchMock.mockReset();
  });

  it('stops an oversized chunked AI image result at the cap', async () => {
    const service = bareService();
    const { response, arrayBuffer, bytesRead } = chunkedResponse(
      IMAGE_SOURCE_MAX_BYTES,
    );
    safeFetchMock.mockResolvedValueOnce(response);

    await expect(
      service.urlToBase64Image('https://cdn.example.test/chunked.png'),
    ).rejects.toThrow(/size limit/);

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(bytesRead()).toBeLessThanOrEqual(IMAGE_SOURCE_MAX_BYTES + CHUNK_SIZE);
  });

  it('returns an under-cap chunked AI image result as a data URL', async () => {
    const service = bareService();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    safeFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png; charset=binary' }),
      body: (async function* () {
        yield png;
      })(),
      arrayBuffer: vi.fn(),
    } as unknown as Response);

    await expect(
      service.urlToBase64Image('https://cdn.example.test/small.png'),
    ).resolves.toBe(`data:image/png;base64,${png.toString('base64')}`);
  });

  it('stops an oversized chunked Magic Grab image at the cap', async () => {
    const service = bareService();
    const { response, arrayBuffer, bytesRead } = chunkedResponse(MAGIC_GRAB_CAP);
    safeFetchMock.mockResolvedValueOnce(response);
    vi.spyOn(service as any, '_resolveEditImageUrl').mockResolvedValue(
      'https://cdn.example.test/chunked.png',
    );

    await expect(
      (service as any)._readMagicGrabBuffer(
        'https://cdn.example.test/chunked.png',
        'org-1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(bytesRead()).toBeLessThanOrEqual(MAGIC_GRAB_CAP + CHUNK_SIZE);
  });
});
