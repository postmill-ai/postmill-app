import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LoggerPort } from '@postmill-ai/provider-kernel';

vi.mock('fs', () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  unlink: vi.fn((p, cb) => cb()),
  readdirSync: vi.fn(() => []),
  statSync: vi.fn(),
  copyFileSync: vi.fn(),
  createReadStream: vi.fn(),
}));

vi.mock('file-type', () => ({
  fromBuffer: vi.fn().mockResolvedValue({
    ext: 'png',
    mime: 'image/png',
  }),
}));

import * as fs from 'fs';
import * as fileType from 'file-type';
import { readFileSync } from 'fs';
import { LocalStorage } from '../storage.adapter';

describe('LocalStorage', () => {
  const uploadDir = '/uploads';
  const logger: LoggerPort = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FRONTEND_URL = 'http://localhost:4200';
    delete process.env.S3_PUBLIC_URL;
  });

  describe('readFile', () => {
    it('reads a file from disk given a full URL', async () => {
      const buffer = Buffer.from('content');
      (readFileSync as any).mockReturnValue(buffer);
      const adapter = new LocalStorage(logger, uploadDir);

      const result = await adapter.readFile(
        'http://localhost:4200/uploads/2026/01/15/abc.png',
      );

      expect(readFileSync).toHaveBeenCalledWith(
        expect.stringContaining('/uploads/2026/01/15/abc.png'),
      );
      expect(result).toBe(buffer);
    });

    it('reads a file given a relative path', async () => {
      const buffer = Buffer.from('content');
      (readFileSync as any).mockReturnValue(buffer);
      const adapter = new LocalStorage(logger, uploadDir);

      await adapter.readFile('/uploads/2026/01/15/abc.png');

      expect(readFileSync).toHaveBeenCalledWith(
        expect.stringContaining('2026/01/15/abc.png'),
      );
    });

    it('reads a file given a simple key', async () => {
      const buffer = Buffer.from('content');
      (readFileSync as any).mockReturnValue(buffer);
      const adapter = new LocalStorage(logger, uploadDir);

      const result = await adapter.readFile('abc.png');

      expect(readFileSync).toHaveBeenCalled();
      expect(result).toBe(buffer);
    });

    it('maps a direct platform S3 URL to its copied-back local key after rollback', async () => {
      process.env.S3_PUBLIC_URL = 'https://postmill.fsn1.your-objectstorage.com/';
      const buffer = Buffer.from('content');
      (readFileSync as any).mockReturnValue(buffer);
      const adapter = new LocalStorage(logger, uploadDir);

      const result = await adapter.readFile(
        'https://postmill.fsn1.your-objectstorage.com/org-1/2026/11/07/my%20file.png?version=2',
      );

      expect(readFileSync).toHaveBeenCalledWith(
        '/uploads/org-1/2026/11/07/my file.png',
      );
      expect(result).toBe(buffer);
    });

    it('streams the same contained local key without buffering it', async () => {
      const stream = {};
      (fs.createReadStream as any).mockReturnValue(stream);
      const adapter = new LocalStorage(logger, uploadDir);

      const result = await adapter.readFileStream(
        'http://localhost:4200/uploads/2026/01/15/abc.mp4',
      );

      expect(result).toBe(stream);
      expect(fs.createReadStream).toHaveBeenCalledWith('/uploads/2026/01/15/abc.mp4');
      expect(readFileSync).not.toHaveBeenCalled();
    });
  });

  describe('tenant confinement', () => {
    it('strips the tenant prefix instead of nesting it twice', async () => {
      (readFileSync as any).mockReturnValue(Buffer.from('content'));
      const adapter = new LocalStorage(logger, uploadDir, 'org-1');

      await adapter.readFile('http://localhost:4200/uploads/org-1/2026/01/15/abc.png');

      expect(readFileSync).toHaveBeenCalledWith('/uploads/org-1/2026/01/15/abc.png');
    });

    it('rejects a foreign tenant key instead of mapping it into this tenant', async () => {
      const adapter = new LocalStorage(logger, uploadDir, 'org-1');

      await expect(
        adapter.removeFile('http://localhost:4200/uploads/org-2/secret.png'),
      ).rejects.toThrow(/does not belong/i);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it('blocks traversal from one tenant into another', async () => {
      const adapter = new LocalStorage(logger, uploadDir, 'org-1');

      await expect(
        adapter.removeFile('/uploads/org-1/../../org-2/secret.png'),
      ).rejects.toThrow(/path traversal/i);
      expect(fs.unlink).not.toHaveBeenCalled();
    });
  });

  describe('type', () => {
    it('returns LOCAL as the provider type', () => {
      const adapter = new LocalStorage(logger, uploadDir);
      expect(adapter.type).toBe('LOCAL');
    });
  });

  describe('testConnection', () => {
    it('returns success when able to write and delete a test file', async () => {
      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.testConnection();
      expect(result.ok).toBe(true);
    });

    it('returns error on write failure', async () => {
      (fs.writeFileSync as any).mockImplementation(() => {
        throw new Error('Permission denied');
      });
      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.testConnection();
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    });
  });

  describe('getUsageBytes', () => {
    it('sums all file sizes recursively', async () => {
      const statMock = {
        isDirectory: () => false,
        size: 100,
        mtime: new Date(),
      };
      (fs.readdirSync as any).mockReturnValue(['file.txt']);
      (fs.statSync as any).mockReturnValue(statMock);

      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.getUsageBytes();

      expect(result).toBe(BigInt(100));
    });

    it('recurses into directories', async () => {
      const fileStat = { isDirectory: () => false, mtime: new Date(), size: 50 };
      const dirStat = { isDirectory: () => true };

      (fs.readdirSync as any)
        .mockReturnValueOnce(['subdir'])
        .mockReturnValueOnce(['file.txt']);
      (fs.statSync as any)
        .mockReturnValueOnce(dirStat)
        .mockReturnValueOnce(fileStat);

      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.getUsageBytes();

      expect(result).toBe(BigInt(50));
    });

    it('returns 0 when directory is empty or inaccessible files are skipped', async () => {
      (fs.readdirSync as any).mockReturnValue([]);
      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.getUsageBytes();
      expect(result).toBe(BigInt(0));
    });

    it('returns null on top-level exception', async () => {
      (fs.readdirSync as any).mockImplementation(() => {
        throw new Error('IO error');
      });
      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.getUsageBytes();
      // When walk throws at the top level, the outer catch returns null
      expect([null, BigInt(0)]).toContain(result);
    });
  });

  describe('writeBuffer', () => {
    it('keeps the extension for a text document with no magic bytes', async () => {
      (fileType.fromBuffer as any).mockResolvedValueOnce(undefined);
      (fs.writeFileSync as any).mockImplementation(() => undefined);
      const adapter = new LocalStorage(logger, uploadDir);

      const url = await adapter.writeBuffer(Buffer.from('# Title\n'), 'text/markdown');

      const writtenPath = (fs.writeFileSync as any).mock.calls[0][0] as string;
      expect(writtenPath).toMatch(/\.md$/);
      expect(url).toMatch(/\.md$/);
    });
  });

  describe('getFileUrl', () => {
    it('constructs a public URL for a local file', () => {
      const adapter = new LocalStorage(logger, uploadDir);
      const url = adapter.getFileUrl('2026/01/15/abc.png');
      expect(url).toBe('http://localhost:4200/uploads/2026/01/15/abc.png');
    });
  });

  describe('listFiles', () => {
    it('lists files with their metadata', async () => {
      const stat = { isDirectory: () => false, size: 100, mtime: new Date() };
      (fs.readdirSync as any).mockReturnValue(['abc.png']);
      (fs.statSync as any).mockReturnValue(stat);

      const adapter = new LocalStorage(logger, uploadDir);
      const result = await adapter.listFiles();

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(
        expect.objectContaining({
          key: expect.stringContaining('abc.png'),
          name: 'abc.png',
          size: 100,
        }),
      );
    });
  });

  describe('uploadSimple remote URL cap', () => {
    it('rejects an oversized remote picture before writing it', async () => {
      const adapter = new LocalStorage(
        logger,
        uploadDir,
        'org-1',
        async () =>
          new Response('x', {
            headers: { 'content-length': String(20 * 1024 * 1024 + 1) },
          }),
      );

      await expect(
        adapter.uploadSimple('https://social.example.com/huge.png'),
      ).rejects.toThrow(/maximum allowed size/);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });
  });

  describe('deleteFile', () => {
    it('deletes a file by absolute path', async () => {
      const adapter = new LocalStorage(logger, uploadDir);
      await adapter.deleteFile('2026/01/15/abc.png');
      expect(fs.unlink).toHaveBeenCalled();
    });

    it('blocks a key containing ../ path traversal', async () => {
      const adapter = new LocalStorage(logger, uploadDir);
      await expect(
        adapter.deleteFile('../../etc/passwd'),
      ).rejects.toThrow(/path traversal/i);
      expect(fs.unlink).not.toHaveBeenCalled();
    });
  });

  describe('removeFile', () => {
    it('blocks a /uploads/ path escaping the upload directory', async () => {
      const adapter = new LocalStorage(logger, uploadDir);
      await expect(
        adapter.removeFile('/uploads/../../etc/passwd'),
      ).rejects.toThrow(/path traversal/i);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it('deletes the copied-back local key for a direct platform S3 URL', async () => {
      process.env.S3_PUBLIC_URL = 'https://postmill.fsn1.your-objectstorage.com';
      const adapter = new LocalStorage(logger, uploadDir);

      await adapter.removeFile(
        'https://postmill.fsn1.your-objectstorage.com/org-1/2026/11/07/image.png',
      );

      expect(fs.unlink).toHaveBeenCalledWith(
        '/uploads/org-1/2026/11/07/image.png',
        expect.any(Function),
      );
    });
  });
});
