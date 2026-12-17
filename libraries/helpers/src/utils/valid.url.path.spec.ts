import { describe, it, expect, afterEach } from 'vitest';
import type { ValidationArguments } from 'class-validator';
import {
  ValidUrlExtension,
  ValidUrlImportExtension,
  ValidUrlPath,
} from './valid.url.path';
import {
  POSTABLE_MEDIA_EXTENSIONS,
  URL_IMPORT_MEDIA_EXTENSIONS,
} from '../upload-limits.client';

const validator = new ValidUrlPath();
const validate = (value: unknown) =>
  validator.validate(value as string, {} as any);

const validateExtension = (path: string) =>
  new ValidUrlExtension().validate(path, {} as ValidationArguments);

const savedRestrict = process.env.RESTRICT_UPLOAD_DOMAINS;

afterEach(() => {
  if (savedRestrict === undefined) delete process.env.RESTRICT_UPLOAD_DOMAINS;
  else process.env.RESTRICT_UPLOAD_DOMAINS = savedRestrict;
});

describe('ValidUrlPath', () => {
  it('accepts absolute http(s) URLs and uploaded paths when unrestricted', () => {
    delete process.env.RESTRICT_UPLOAD_DOMAINS;
    expect(validate('https://cdn.example.com/a.png')).toBe(true);
    expect(validate('http://cdn.example.com/a.png?x=1')).toBe(true);
    expect(validate('/uploads/org/a.png')).toBe(true);
    expect(validate('uploads/org/a.png')).toBe(true);
  });

  it('rejects traversal, NUL and non-http schemes', () => {
    delete process.env.RESTRICT_UPLOAD_DOMAINS;
    expect(validate('/../../etc/passwd.png')).toBe(false);
    expect(validate('/uploads/%2e%2e/%2e%2e/secret.png')).toBe(false);
    expect(validate('..\\secret.png')).toBe(false);
    expect(validate('/uploads/a\0.png')).toBe(false);
    expect(validate('file:///etc/passwd.png')).toBe(false);
    expect(validate('data:image/png;base64,AAAA')).toBe(false);
  });

  it('compares the host, not a substring, when restricted', () => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'app.example.com';
    expect(validate('https://app.example.com/uploads/a.png')).toBe(true);
    expect(validate('https://app.example.com:8443/uploads/a.png')).toBe(true);
    expect(validate('https://evilapp.example.com/uploads/a.png')).toBe(false);
    expect(validate('https://app.example.com.evil.com/uploads/a.png')).toBe(
      false
    );
    expect(validate('https://example.com/uploads/a.png')).toBe(false);
    expect(validate('/uploads/a.png')).toBe(false);
  });

  it('honours explicit ports and full-origin entries', () => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'http://localhost:4200,https://cdn.example.com';
    expect(validate('http://localhost:4200/uploads/a.png')).toBe(true);
    expect(validate('http://localhost:4300/uploads/a.png')).toBe(false);
    expect(validate('https://cdn.example.com/a.png')).toBe(true);
  });
});

describe('ValidUrlExtension', () => {
  it.each([
    'https://example.com/image.png',
    'https://example.com/IMAGE.JPG',
    'https://example.com/image.jpeg',
    'https://example.com/image.gif',
    'https://example.com/image.webp?x=1',
    'https://example.com/clip.mp4',
    'https://example.com/CLIP.MP4',
  ])('accepts %s', (path) => {
    expect(validateExtension(path)).toBe(true);
  });

  it.each([
    'https://example.com/malware.exe',
    'https://example.com/image.svg',
    'https://example.com/document.pdf',
    'https://example.com/voice.mp3',
    'https://example.com/image.avif',
    'https://example.com/cover.bmp',
    'https://example.com/cover.tif',
    'https://example.com/cover.tiff',
    'https://example.com/clip.webm',
    'https://example.com/clip.mov',
    'https://example.com/clip.mp4#t=2',
    'https://example.com/no-extension',
    'https://example.com/image.png.exe',
    '',
  ])('rejects %s', (path) => {
    expect(validateExtension(path)).toBe(false);
  });

  it('only matches the filename suffix, not a substring elsewhere', () => {
    expect(validateExtension('https://example.com/png/video.mp4')).toBe(true);
    expect(validateExtension('https://example.com/png/video.mp4.exe')).toBe(
      false,
    );
    expect(validateExtension('https://example.com/exe.png/file.txt')).toBe(
      false,
    );
  });

  it('derives the error message from the shared extension list', () => {
    const message = new ValidUrlExtension().defaultMessage(
      {} as ValidationArguments,
    );
    for (const extension of POSTABLE_MEDIA_EXTENSIONS) {
      expect(message).toContain(`.${extension}`);
    }
  });
});

const validateUrlImportExtension = (path: string) =>
  new ValidUrlImportExtension().validate(path, {} as ValidationArguments);

describe('ValidUrlImportExtension', () => {
  it.each([
    'https://example.com/image.png',
    'https://example.com/IMAGE.JPG',
    'https://example.com/image.jpeg',
    'https://example.com/image.gif',
    'https://example.com/image.webp?x=1',
    'https://example.com/image.avif',
    'https://example.com/cover.BMP',
    'https://example.com/scan.tif',
    'https://example.com/SCAN.TIFF',
    'https://example.com/clip.mp4',
    'https://example.com/CLIP.MP4',
  ])('accepts %s', (path) => {
    expect(validateUrlImportExtension(path)).toBe(true);
  });

  it.each([
    'https://example.com/malware.exe',
    'https://example.com/image.svg',
    'https://example.com/document.pdf',
    'https://example.com/voice.mp3',
    'https://example.com/clip.webm',
    'https://example.com/clip.mov',
    'https://example.com/no-extension',
    'https://example.com/image.png.exe',
    '',
  ])('rejects %s', (path) => {
    expect(validateUrlImportExtension(path)).toBe(false);
  });

  it('derives the error message from the URL-import extension list', () => {
    const message = new ValidUrlImportExtension().defaultMessage(
      {} as ValidationArguments,
    );
    for (const extension of URL_IMPORT_MEDIA_EXTENSIONS) {
      expect(message).toContain(`.${extension}`);
    }
    expect(message).toContain('.tif');
    expect(message).toContain('.tiff');
  });
});
