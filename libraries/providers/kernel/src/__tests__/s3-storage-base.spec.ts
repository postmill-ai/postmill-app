import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, ReadStream } from 'fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

const s3ClientMock = {
  send: vi.fn(),
};

// Records each S3Client constructor config so tests can assert client options
// (e.g. forcePathStyle) without a live S3 service.
const s3ClientConfigs: any[] = [];

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = s3ClientMock.send;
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

import {
  PlatformS3StorageBase,
  S3StorageBase,
  SsrfSafeS3HttpHandler,
  makeS3StorageModule,
  resolveS3StorageEndpoint,
  resolveS3StorageRegion,
  storedArtifactFile,
} from '../domains/storage-helpers';
import type { SafeFetchPort, LoggerPort } from '../ports';

const fetchStub: SafeFetchPort = async () => new Response();
const logger: LoggerPort = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

describe('S3StorageBase', () => {
  const creds = { accessKeyId: 'key', secretAccessKey: 'secret' };

  const make = (
    region = 'us-east-1',
    bucket = 'bucket',
    endpoint?: string,
    publicUrl?: string,
    ssrfSafeLookup?: any,
  ) =>
    new S3StorageBase(
      logger,
      fetchStub,
      'S3',
      region,
      creds,
      bucket,
      endpoint,
      publicUrl,
      ssrfSafeLookup,
    );

  const safeLookup = ((hostname: string, _options: any, callback: any) => {
    if (hostname === '127.0.0.1') return callback(new Error('Blocked IP'), '', 0);
    callback(null, '93.184.215.14', 4);
  }) as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('readFile', () => {
    it('fetches an object from S3 and returns the buffer', async () => {
      const buffer = Buffer.from('image data');
      s3ClientMock.send.mockResolvedValue({
        Body: {
          transformToByteArray: async () => buffer,
        },
      });

      const adapter = make('us-east-1', 'my-bucket');
      const result = await adapter.readFile('path/to/file.png');

      expect(s3ClientMock.send).toHaveBeenCalled();
      expect(result).toEqual(buffer);
    });

    it('extracts the object key from a full path', async () => {
      s3ClientMock.send.mockResolvedValue({
        Body: { transformToByteArray: async () => Buffer.from('') },
      });

      const adapter = make();
      await adapter.readFile('uploads/2026/01/15/abc.png');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.Key).toBe('abc.png');
    });

    it('throws on invalid key extraction', async () => {
      const adapter = make();
      await expect(adapter.readFile('/')).rejects.toThrow('Invalid object key');
    });

    it('returns the S3 body stream without transforming it to a buffer', async () => {
      const body = Readable.from([Buffer.from('video-data')]);
      s3ClientMock.send.mockResolvedValue({ Body: body });
      const adapter = make();

      const result = await adapter.readFileStream('uploads/2026/01/15/abc.mp4');

      expect(result).toBe(body);
      expect(s3ClientMock.send.mock.calls[0][0].config.Key).toBe('abc.mp4');
    });
  });

  describe('type', () => {
    it('returns the provider type it was constructed with', () => {
      const adapter = make();
      expect(adapter.type).toBe('S3');
    });
  });

  describe('writeBuffer (§6.2 stored-artifact allowlist)', () => {
    it('rejects a disallowed content-type (text/html) so a provider cannot land executable HTML', async () => {
      const adapter = make();
      await expect(
        adapter.writeBuffer(Buffer.from('<html><script>alert(1)</script></html>'), 'text/html'),
      ).rejects.toThrow('Unsupported stored artifact type');
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });

    it('allows a text/plain transcript sidecar and stores it with a .txt key', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

      const url = await adapter.writeBuffer(Buffer.from('hello world transcript'), 'text/plain');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('text/plain');
      expect(cmd.config.Key).toMatch(/\.txt$/);
      expect(url).toContain('https://cdn.example.com/');
    });

    it('allows a PDF upload copied into a BYO folder', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');
      const body = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');

      const url = await adapter.writeBuffer(body, 'application/pdf');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('application/pdf');
      expect(cmd.config.Key).toMatch(/\.pdf$/);
      expect(url).toContain('https://cdn.example.com/');
    });

    it('allows text documents with no magic bytes when the declared type is allowed', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

      await adapter.writeBuffer(Buffer.from('name,value\nalpha,1\n'), 'text/csv');
      await adapter.writeBuffer(Buffer.from('# Title\n\nBody'), 'text/markdown');
      await adapter.writeBuffer(Buffer.from('name\tvalue\nalpha\t1\n'), 'text/tab-separated-values');

      const keys = s3ClientMock.send.mock.calls.map(([cmd]) => cmd.config);
      expect(keys.map((cmd) => cmd.ContentType)).toEqual([
        'text/csv',
        'text/markdown',
        'text/tab-separated-values',
      ]);
      expect(keys[0].Key).toMatch(/\.csv$/);
      expect(keys[1].Key).toMatch(/\.md$/);
      expect(keys[2].Key).toMatch(/\.tsv$/);
    });

    it('rejects an active SVG type even when declared', async () => {
      const adapter = make();
      await expect(
        adapter.writeBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml'),
      ).rejects.toThrow('Unsupported stored artifact type');
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });

    it('allows an uploaded M4A detected from its magic bytes', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');
      const body = Buffer.concat([
        Buffer.from([0, 0, 0, 0x20]),
        Buffer.from('ftypM4A '),
        Buffer.from([0, 0, 0, 0]),
        Buffer.from('M4A mp42isom'),
        Buffer.alloc(32),
      ]);

      await adapter.writeBuffer(body);

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('audio/x-m4a');
      expect(cmd.config.Key).toMatch(/\.m4a$/);
    });

    it('allows an uploaded ADTS AAC detected from its magic bytes', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');
      const body = Buffer.from([
        0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);

      await adapter.writeBuffer(body);

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('audio/aac');
      expect(cmd.config.Key).toMatch(/\.aac$/);
    });

    it('keeps a .wav extension for a declared audio/x-wav without magic bytes', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

      await adapter.writeBuffer(Buffer.from('not-a-real-wav'), 'audio/x-wav');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('audio/x-wav');
      expect(cmd.config.Key).toMatch(/\.wav$/);
    });

    it('returns an endpoint-derived URL when publicUrl is blank', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make(
        'nyc3',
        'my-bucket',
        'https://nyc3.digitaloceanspaces.com',
      );

      const url = await adapter.writeBuffer(Buffer.from('hello world transcript'), 'text/plain');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(url).toBe(
        `https://nyc3.digitaloceanspaces.com/my-bucket/${cmd.config.Key}`,
      );
      expect(url).not.toContain('amazonaws.com');
    });

    it.each([
      ['text/markdown', 'md', '# Title\n\nBody\n'],
      ['text/csv', 'csv', 'name,value\none,1\n'],
      ['text/tab-separated-values', 'tsv', 'name\tvalue\none\t1\n'],
      ['application/json', 'json', '{"ok":true}\n'],
    ])(
      'allows an uploaded %s document and keeps its extension',
      async (mime, ext, body) => {
        s3ClientMock.send.mockResolvedValue({});
        const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

        await adapter.writeBuffer(Buffer.from(body), mime);

        const cmd = s3ClientMock.send.mock.calls[0][0];
        expect(cmd.config.ContentType).toBe(mime);
        expect(cmd.config.Key).toMatch(new RegExp(`\\.${ext}$`));
      },
    );

    it('allows an uploaded PDF detected from its magic bytes', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

      await adapter.writeBuffer(
        Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
      );

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('application/pdf');
      expect(cmd.config.Key).toMatch(/\.pdf$/);
    });

    it('ignores a category such as document instead of rejecting the text payload', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

      await adapter.writeBuffer(Buffer.from('# Title\n'), 'document');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('text/plain');
      expect(cmd.config.Key).toMatch(/\.txt$/);
    });
  });

  describe('storedArtifactFile', () => {
    it('recovers a markdown MIME from the filename when there is no magic type', async () => {
      const dir = mkdtempSync(join(tmpdir(), 's3-artifact-md-'));
      try {
        const source = join(dir, 'notes.md');
        writeFileSync(source, '# Title\n\nBody\n');

        const artifact = await storedArtifactFile(source);

        expect(artifact.mime).toBe('text/markdown');
        expect(artifact.ext).toBe('md');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('writeFileStream', () => {
    it('streams a JSON artifact with its declared content length', async () => {
      const dir = mkdtempSync(join(tmpdir(), 's3-artifact-stream-'));
      try {
        const source = join(dir, 'results.json');
        writeFileSync(source, '{"ok":true}');
        s3ClientMock.send.mockResolvedValue({});
        const adapter = make('us-east-1', 'my-bucket', undefined, 'https://cdn.example.com');

        const url = await adapter.writeFileStream(source, 'application/json');

        const cmd = s3ClientMock.send.mock.calls[0][0];
        expect(cmd.config.ContentType).toBe('application/json');
        expect(cmd.config.ContentLength).toBe(11);
        expect(cmd.config.Key).toMatch(/\.json$/);
        expect(cmd.config.Body).toBeInstanceOf(ReadStream);
        expect(url).toContain('https://cdn.example.com/');
        for await (const chunk of cmd.config.Body) void chunk;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('client construction', () => {
    // A custom endpoint means self-hosted S3 (MinIO/Ceph/…) where the SDK's
    // virtual-hosted default would resolve <bucket>.<endpoint-host> — a host
    // that does not exist. Seen live: MinIO connection test ENOTFOUND.
    it('uses path-style addressing when a custom endpoint is set', () => {
      s3ClientConfigs.length = 0;
      make('us-east-1', 'bucket', 'http://minio.internal:9000');
      expect(s3ClientConfigs[0].forcePathStyle).toBe(true);
    });

    it('keeps the virtual-hosted default for native AWS S3 (no custom endpoint)', () => {
      s3ClientConfigs.length = 0;
      make('us-east-1', 'bucket');
      expect(s3ClientConfigs[0].forcePathStyle).toBe(false);
    });

    it('routes SDK requests through the injected DNS-pinned SSRF lookup', async () => {
      s3ClientConfigs.length = 0;
      make('us-east-1', 'bucket', 'https://minio.example.com', undefined, safeLookup);

      const handler = s3ClientConfigs[0].requestHandler;
      expect(handler).toBeDefined();
      const config = await (handler as any).configProvider;
      expect(config.httpsAgent.options.lookup).toBe(safeLookup);
      expect((await config.httpAgentProvider()).options.lookup).toBe(safeLookup);
    });

    it('sets finite request and socket timeouts on the SSRF-safe S3 transport', async () => {
      s3ClientConfigs.length = 0;
      make('us-east-1', 'bucket', 'https://minio.example.com', undefined, safeLookup);

      const handler = s3ClientConfigs[0].requestHandler;
      expect(handler).toBeDefined();
      const config = await (handler as any).configProvider;
      expect(config.connectionTimeout).toBe(10_000);
      expect(config.requestTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.requestTimeout)).toBe(true);
      expect(config.socketTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.socketTimeout)).toBe(true);
      expect(config.throwOnRequestTimeout).toBe(true);
    });

    it('rejects a blocked literal-IP endpoint before issuing an SDK request', () => {
      s3ClientConfigs.length = 0;
      expect(() =>
        make('us-east-1', 'bucket', 'https://127.0.0.1:9000', undefined, safeLookup),
      ).toThrow('blocked address');
      expect(s3ClientConfigs).toHaveLength(0);
    });

    it('bounds the SDK transport with finite timeouts without an injected lookup (platform/tests)', async () => {
      s3ClientConfigs.length = 0;
      make('us-east-1', 'bucket', 'https://minio.example.com');

      const handler = s3ClientConfigs[0].requestHandler;
      expect(handler).toBeDefined();
      const config = await (handler as any).configProvider;
      expect(config.connectionTimeout).toBe(10_000);
      expect(config.requestTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.requestTimeout)).toBe(true);
      expect(config.socketTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.socketTimeout)).toBe(true);
      expect(config.throwOnRequestTimeout).toBe(true);
      expect((await config.httpAgentProvider()).options.lookup).toBeUndefined();
    });
  });

  describe('ssrf-safe S3 transport timeout behavior', () => {
    const permitLookup = ((_hostname: string, options: any, callback: any) => {
      const address = { address: '127.0.0.1', family: 4 };
      if (options?.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    }) as any;

    const listen = async (
      onRequest: Parameters<typeof createServer>[0],
    ) => {
      const server = createServer(onRequest);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const port = (server.address() as AddressInfo).port;
      return {
        port,
        close: async () => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    };

    const requestFor = (port: number) => ({
      protocol: 'http:',
      hostname: 's3.test',
      port,
      method: 'GET',
      path: '/bucket/key',
      headers: { host: `s3.test:${port}` },
    });

    const drain = async (body: unknown) => {
      for await (const _chunk of body as Readable) {
        // consume the response body
      }
    };

    it('rejects a stalled request with a TimeoutError instead of hanging', async () => {
      const { port, close } = await listen((_req, _res) => {
        // accept the request and never respond
      });
      const handler = new SsrfSafeS3HttpHandler(permitLookup, {
        connectionTimeout: 1_000,
        requestTimeout: 75,
        socketTimeout: 30_000,
      });
      try {
        const started = Date.now();
        await expect(handler.handle(requestFor(port))).rejects.toMatchObject({
          name: 'TimeoutError',
          code: 'ETIMEDOUT',
        });
        expect(Date.now() - started).toBeLessThan(2_000);
      } finally {
        handler.destroy();
        await close();
      }
    });

    it('aborts a response that keeps trickling past the overall request timeout', async () => {
      const { port, close } = await listen((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.flushHeaders();
        const timer = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write('x');
        }, 20);
        res.on('close', () => clearInterval(timer));
      });
      const handler = new SsrfSafeS3HttpHandler(permitLookup, {
        connectionTimeout: 1_000,
        requestTimeout: 150,
        socketTimeout: 1_000,
      });
      try {
        const { response } = await handler.handle(requestFor(port));
        await expect(drain(response.body)).rejects.toMatchObject({
          name: 'TimeoutError',
          code: 'ETIMEDOUT',
        });
      } finally {
        handler.destroy();
        await close();
      }
    });

    it(
      'aborts a response body that stalls after fast headers',
      async () => {
        const { port, close } = await listen((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.flushHeaders();
          res.write('partial');
          // never finish the response body
        });
        // >= 6 s exercises NodeHttpHandler's deferred socketTimeout path,
        // which it clears when headers arrive before the defer timer fires.
        const handler = new SsrfSafeS3HttpHandler(permitLookup, {
          connectionTimeout: 1_000,
          requestTimeout: 20_000,
          socketTimeout: 6_000,
        });
        try {
          const { response } = await handler.handle(requestFor(port));
          await expect(drain(response.body)).rejects.toMatchObject({
            name: 'TimeoutError',
            code: 'ETIMEDOUT',
          });
        } finally {
          handler.destroy();
          await close();
        }
      },
      15_000,
    );
  });

  describe('testConnection', () => {
    it('returns success on HeadBucket success', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make();

      const result = await adapter.testConnection();

      expect(result.ok).toBe(true);
    });

    it('returns error with message on HeadBucket failure', async () => {
      s3ClientMock.send.mockRejectedValue(new Error('Access Denied'));
      const adapter = make();

      const result = await adapter.testConnection();

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Access Denied');
    });

    it('rejects a Storj config without a Public URL before making a request', async () => {
      const adapter = new S3StorageBase(
        logger,
        fetchStub,
        'STORJ',
        'us-1',
        creds,
        'bucket',
        'https://gateway.storjshare.io',
        undefined,
      );

      const result = await adapter.testConnection();

      expect(result).toEqual({
        ok: false,
        error:
          'Storj requires a Public URL (Linksharing or custom domain) so stored files get downloadable URLs.',
      });
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });

    it('accepts a Storj config with a Public URL', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = new S3StorageBase(
        logger,
        fetchStub,
        'STORJ',
        'us-1',
        creds,
        'bucket',
        'https://gateway.storjshare.io',
        'https://link.storjshare.io/s/public-bucket',
      );

      const result = await adapter.testConnection();

      expect(result.ok).toBe(true);
      expect(s3ClientMock.send.mock.calls[0][0].config.Bucket).toBe('bucket');
    });
  });

  describe('getFileUrl', () => {
    it('returns a public URL when publicUrl is set', () => {
      const adapter = make('us-east-1', 'bucket', undefined, 'https://cdn.example.com');
      expect(adapter.getFileUrl('path/to/file.png')).toBe(
        'https://cdn.example.com/path/to/file.png',
      );
    });

    it('constructs AWS S3 URL for native AWS when publicUrl is not set', () => {
      const adapter = make('us-west-2', 'my-bucket');
      expect(adapter.getFileUrl('file.png')).toBe(
        'https://my-bucket.s3.us-west-2.amazonaws.com/file.png',
      );
    });

    it('uses the custom endpoint with path-style addressing when publicUrl is not set', () => {
      const adapter = make(
        'nyc3',
        'my-bucket',
        'https://nyc3.digitaloceanspaces.com',
      );
      expect(adapter.getFileUrl('path/to/file.png')).toBe(
        'https://nyc3.digitaloceanspaces.com/my-bucket/path/to/file.png',
      );
    });

    it('does not fabricate an amazonaws.com URL for a non-AWS provider without a derivable base', () => {
      expect(
        () =>
          new S3StorageBase(
            logger,
            fetchStub,
            'WASABI',
            'us-east-1',
            creds,
            'bucket',
          ),
      ).toThrow(/requires a Public URL or a custom Endpoint/);
    });
  });

  describe('listFiles', () => {
    it('lists objects from S3', async () => {
      s3ClientMock.send.mockResolvedValue({
        Contents: [
          { Key: 'file1.png', Size: 100, LastModified: new Date() },
          { Key: 'folder/', Size: 0 },
        ],
        NextContinuationToken: undefined,
      });

      const adapter = make();
      const result = await adapter.listFiles();

      expect(result).toHaveLength(1);
      expect(result[0].key).toBe('file1.png');
      expect(result[0].size).toBe(100);
    });

    it('paginates through results', async () => {
      s3ClientMock.send
        .mockResolvedValueOnce({
          Contents: [{ Key: 'file1.png', Size: 100, LastModified: new Date() }],
          NextContinuationToken: 'token-1',
        })
        .mockResolvedValueOnce({
          Contents: [{ Key: 'file2.png', Size: 200, LastModified: new Date() }],
          NextContinuationToken: undefined,
        });

      const adapter = make();
      const result = await adapter.listFiles();

      expect(result).toHaveLength(2);
      expect(s3ClientMock.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('getUsageBytes', () => {
    it('sums all object sizes', async () => {
      s3ClientMock.send.mockResolvedValue({
        Contents: [{ Size: 100 }, { Size: 200 }],
        NextContinuationToken: undefined,
      });

      const adapter = make();
      const result = await adapter.getUsageBytes();

      expect(result).toBe(BigInt(300));
    });

    it('handles null sizes gracefully', async () => {
      s3ClientMock.send.mockResolvedValue({
        Contents: [{ Size: null }, { Size: 100 }],
        NextContinuationToken: undefined,
      });

      const adapter = make();
      const result = await adapter.getUsageBytes();

      expect(result).toBe(BigInt(100));
    });

    it('returns null on error', async () => {
      s3ClientMock.send.mockRejectedValue(new Error('Error'));
      const adapter = make();
      const result = await adapter.getUsageBytes();
      expect(result).toBeNull();
    });
  });

  describe('deleteFile', () => {
    it('deletes an object by key', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make();

      await adapter.deleteFile('path/to/file.png');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.Key).toBe('path/to/file.png');
    });
  });

  describe('uploadFile', () => {
    // `/files/upload-simple` uses multer memoryStorage (file.buffer);
    // `/files/upload-server` uses diskStorage (file.path, no buffer). Sniffing
    // only from the buffer made every upload-server request fail with
    // "Unsupported file type." on S3-backed orgs.
    // The fixture must be a real minimal PNG — file-type v19+ validates the IHDR
    // chunk and rejects magic-bytes-only buffers.
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDR'),
      Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
      Buffer.from([0x1f, 0x15, 0xc4, 0x89]),
      Buffer.alloc(64),
    ]);

    it('uploads from a memory buffer', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket');

      const result = await adapter.uploadFile({ buffer: PNG, size: PNG.length });

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('image/png');
      expect(cmd.config.Body).toBe(PNG);
      expect(result.path).toContain('.png');
    });

    it('returns an endpoint-derived path when publicUrl is blank', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make(
        'nyc3',
        'my-bucket',
        'https://nyc3.digitaloceanspaces.com',
      );

      const result = await adapter.uploadFile({ buffer: PNG, size: PNG.length });

      expect(result.path).toBe(
        `https://nyc3.digitaloceanspaces.com/my-bucket/${result.filename}`,
      );
      expect(result.destination).toBe(result.path);
      expect(result.path).not.toContain('amazonaws.com');
    });

    it('uploads an application/pdf export', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket');
      const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

      const result = await adapter.uploadFile({ buffer: pdf, size: pdf.length });

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('application/pdf');
      expect(cmd.config.Body).toBe(pdf);
      expect(result.path).toContain('.pdf');
    });

    it('uploads real CSV bytes instead of rejecting an unknown magic-byte type', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make('us-east-1', 'my-bucket');
      const csv = Buffer.from('name,price\nCoffee,12\n', 'utf8');

      const result = await adapter.uploadFile({
        buffer: csv,
        originalname: 'products.csv',
        size: csv.length,
      });

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.ContentType).toBe('text/csv');
      expect(cmd.config.Body).toBe(csv);
      expect(result.filename).toMatch(/\.csv$/);
    });

    it('does not infer an active HTML upload from a filename', async () => {
      const adapter = make();
      await expect(adapter.uploadFile({
        buffer: Buffer.from('<script>alert(1)</script>'),
        originalname: 'payload.html',
        size: 25,
      })).rejects.toThrow('Unsupported file type.');
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });

    it('uploads from a disk path when there is no buffer (upload-server)', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const dir = mkdtempSync(join(tmpdir(), 's3-upload-'));
      const filePath = join(dir, 'upload.tmp');
      writeFileSync(filePath, PNG);

      try {
        const adapter = make('us-east-1', 'my-bucket');
        const result = await adapter.uploadFile({
          path: filePath,
          size: PNG.length,
        });

        const cmd = s3ClientMock.send.mock.calls[0][0];
        expect(cmd.config.ContentType).toBe('image/png');
        expect(cmd.config.ContentLength).toBe(PNG.length);
        expect(cmd.config.Body).toBeInstanceOf(ReadStream);
        expect(result.path).toContain('.png');

        // `send` is mocked, so nothing consumed the stream. Drain it here — both
        // to prove the right bytes would be uploaded and so the temp dir isn't
        // removed while the lazily-opened fd is still pending.
        const chunks: Buffer[] = [];
        for await (const chunk of cmd.config.Body) chunks.push(chunk as Buffer);
        expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('rejects a file with neither a buffer nor a path', async () => {
      const adapter = make();
      await expect(adapter.uploadFile({ size: 10 })).rejects.toThrow(
        'Invalid file upload.'
      );
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });
  });

  describe('uploadSimple remote URL cap', () => {
    // Minimal real PNG so file-type sniffs image/png after a successful read.
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDR'),
      Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
      Buffer.from([0x1f, 0x15, 0xc4, 0x89]),
      Buffer.alloc(64),
    ]);

    it('uploads a remote picture that is under the cap', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = new S3StorageBase(
        logger,
        async () => new Response(PNG),
        'S3',
        'us-east-1',
        creds,
        'bucket',
        undefined,
        'https://cdn.example.com',
      );

      const result = await adapter.uploadSimple('https://social.example.com/pic.png');

      expect(result).toMatch(/^https:\/\/cdn\.example\.com\/[0-9a-f]+\.png$/);
      expect(s3ClientMock.send.mock.calls[0][0].config.Body).toEqual(PNG);
    });

    it('rejects an oversized remote picture before uploading it', async () => {
      const adapter = new S3StorageBase(
        logger,
        async () =>
          new Response('x', {
            headers: { 'content-length': String(20 * 1024 * 1024 + 1) },
          }),
        'S3',
        'us-east-1',
        creds,
        'bucket',
      );

      await expect(
        adapter.uploadSimple('https://social.example.com/huge.png'),
      ).rejects.toThrow(/maximum allowed size/);
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });
  });

  describe('removeFile', () => {
    it('extracts the key and deletes the file', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = make();

      await adapter.removeFile('https://cdn.example.com/path/to/file.png');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.Key).toBe('file.png');
    });
  });

  describe('resolveStorageObjectKey', () => {
    it('resolves flat keys verbatim, preserving literal URL characters', () => {
      const adapter = make();
      expect(
        adapter.resolveStorageObjectKey('https://cdn.example.com/dir1/a+b@c.png'),
      ).toBe('a+b@c.png');
      expect(
        adapter.resolveStorageObjectKey('https://cdn.example.com/dir2/a+b@c.png'),
      ).toBe('a+b@c.png');
    });
  });

  describe('platform tenant scope', () => {
    const makeTenant = () =>
      new PlatformS3StorageBase(
        logger,
        fetchStub,
        'S3',
        'fsn1',
        creds,
        'postmill',
        'https://fsn1.your-objectstorage.com',
        'https://postmill.fsn1.your-objectstorage.com',
        'org-1',
        'https://app.postmill.ai/uploads',
      );

    it('uses a bounded HTTP transport with finite timeouts', async () => {
      s3ClientConfigs.length = 0;
      makeTenant();

      const handler = s3ClientConfigs[0].requestHandler;
      expect(handler).toBeDefined();
      const config = await (handler as any).configProvider;
      expect(config.connectionTimeout).toBe(10_000);
      expect(config.requestTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.requestTimeout)).toBe(true);
      expect(config.socketTimeout).toBeGreaterThan(0);
      expect(Number.isFinite(config.socketTimeout)).toBe(true);
      expect(config.throwOnRequestTimeout).toBe(true);
    });

    it('writes date-partitioned objects beneath the organization prefix', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = makeTenant();

      const url = await adapter.writeBuffer(Buffer.from('transcript'), 'text/plain');

      const cmd = s3ClientMock.send.mock.calls[0][0];
      expect(cmd.config.Key).toMatch(
        /^org-1\/\d{4}\/\d{2}\/\d{2}\/[a-f0-9]{16}\.txt$/,
      );
      expect(url).toBe(
        `https://postmill.fsn1.your-objectstorage.com/${cmd.config.Key}`,
      );
    });

    it('uses the custom endpoint when no platform public URL is configured', () => {
      const adapter = new PlatformS3StorageBase(
        logger,
        fetchStub,
        'S3',
        'fsn1',
        creds,
        'postmill',
        'https://fsn1.your-objectstorage.com',
        undefined,
        'org-1',
      );

      expect(adapter.getFileUrl('org-1/2026/11/07/image.png')).toBe(
        'https://fsn1.your-objectstorage.com/postmill/org-1/2026/11/07/image.png',
      );
    });

    it('round-trips the endpoint-derived URL it returns', () => {
      const adapter = new PlatformS3StorageBase(
        logger,
        fetchStub,
        'S3',
        'fsn1',
        creds,
        'postmill',
        'https://fsn1.your-objectstorage.com',
        undefined,
        'org-1',
      );

      const url = adapter.getFileUrl('org-1/2026/12/12/x.png');

      expect(url).toBe(
        'https://fsn1.your-objectstorage.com/postmill/org-1/2026/12/12/x.png',
      );
      expect((adapter as any).objectKey(url)).toBe('org-1/2026/12/12/x.png');
    });

    it('still resolves a persisted virtual-hosted Amazon URL with a custom endpoint', () => {
      const adapter = new PlatformS3StorageBase(
        logger,
        fetchStub,
        'S3',
        'fsn1',
        creds,
        'postmill',
        'https://fsn1.your-objectstorage.com',
        undefined,
        'org-1',
      );

      expect(
        (adapter as any).objectKey(
          'https://postmill.s3.fsn1.amazonaws.com/org-1/a.png',
        ),
      ).toBe('org-1/a.png');
    });

    it('reads migrated objects through their legacy app URL', async () => {
      s3ClientMock.send.mockResolvedValue({
        Body: { transformToByteArray: async () => Buffer.from('image') },
      });
      const adapter = makeTenant();

      await adapter.readFile(
        'https://app.postmill.ai/uploads/org-1/2026/11/07/image.png?version=2',
      );

      expect(s3ClientMock.send.mock.calls[0][0].config.Key).toBe(
        'org-1/2026/11/07/image.png',
      );
    });

    it('deletes a nested object through the direct public URL', async () => {
      s3ClientMock.send.mockResolvedValue({});
      const adapter = makeTenant();

      await adapter.removeFile(
        'https://postmill.fsn1.your-objectstorage.com/org-1/2026/11/07/image.png',
      );

      expect(s3ClientMock.send.mock.calls[0][0].config.Key).toBe(
        'org-1/2026/11/07/image.png',
      );
    });

    it.each([
      'org-2/2026/11/07/other.png',
      'org-1/../org-2/secret.png',
      'org-1%2F..%2Forg-2%2Fsecret.png',
      'https://attacker.example/org-1/2026/11/07/image.png',
    ])('rejects an out-of-scope object: %s', async (path) => {
      const adapter = makeTenant();
      await expect(adapter.readFile(path)).rejects.toThrow();
      expect(s3ClientMock.send).not.toHaveBeenCalled();
    });

    it('scopes listing and usage to the organization prefix', async () => {
      s3ClientMock.send.mockResolvedValue({ Contents: [] });
      const adapter = makeTenant();

      await adapter.listFiles();
      await adapter.getUsageBytes();

      expect(s3ClientMock.send.mock.calls[0][0].config.Prefix).toBe('org-1/');
      expect(s3ClientMock.send.mock.calls[1][0].config.Prefix).toBe('org-1/');
    });
  });
});

