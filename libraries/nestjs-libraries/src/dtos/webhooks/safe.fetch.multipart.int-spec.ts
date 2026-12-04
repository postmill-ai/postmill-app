import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { Blob } from 'node:buffer';
import { FormData } from 'undici';
import { safeFetch } from './safe.fetch';

describe('safeFetch multipart transport', () => {
  const original = process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
  let server: Server;
  let origin: string;
  let raw = Buffer.alloc(0);
  let contentType = '';

  beforeEach(async () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '127.0.0.0/8';
    raw = Buffer.alloc(0);
    contentType = '';
    server = createServer((request, response) => {
      contentType = String(request.headers['content-type'] || '');
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        raw = Buffer.concat(chunks);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server port');
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.close();
    await once(server, 'close');
    if (original === undefined) delete process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
    else process.env.SSRF_ALLOWED_PRIVATE_CIDRS = original;
  });

  it('sends a complete standard FormData body with its closing boundary', async () => {
    const form = new FormData();
    form.append('metadata', JSON.stringify({ name: 'Transport check' }));
    form.append('file', new Blob([Buffer.from('exact-archive-bytes')], { type: 'application/zip' }), 'design.pdesign');

    const response = await safeFetch(`${origin}/templates`, {
      method: 'POST',
      body: form as any,
      allowLoopbackHttp: true,
    });

    expect(response.ok).toBe(true);
    const text = raw.toString('latin1');
    expect(text).toContain('name="metadata"');
    expect(text).toContain('Transport check');
    expect(text).toContain('exact-archive-bytes');
    const boundary = contentType.match(/boundary=([^;]+)/)?.[1];
    expect(boundary).toBeTruthy();
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });
});
