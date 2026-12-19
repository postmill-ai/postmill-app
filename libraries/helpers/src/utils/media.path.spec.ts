import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  realpathSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertUploadPathShape,
  isHttpMediaUrl,
  resolveUploadPath,
  toPublicUploadUrl,
  uploadKeyFromPath,
} from './media.path';

const saved: Record<string, string | undefined> = {};

describe('media.path', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    for (const key of [
      'UPLOAD_DIRECTORY',
      'NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY',
      'FRONTEND_URL',
    ]) {
      saved[key] = process.env[key];
    }

    root = realpathSync(mkdtempSync(join(tmpdir(), 'postmill-media-path-')));
    outside = realpathSync(
      mkdtempSync(join(tmpdir(), 'postmill-media-outside-'))
    );
    mkdirSync(join(root, 'org', '2026'), { recursive: true });
    writeFileSync(join(root, 'org', '2026', 'a.png'), 'in-root');
    writeFileSync(join(outside, 'secret.png'), 'outside');

    process.env.UPLOAD_DIRECTORY = root;
    process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY = 'uploads';
    process.env.FRONTEND_URL = 'https://app.example.com/';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('recognises only absolute http(s) URLs', () => {
    expect(isHttpMediaUrl('https://cdn.example.com/a.png')).toBe(true);
    expect(isHttpMediaUrl('http://cdn.example.com/a.png')).toBe(true);
    expect(isHttpMediaUrl('file:///etc/passwd.png')).toBe(false);
    expect(isHttpMediaUrl('/uploads/a.png')).toBe(false);
    expect(isHttpMediaUrl(undefined)).toBe(false);
  });

  it('maps public /uploads paths and bare keys into the upload root', () => {
    expect(uploadKeyFromPath('/uploads/org/2026/a.png')).toBe('org/2026/a.png');
    expect(uploadKeyFromPath('uploads/org/2026/a.png')).toBe('org/2026/a.png');
    expect(uploadKeyFromPath('org/2026/a.png')).toBe('org/2026/a.png');
    expect(uploadKeyFromPath(join(root, 'org', '2026', 'a.png'))).toBe(
      'org/2026/a.png'
    );
  });

  it('rejects traversal and NUL paths before touching the filesystem', () => {
    expect(() => assertUploadPathShape('../secret.png')).toThrow(/escapes/);
    expect(() => assertUploadPathShape('%2e%2e/secret.png')).toThrow(/escapes/);
    expect(() => assertUploadPathShape('..\\secret.png')).toThrow(/escapes/);
    expect(() => assertUploadPathShape('a\0b.png')).toThrow(/Invalid/);
    expect(() => resolveUploadPath('/../../etc/passwd.png')).toThrow(/escapes/);
  });

  it('resolves a path inside the upload root', () => {
    expect(resolveUploadPath('/uploads/org/2026/a.png')).toBe(
      join(root, 'org', '2026', 'a.png')
    );
  });

  it('accepts a resolved path when UPLOAD_DIRECTORY is a symlink', () => {
    const linkedRoot = join(outside, 'linked-upload-root');
    symlinkSync(root, linkedRoot);
    process.env.UPLOAD_DIRECTORY = linkedRoot;

    const first = resolveUploadPath('/uploads/org/2026/a.png');
    expect(resolveUploadPath(first)).toBe(first);
  });

  it('rejects a symlink that leaves the upload root', () => {
    symlinkSync(join(outside, 'secret.png'), join(root, 'org', 'link.png'));
    expect(() => resolveUploadPath('/uploads/org/link.png')).toThrow(/escapes/);
  });

  it('builds a public URL without an undefined static directory', () => {
    delete process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY;
    expect(toPublicUploadUrl('/uploads/org/2026/a.png')).toBe(
      'https://app.example.com/uploads/org/2026/a.png'
    );
  });
});
