import { describe, expect, it } from 'vitest';
import type { ValidationArguments } from 'class-validator';
import { ValidUrlExtension } from './valid.url.path';
import { POSTABLE_MEDIA_EXTENSIONS } from '../upload-limits.client';

const validateExtension = (path: string) =>
  new ValidUrlExtension().validate(path, {} as ValidationArguments);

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
