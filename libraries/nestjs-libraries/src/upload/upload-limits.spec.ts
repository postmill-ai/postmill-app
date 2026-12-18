import { describe, it, expect } from 'vitest';
import type { ValidationArguments } from 'class-validator';
import { checkUploadLimit, UPLOAD_ALLOWED_MIME_TYPES } from './upload-limits';
import {
  POSTABLE_MEDIA_EXTENSIONS,
  POSTABLE_MEDIA_MIME_TYPES,
  UPLOAD_MIME_EXTENSIONS,
  URL_IMPORT_MEDIA_EXTENSIONS,
  URL_IMPORT_MEDIA_MIME_TYPES,
  hasPostableMediaExtension,
  hasUrlImportMediaExtension,
  uploadMaxBytesFor,
} from '@postmill-ai/helpers/upload-limits.client';
import {
  ValidUrlExtension,
  ValidUrlImportExtension,
} from '@postmill-ai/helpers/utils/valid.url.path';

const validatePostMediaPath = (path: string) =>
  new ValidUrlExtension().validate(path, {} as ValidationArguments);
const validateUrlImportPath = (path: string) =>
  new ValidUrlImportExtension().validate(path, {} as ValidationArguments);

const MB = 1024 * 1024;
const GB = 1024 * MB;

const limits = {
  image: { maxBytes: 50 * MB },
  video: { maxBytes: 1 * GB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
  maxBytes: 1 * GB,
} as const;

describe('checkUploadLimit', () => {
  it('accepts supported image, video, audio, and PDF document categories', () => {
    expect(
      checkUploadLimit({ size: 5 * MB, mimetype: 'image/png' }, limits).ok,
    ).toBe(true);
    expect(
      checkUploadLimit({ size: 100 * MB, mimetype: 'video/mp4' }, limits).ok,
    ).toBe(true);
    expect(
      checkUploadLimit({ size: 40 * MB, mimetype: 'audio/mpeg' }, limits).ok,
    ).toBe(true);
    expect(
      checkUploadLimit({ size: 40 * MB, mimetype: 'application/pdf' }, limits).ok,
    ).toBe(true);
    expect(
      checkUploadLimit({ size: 60 * MB, mimetype: 'application/pdf' }, limits).ok,
    ).toBe(false);
  });

  it('accepts webm in both spellings (MediaRecorder voiceover uploads)', () => {
    // file-type sniffs an audio-only webm/opus blob as video/webm.
    expect(
      checkUploadLimit({ size: 2 * MB, mimetype: 'video/webm' }, limits).ok,
    ).toBe(true);
    expect(
      checkUploadLimit({ size: 2 * MB, mimetype: 'audio/webm' }, limits).ok,
    ).toBe(true);
    // video/webm rides the video size cap, audio/webm the audio cap.
    expect(
      checkUploadLimit({ size: 60 * MB, mimetype: 'audio/webm' }, limits).ok,
    ).toBe(false);
  });

  it('accepts Safari/M4A voice-recording variants', () => {
    for (const mimetype of [
      'audio/x-m4a',
      'audio/aac',
      'audio/x-wav',
      'video/quicktime',
    ]) {
      expect(
        checkUploadLimit({ size: 2 * MB, mimetype }, limits).ok,
        mimetype,
      ).toBe(true);
    }
  });

  it('rejects unsupported document/archive MIME types', () => {
    for (const mimetype of [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
    ]) {
      const result = checkUploadLimit({ size: 1 * MB, mimetype }, limits);
      expect(result.ok, mimetype).toBe(false);
      expect(result.reason).toContain('Unsupported');
    }
  });

  it('caps text and JSON documents at the document limit, not the audio limit', () => {
    const split = { ...limits, audio: { maxBytes: 5 * MB }, document: { maxBytes: 20 * MB } };
    for (const mimetype of ['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'application/json']) {
      expect(checkUploadLimit({ size: 10 * MB, mimetype }, split).ok, mimetype).toBe(true);
      expect(checkUploadLimit({ size: 21 * MB, mimetype }, split).ok, mimetype).toBe(false);
      expect(uploadMaxBytesFor(mimetype, split), mimetype).toBe(20 * MB);
    }
    expect(uploadMaxBytesFor('audio/mpeg', split)).toBe(5 * MB);
  });

  it('rejects a 75 MB image from both client and server paths', () => {
    const result = checkUploadLimit(
      { size: 75 * MB, mimetype: 'image/jpeg' },
      limits,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('exceeds');
    expect(result.reason).toContain(String(50 * MB));
  });
});

describe('UPLOAD_ALLOWED_MIME_TYPES', () => {
  it('contains only supported media and document MIMEs', () => {
    for (const mimetype of UPLOAD_ALLOWED_MIME_TYPES) {
      expect(
        mimetype.startsWith('image/') ||
          mimetype.startsWith('video/') ||
          mimetype.startsWith('audio/') ||
          mimetype.startsWith('text/') ||
          mimetype === 'application/pdf' ||
          mimetype === 'application/json',
      ).toBe(true);
    }
    for (const mimetype of ['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'application/json']) {
      expect(UPLOAD_ALLOWED_MIME_TYPES.has(mimetype)).toBe(true);
    }
  });
});

describe('shared upload/post media allowlist', () => {
  it('derives the upload allowlist from the shared extension table', () => {
    expect([...UPLOAD_ALLOWED_MIME_TYPES].sort()).toEqual(
      Object.keys(UPLOAD_MIME_EXTENSIONS).sort(),
    );
  });

  it('only accepts postable extensions that uploads also allow', () => {
    for (const mimetype of POSTABLE_MEDIA_MIME_TYPES) {
      expect(UPLOAD_ALLOWED_MIME_TYPES.has(mimetype), mimetype).toBe(true);
    }

    const uploadedPostable = new Set(
      [...POSTABLE_MEDIA_MIME_TYPES].flatMap(
        (mime) => UPLOAD_MIME_EXTENSIONS[mime],
      ),
    );

    expect(new Set(POSTABLE_MEDIA_EXTENSIONS)).toEqual(uploadedPostable);

    for (const extension of POSTABLE_MEDIA_EXTENSIONS) {
      expect(
        validatePostMediaPath(`https://example.com/file.${extension}`),
        extension,
      ).toBe(true);
    }

    // Formats the providers cannot classify (AVIF/BMP/TIFF are image-only
    // paths, WebM/MOV never match the `.mp4` video check) stay upload-only.
    for (const extension of ['avif', 'bmp', 'tif', 'tiff', 'webm', 'mov']) {
      expect(
        hasPostableMediaExtension(`https://example.com/file.${extension}`),
        extension,
      ).toBe(false);
    }

    expect(validatePostMediaPath('https://example.com/file.exe')).toBe(false);
    expect(validatePostMediaPath('https://example.com/file.pdf')).toBe(false);
  });

  it('preserves AVIF, BMP, and TIFF for legacy URL imports while staying upload-allowed', () => {
    expect(URL_IMPORT_MEDIA_MIME_TYPES.has('image/avif')).toBe(true);
    expect(URL_IMPORT_MEDIA_MIME_TYPES.has('image/bmp')).toBe(true);
    expect(URL_IMPORT_MEDIA_MIME_TYPES.has('image/tiff')).toBe(true);
    for (const mimetype of URL_IMPORT_MEDIA_MIME_TYPES) {
      expect(UPLOAD_ALLOWED_MIME_TYPES.has(mimetype), mimetype).toBe(true);
    }
    for (const mimetype of POSTABLE_MEDIA_MIME_TYPES) {
      expect(URL_IMPORT_MEDIA_MIME_TYPES.has(mimetype), mimetype).toBe(true);
    }
    expect(new Set(URL_IMPORT_MEDIA_EXTENSIONS)).toEqual(
      new Set([
        ...POSTABLE_MEDIA_EXTENSIONS,
        ...UPLOAD_MIME_EXTENSIONS['image/avif'],
        ...UPLOAD_MIME_EXTENSIONS['image/bmp'],
        ...UPLOAD_MIME_EXTENSIONS['image/tiff'],
      ]),
    );
    for (const extension of URL_IMPORT_MEDIA_EXTENSIONS) {
      expect(
        hasUrlImportMediaExtension(`https://example.com/file.${extension}`),
        extension,
      ).toBe(true);
      expect(
        validateUrlImportPath(`https://example.com/file.${extension}`),
        extension,
      ).toBe(true);
    }
    for (const extension of ['tif', 'tiff']) {
      expect(
        validatePostMediaPath(`https://example.com/file.${extension}`),
        extension,
      ).toBe(false);
    }
    for (const extension of ['webm', 'mov', 'pdf', 'exe']) {
      expect(
        hasUrlImportMediaExtension(`https://example.com/file.${extension}`),
        extension,
      ).toBe(false);
      expect(
        validateUrlImportPath(`https://example.com/file.${extension}`),
        extension,
      ).toBe(false);
    }
  });
});
