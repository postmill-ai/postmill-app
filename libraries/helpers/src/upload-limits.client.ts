/**
 * Client-safe upload limits. No process.env access — pure constants so the
 * frontend bundle never drags in server-side env parsing.
 *
 * Server code should import from `@postmill-ai/nestjs-libraries/upload/upload-limits`
 * which layers env overrides on top of these defaults.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const UPLOAD_LIMITS = {
  image: {
    maxBytes: 50 * MB,
  },
  video: {
    maxBytes: 1 * GB,
  },
  audio: {
    maxBytes: 50 * MB,
  },
  document: {
    maxBytes: 50 * MB,
  },
  // Overall multipart cap used as a safe client default.
  maxBytes: 1 * GB,
} as const;

/**
 * The upload allowlist, plus the filename extension each allowed MIME is stored
 * under. This table is the single source of truth for both uploads and post
 * attachments: `UPLOAD_ALLOWED_MIME_TYPES` and the post media extension list are
 * derived from it, so the two cannot drift.
 *
 * Keep an entry's extensions aligned with what `file-type` reports, because the
 * upload pipe rewrites the stored filename to the sniffed extension.
 */
export const UPLOAD_MIME_EXTENSIONS: Record<string, readonly string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/tiff': ['tif', 'tiff'],
  'video/mp4': ['mp4'],
  // MediaRecorder output (mic voiceover recordings): Chrome/Firefox produce
  // webm; file-type sniffs an audio-only webm/opus blob as video/webm, so both
  // spellings must be whitelisted for the upload to survive the pipe.
  'video/webm': ['webm'],
  'audio/webm': ['webm'],
  'audio/mpeg': ['mp3'],
  'audio/mp4': ['m4a'],
  'audio/wav': ['wav'],
  'audio/ogg': ['ogg'],
  // Safari voice recordings and M4A/MOV variants sniff to these; rejecting
  // them dropped mic recordings at the upload pipe.
  'audio/x-m4a': ['m4a'],
  'audio/aac': ['aac'],
  'audio/x-wav': ['wav'],
  'video/quicktime': ['mov'],
  'application/pdf': ['pdf'],
  'text/plain': ['txt'],
  'text/markdown': ['md'],
  'text/csv': ['csv'],
  'text/tab-separated-values': ['tsv'],
  'application/json': ['json'],
};

export const UPLOAD_ALLOWED_MIME_TYPES = new Set(
  Object.keys(UPLOAD_MIME_EXTENSIONS)
);

/**
 * Image/video MIME types that can be attached to a post. This is an explicit
 * subset of the upload allowlist, not every image/video MIME: providers detect
 * video by a `.mp4` extension and send everything else down their image path,
 * so AVIF/BMP/TIFF and WebM/MOV stay upload-only (media library, Designer).
 * Documents and audio are upload-only too: posts embed media, they do not
 * attach files. Per-provider limits (e.g. Lemmy's pict-rs cover processing) are
 * enforced by the provider's `checkValidity`, not here.
 */
export const POSTABLE_MEDIA_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'video/mp4',
]);

/**
 * MIME types accepted by the legacy URL-import entry points (the public
 * `/upload-from-url` route and the agent `upload_from_url` tool). AVIF, BMP,
 * and TIFF remain accepted here for existing API/agent clients even though they
 * are upload-only for post attachments (`POSTABLE_MEDIA_MIME_TYPES`); TIFF is
 * converted to PNG by the import handlers.
 */
export const URL_IMPORT_MEDIA_MIME_TYPES = new Set([
  ...POSTABLE_MEDIA_MIME_TYPES,
  'image/avif',
  'image/bmp',
  'image/tiff',
]);

const extensionsForMimeTypes = (
  mimeTypes: Iterable<string>,
): readonly string[] => [
  ...new Set(
    [...mimeTypes].flatMap((mime) => UPLOAD_MIME_EXTENSIONS[mime] ?? []),
  ),
];

const hasMediaExtension = (
  path: string | undefined | null,
  extensions: Set<string>,
): boolean => {
  if (!path) {
    return false;
  }
  const filename = path.toLowerCase().split('?', 1)[0];
  for (const extension of extensions) {
    if (filename.endsWith(`.${extension}`)) {
      return true;
    }
  }
  return false;
};

/**
 * Filename extensions accepted for post media, derived from the same table as
 * the upload allowlist. Case-insensitive; the path may carry a query string.
 */
export const POSTABLE_MEDIA_EXTENSIONS: readonly string[] =
  extensionsForMimeTypes(POSTABLE_MEDIA_MIME_TYPES);

const POSTABLE_MEDIA_EXTENSION_SET = new Set(POSTABLE_MEDIA_EXTENSIONS);

export function hasPostableMediaExtension(
  path: string | undefined | null,
): boolean {
  return hasMediaExtension(path, POSTABLE_MEDIA_EXTENSION_SET);
}

/**
 * Filename extensions accepted by the legacy URL-import entry points, derived
 * from `URL_IMPORT_MEDIA_MIME_TYPES`.
 */
export const URL_IMPORT_MEDIA_EXTENSIONS: readonly string[] =
  extensionsForMimeTypes(URL_IMPORT_MEDIA_MIME_TYPES);

const URL_IMPORT_MEDIA_EXTENSION_SET = new Set(URL_IMPORT_MEDIA_EXTENSIONS);

export function hasUrlImportMediaExtension(
  path: string | undefined | null,
): boolean {
  return hasMediaExtension(path, URL_IMPORT_MEDIA_EXTENSION_SET);
}

export interface UploadLimitCheckFile {
  size: number;
  mimetype: string;
}

/**
 * Per-category byte cap for an allowed MIME type. PDFs and the text/JSON
 * document types share the document limit; everything else that is not an
 * image or video is audio.
 */
export function uploadMaxBytesFor(
  mimetype: string,
  limits: Record<'image' | 'video' | 'audio' | 'document', { maxBytes: number }> = UPLOAD_LIMITS
): number {
  if (mimetype.startsWith('image/')) return limits.image.maxBytes;
  if (mimetype.startsWith('video/')) return limits.video.maxBytes;
  if (
    mimetype === 'application/pdf' ||
    mimetype === 'application/json' ||
    mimetype.startsWith('text/')
  ) {
    return limits.document.maxBytes;
  }
  return limits.audio.maxBytes;
}

/**
 * Shared limit check used by the client-side Uppy pre-processor. Passes an
 * explicit `limits` object (fetched from `/files/limits`) or falls back to the
 * pure defaults above.
 */
export function checkUploadLimit(
  file: UploadLimitCheckFile,
  limits = UPLOAD_LIMITS
): { ok: boolean; reason?: string } {
  if (!UPLOAD_ALLOWED_MIME_TYPES.has(file.mimetype)) {
    return { ok: false, reason: 'Unsupported file type.' };
  }

  const maxBytes = uploadMaxBytesFor(file.mimetype, limits);

  if (file.size > maxBytes) {
    return {
      ok: false,
      reason: `File size exceeds the maximum allowed size of ${maxBytes} bytes.`,
    };
  }

  return { ok: true };
}
