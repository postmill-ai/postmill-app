import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { LocalStorage } from '../storage.adapter';

const dirs: string[] = [];
const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('LocalStorage.uploadFile', () => {
  it('stores real CSV bytes with the detected text MIME and extension', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-text-'));
    dirs.push(root);
    const bytes = Buffer.from('name,price\nCoffee,12\n', 'utf8');
    const adapter = new LocalStorage(logger, root, 'org-1');

    const result = await adapter.uploadFile({
      buffer: bytes,
      originalname: 'products.csv',
      size: bytes.length,
    });

    expect(result.mimetype).toBe('text/csv');
    expect(result.filename).toMatch(/\.csv$/);
    expect(readFileSync(result.path.replace(/^.*\/uploads\//, root + '/'))).toEqual(bytes);
  });
});

describe('LocalStorage.uploadSimple', () => {
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR'),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
    Buffer.from([0x1f, 0x15, 0xc4, 0x89]),
    Buffer.alloc(64),
  ]);

  it('stores a remote picture that is under the cap', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-remote-'));
    dirs.push(root);
    const adapter = new LocalStorage(
      logger,
      root,
      'org-1',
      async () => new Response(PNG),
    );

    const stored = await adapter.uploadSimple('https://social.example.com/pic.png');

    expect(stored).toContain('/uploads/org-1/');
    expect(readFileSync(stored.replace(/^.*\/uploads\//, root + '/'))).toEqual(PNG);
  });
});

describe('LocalStorage.writeBuffer', () => {
  function setup() {
    process.env.FRONTEND_URL = 'http://localhost:4200';
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-buffer-'));
    dirs.push(root);
    return { root, adapter: new LocalStorage(logger, root, 'org-1') };
  }

  it('rejects an XML buffer before writing it', async () => {
    const { root, adapter } = setup();
    const xml = Buffer.from('<?xml version="1.0"?><root><x>1</x></root>');

    await expect(adapter.writeBuffer(xml, 'application/xml')).rejects.toThrow(
      'Unsupported stored artifact type: application/xml',
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it('accepts PNG and MP4 buffers', async () => {
    const { root, adapter } = setup();
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDR'),
      Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
      Buffer.from([0x1f, 0x15, 0xc4, 0x89]),
      Buffer.alloc(32),
    ]);
    const mp4 = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);

    const pngUrl = await adapter.writeBuffer(png, 'image/png');
    const mp4Url = await adapter.writeBuffer(mp4, 'video/mp4');

    expect(pngUrl).toMatch(/\.png$/);
    expect(mp4Url).toMatch(/\.mp4$/);
    expect(readFileSync(pngUrl.replace(/^.*\/uploads\//, root + '/'))).toEqual(png);
    expect(readFileSync(mp4Url.replace(/^.*\/uploads\//, root + '/'))).toEqual(mp4);
  });
});

describe('LocalStorage.writeFileStream', () => {
  it('stores ZIP and JSON artifacts without using the image/video upload path', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-stream-'));
    dirs.push(root);
    const source = path.join(root, 'design.pdesign');
    writeFileSync(source, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]));
    const adapter = new LocalStorage(logger, root, 'org-1');
    const stored = await adapter.writeFileStream(source, 'application/zip');
    expect(stored).toContain('/uploads/org-1/');
    expect(readFileSync(stored.replace(/^.*\/uploads\//, root + '/')).subarray(0, 4))
      .toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const json = path.join(root, 'results.json');
    writeFileSync(json, '{"ok":true}');
    const jsonUrl = await adapter.writeFileStream(json, 'application/json');
    expect(jsonUrl).toMatch(/\.json$/);
  });

  it('stores font artifacts with their original extension', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-stream-'));
    dirs.push(root);
    const source = path.join(root, 'brand-font.ttf');
    const bytes = Buffer.from('portable font bytes');
    writeFileSync(source, bytes);
    const adapter = new LocalStorage(logger, root, 'org-1');

    const stored = await adapter.writeFileStream(source, 'font/ttf');

    expect(stored).toMatch(/\.ttf$/);
    expect(readFileSync(stored.replace(/^.*\/uploads\//, root + '/'))).toEqual(bytes);
  });

  it('rejects active HTML artifacts', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-stream-'));
    dirs.push(root);
    const source = path.join(root, 'payload.html');
    writeFileSync(source, '<script>alert(1)</script>');
    const adapter = new LocalStorage(logger, root, 'org-1');
    await expect(adapter.writeFileStream(source, 'text/html')).rejects.toThrow('Unsupported stored artifact type');
  });
});

describe('LocalStorage tenant confinement', () => {
  function setup() {
    process.env.FRONTEND_URL = 'http://localhost:4200';
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-tenant-'));
    dirs.push(root);
    const foreignKey = path.join('org-2', '2026', '01', '15', 'other.png');
    mkdirSync(path.join(root, 'org-2', '2026', '01', '15'), { recursive: true });
    writeFileSync(path.join(root, foreignKey), Buffer.from('another tenant'));
    return { root, foreignKey };
  }

  it('refuses to read another organization\'s stored object by URL', async () => {
    const { root } = setup();
    const adapter = new LocalStorage(logger, root, 'org-1');

    await expect(
      adapter.readFile('http://localhost:4200/uploads/org-2/2026/01/15/other.png'),
    ).rejects.toThrow(/does not belong to this organization/);
  });

  it('refuses to stream another organization\'s stored object by URL', async () => {
    const { root } = setup();
    const adapter = new LocalStorage(logger, root, 'org-1');

    await expect(
      adapter.readFileStream('http://localhost:4200/uploads/org-2/2026/01/15/other.png'),
    ).rejects.toThrow(/does not belong to this organization/);
  });

  it('refuses to remove another organization\'s stored object and leaves it on disk', async () => {
    const { root, foreignKey } = setup();
    const adapter = new LocalStorage(logger, root, 'org-1');

    await expect(
      adapter.removeFile('http://localhost:4200/uploads/org-2/2026/01/15/other.png'),
    ).rejects.toThrow(/does not belong to this organization/);
    expect(existsSync(path.join(root, foreignKey))).toBe(true);
  });

  it('still reads an object owned by the caller organization', async () => {
    process.env.FRONTEND_URL = 'http://localhost:4200';
    const root = mkdtempSync(path.join(tmpdir(), 'local-storage-tenant-'));
    dirs.push(root);
    mkdirSync(path.join(root, 'org-1', '2026', '01', '15'), { recursive: true });
    writeFileSync(
      path.join(root, 'org-1', '2026', '01', '15', 'owned.png'),
      Buffer.from('owned bytes'),
    );
    const adapter = new LocalStorage(logger, root, 'org-1');

    await expect(
      adapter.readFile('http://localhost:4200/uploads/org-1/2026/01/15/owned.png'),
    ).resolves.toEqual(Buffer.from('owned bytes'));
  });
});
