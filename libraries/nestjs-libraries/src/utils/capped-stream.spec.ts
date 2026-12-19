import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'stream';
import { CappedStreamError, readResponseCapped } from './capped-stream';

// Build a minimal Response-like object whose body is an async-iterable stream
// of the given chunks, plus an arrayBuffer() fallback.
function makeRes(chunks: Buffer[]) {
  const all = Buffer.concat(chunks);
  return {
    body: Readable.from(chunks),
    arrayBuffer: async () =>
      all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength),
  };
}

describe('readResponseCapped', () => {
  it('returns the full buffer when under the cap', async () => {
    const res = makeRes([Buffer.from('hello '), Buffer.from('world')]);
    const buf = await readResponseCapped(res, 1000);
    expect(buf.toString()).toBe('hello world');
  });

  it('aborts before buffering the whole body when the cap is exceeded', async () => {
    // 5 chunks of 100 bytes = 500 total; cap at 250 → must throw after ~3 chunks,
    // never reading all 500 bytes into one buffer.
    const chunks = Array.from({ length: 5 }, () => Buffer.alloc(100, 1));
    const res = makeRes(chunks);
    await expect(readResponseCapped(res, 250, 'too big')).rejects.toThrow(
      'too big',
    );
  });

  it('cancels an async-iterable WHATWG stream without a locked-stream rejection', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(
      readResponseCapped(
        { body, arrayBuffer: async () => new ArrayBuffer(0) },
        250,
        'too big',
      ),
    ).rejects.toThrow('too big');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it('stops pulling chunks as soon as the cap is crossed and closes the stream', async () => {
    let pulled = 0;
    let closed = false;
    const body = {
      async *[Symbol.asyncIterator]() {
        try {
          for (let i = 0; i < 100; i++) {
            pulled += 1;
            yield Buffer.alloc(100, 1);
          }
        } finally {
          closed = true;
        }
      },
    };
    const arrayBuffer = vi.fn();
    await expect(
      readResponseCapped({ body, arrayBuffer }, 250, 'too big'),
    ).rejects.toThrow('too big');
    // 3 chunks × 100 bytes crosses the 250-byte cap; nothing more is pulled.
    expect(pulled).toBe(3);
    expect(closed).toBe(true);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('enforces the cap via arrayBuffer fallback when no stream body exists', async () => {
    const big = Buffer.alloc(500, 2);
    const res = {
      body: undefined,
      arrayBuffer: async () =>
        big.buffer.slice(big.byteOffset, big.byteOffset + big.byteLength),
    };
    await expect(readResponseCapped(res, 250, 'too big')).rejects.toThrow(
      'too big',
    );
  });

  it('throws a typed CappedStreamError so callers can distinguish the cap', async () => {
    const chunks = [Buffer.alloc(200, 1), Buffer.alloc(200, 2)];
    const res = makeRes(chunks);
    await expect(readResponseCapped(res, 250, 'too big')).rejects.toBeInstanceOf(
      CappedStreamError,
    );
  });

  it('propagates a stream failure unchanged (not as a cap error)', async () => {
    const makeFailingRes = () => ({
      body: Readable.from(
        (async function* () {
          yield Buffer.from('partial');
          throw new Error('terminated');
        })(),
      ),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await expect(readResponseCapped(makeFailingRes(), 1000)).rejects.toThrow(
      'terminated',
    );
    await expect(
      readResponseCapped(makeFailingRes(), 1000),
    ).rejects.not.toBeInstanceOf(CappedStreamError);
  });

  it('boundary: exactly at the cap succeeds', async () => {
    const res = makeRes([Buffer.alloc(100, 3)]);
    const buf = await readResponseCapped(res, 100);
    expect(buf.length).toBe(100);
  });
});
