import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const safeFetchMock = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));

import { readOrFetch } from './read.or.fetch';

const savedUploadDirectory = process.env.UPLOAD_DIRECTORY;
const savedStaticDirectory = process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY;

describe('readOrFetch', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'postmill-read-or-fetch-'));
    outside = mkdtempSync(join(tmpdir(), 'postmill-read-or-fetch-outside-'));
    mkdirSync(join(root, 'org'), { recursive: true });
    writeFileSync(join(root, 'org', 'a.png'), 'local-bytes');
    writeFileSync(join(outside, 'secret.png'), 'secret');
    process.env.UPLOAD_DIRECTORY = root;
    process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY = 'uploads';
    safeFetchMock.mockResolvedValue({
      arrayBuffer: async () => Buffer.from('remote-bytes'),
    });
  });

  afterEach(() => {
    if (savedUploadDirectory === undefined) delete process.env.UPLOAD_DIRECTORY;
    else process.env.UPLOAD_DIRECTORY = savedUploadDirectory;
    if (savedStaticDirectory === undefined) {
      delete process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY;
    } else {
      process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY = savedStaticDirectory;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('reads a local file that lives inside UPLOAD_DIRECTORY', async () => {
    await expect(readOrFetch('/uploads/org/a.png')).resolves.toEqual(
      Buffer.from('local-bytes')
    );
  });

  it('throws for a path outside UPLOAD_DIRECTORY', async () => {
    symlinkSync(join(outside, 'secret.png'), join(root, 'org', 'link.png'));
    await expect(readOrFetch('/uploads/org/link.png')).rejects.toThrow(
      /escapes the upload directory/
    );
    await expect(readOrFetch('../secret.png')).rejects.toThrow(
      /escapes the upload directory/
    );
  });

  it('fetches absolute http(s) URLs through safeFetch', async () => {
    await expect(
      readOrFetch('https://cdn.example.com/a.png')
    ).resolves.toEqual(Buffer.from('remote-bytes'));
    expect(safeFetchMock).toHaveBeenCalledWith(
      'https://cdn.example.com/a.png',
      { method: 'GET' }
    );
  });
});