describe('S3-family shared connection defaults', () => {
  it('derives vendor region defaults from the provider type', () => {
    expect(resolveS3StorageRegion('WASABI', undefined)).toBe('us-east-1');
    expect(resolveS3StorageRegion('DIGITALOCEAN_SPACES', undefined)).toBe('nyc3');
    expect(resolveS3StorageRegion('STORJ', undefined)).toBe('us-1');
    expect(resolveS3StorageRegion('S3', undefined)).toBeUndefined();
  });

  it('derives vendor endpoint defaults from the resolved region', () => {
    expect(resolveS3StorageEndpoint('WASABI', 'us-east-1', undefined)).toBe(
      'https://s3.us-east-1.wasabisys.com',
    );
    expect(resolveS3StorageEndpoint('BACKBLAZE_B2', 'us-west-004', undefined)).toBe(
      'https://s3.us-west-004.backblazeb2.com',
    );
    expect(resolveS3StorageEndpoint('STORJ', 'us-1', undefined)).toBe(
      'https://gateway.storjshare.io',
    );
    expect(resolveS3StorageEndpoint('S3', 'us-east-1', undefined)).toBeUndefined();
  });

  it('keeps explicit endpoints and rejects a missing S3-compatible endpoint', () => {
    expect(
      resolveS3StorageEndpoint('WASABI', 'us-east-1', 'https://minio.example.com'),
    ).toBe('https://minio.example.com');
    expect(() =>
      resolveS3StorageEndpoint('S3_COMPATIBLE', 'us-east-1', undefined),
    ).toThrow('custom endpoint URL');
  });
});

