import { describe, it, expect } from 'vitest';
import {
  DEFAULT_REMOTE_UPLOAD_MAX_BYTES,
  readRemoteUploadBody,
} from './storage-helpers';
import { UploadValidationError } from '../errors';

function streamResponse(chunks: Buffer[], declared?: number): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[i++]);
    },
  });
  return new Response(body, {
    headers: declared != null ? { 'content-length': String(declared) } : {},
  });
}

describe('readRemoteUploadBody', () => {
  it('returns the whole body when it is under the cap', async () => {
    const body = await readRemoteUploadBody(
      streamResponse([Buffer.from('hello '), Buffer.from('world')]),
      1000,
    );
    expect(body.toString()).toBe('hello world');
  });

  it('stops reading and rejects once a chunked body passes the cap', async () => {
    // 5 x 100 bytes with no Content-Length; a cap of 250 must stop after ~3
    // chunks instead of buffering all 500 bytes.
    const chunks = Array.from({ length: 5 }, () => Buffer.alloc(100, 1));
    await expect(readRemoteUploadBody(streamResponse(chunks), 250)).rejects.toBeInstanceOf(
      UploadValidationError,
    );
  });

  it('rejects a declared oversized Content-Length before reading the body', async () => {
    let bodyAccessed = false;
    const response = {
      headers: {
        get: (name: string) => (name === 'content-length' ? '10000' : null),
      },
      get body() {
        bodyAccessed = true;
        return undefined;
      },
      arrayBuffer: async () => {
        throw new Error('body must not be read');
      },
    } as unknown as Response;

    await expect(readRemoteUploadBody(response, 1000)).rejects.toBeInstanceOf(
      UploadValidationError,
    );
    expect(bodyAccessed).toBe(false);
  });

  it('accepts a body exactly at the cap', async () => {
    const body = await readRemoteUploadBody(streamResponse([Buffer.alloc(100, 3)]), 100);
    expect(body.length).toBe(100);
  });

  it('uses the 20 MB default cap', async () => {
    expect(DEFAULT_REMOTE_UPLOAD_MAX_BYTES).toBe(20 * 1024 * 1024);
    await expect(
      readRemoteUploadBody(streamResponse([Buffer.from('x')], DEFAULT_REMOTE_UPLOAD_MAX_BYTES + 1)),
    ).rejects.toBeInstanceOf(UploadValidationError);
  });
});
