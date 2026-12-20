import { describe, expect, it } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { createBoundedS3RequestHandler } from './bounded-s3-request-handler';

async function listen(handler: http.RequestListener) {
  const server: Server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    server,
    port: (server.address() as AddressInfo).port,
  };
}

async function closeServer(server: Server) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function request(
  port: number,
  path: string,
  extra: Record<string, unknown> = {},
) {
  return {
    protocol: 'http:',
    hostname: '127.0.0.1',
    port,
    method: 'GET',
    path,
    headers: {},
    ...extra,
  } as any;
}

async function readAll(body: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('bounded S3 HTTP transport', () => {
  it('aborts a response body that stalls after fast headers', async () => {
    const { server, port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('first');
      // Keep the response open to simulate a stalled download.
    });
    const handler = createBoundedS3RequestHandler({
      connectionTimeout: 500,
      requestTimeout: 5_000,
      socketTimeout: 100,
    });
    try {
      const { response } = await handler.handle(request(port, '/stall-body'));

      await expect(readAll(response.body)).rejects.toMatchObject({
        name: 'TimeoutError',
      });
    } finally {
      handler.destroy();
      await closeServer(server);
    }
  });

  it('aborts a trickling response body once the overall request deadline passes', async () => {
    const { server, port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const interval = setInterval(() => {
        res.write('chunk');
      }, 30);
      res.on('close', () => clearInterval(interval));
    });
    const handler = createBoundedS3RequestHandler({
      connectionTimeout: 500,
      requestTimeout: 250,
      socketTimeout: 5_000,
    });
    try {
      const { response } = await handler.handle(request(port, '/trickle'));

      await expect(readAll(response.body)).rejects.toMatchObject({
        name: 'TimeoutError',
      });
    } finally {
      handler.destroy();
      await closeServer(server);
    }
  });

  it('aborts a stalled upload before response headers arrive', async () => {
    const { server, port } = await listen((req) => {
      req.on('data', () => {});
      // Never respond, as a stalled object store would.
    });
    const handler = createBoundedS3RequestHandler({
      connectionTimeout: 500,
      requestTimeout: 5_000,
      socketTimeout: 100,
    });
    const body = new Readable({
      read() {
        if (!(this as any)._sent) {
          (this as any)._sent = true;
          this.push('partial');
        }
      },
    });
    try {
      await expect(
        handler.handle(
          request(port, '/stall-upload', {
            method: 'PUT',
            headers: { 'content-length': '1000' },
            body,
          }),
        ),
      ).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      handler.destroy();
      await closeServer(server);
    }
  });
});