describe('makeS3StorageModule credential mapping', () => {
  const runtime = (credentials: Record<string, string>) =>
    ({
      credentials,
      extras: {
        bucket: 'bucket',
        region: 'us-west-004',
        endpoint: 'https://s3.us-west-004.backblazeb2.com',
      },
      fetch: fetchStub,
      logger,
    }) as any;

  it('uses accessKeyId/secretAccessKey by default', async () => {
    s3ClientConfigs.length = 0;
    s3ClientMock.send.mockResolvedValue({});
    const storageModule = makeS3StorageModule({
      type: 'S3',
      displayName: 'AWS S3',
      credentialFields: [
        { key: 'accessKeyId', label: 'Access Key ID', type: 'password', required: true },
        { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
      ],
    });

    const capability: any = storageModule.create(
      runtime({ accessKeyId: 'key', secretAccessKey: 'secret' }),
    );
    await capability.testConnection();

    expect(s3ClientConfigs[0].credentials).toEqual({
      accessKeyId: 'key',
      secretAccessKey: 'secret',
    });
  });

  it('maps declared credential keys onto the S3 client authentication fields', async () => {
    s3ClientConfigs.length = 0;
    s3ClientMock.send.mockResolvedValue({});
    const storageModule = makeS3StorageModule({
      type: 'BACKBLAZE_B2',
      displayName: 'Backblaze B2',
      credentialFields: [
        { key: 'keyId', label: 'Key ID', type: 'password', required: true },
        { key: 'applicationKey', label: 'Application Key', type: 'password', required: true },
      ],
      credentialMap: { accessKeyId: 'keyId', secretAccessKey: 'applicationKey' },
    });

    const capability: any = storageModule.create(
      runtime({ keyId: 'b2-key-id', applicationKey: 'b2-application-key' }),
    );
    await capability.testConnection();

    expect(s3ClientConfigs[0].credentials).toEqual({
      accessKeyId: 'b2-key-id',
      secretAccessKey: 'b2-application-key',
    });
  });

  it('rejects a credential bag that omits a required declared field', () => {
    const storageModule = makeS3StorageModule({
      type: 'BACKBLAZE_B2',
      displayName: 'Backblaze B2',
      credentialFields: [
        { key: 'keyId', label: 'Key ID', type: 'password', required: true },
        { key: 'applicationKey', label: 'Application Key', type: 'password', required: true },
      ],
      credentialMap: { accessKeyId: 'keyId', secretAccessKey: 'applicationKey' },
    });

    const capability: any = storageModule.create(
      runtime({ accessKeyId: 'wrong-key', secretAccessKey: 'wrong-secret' }),
    );

    expect(() => capability.testConnection()).toThrow(
      'Missing or invalid credential "Key ID" (keyId)',
    );
  });
});
