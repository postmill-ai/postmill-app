import { realpathSync } from 'fs';
import { isAbsolute, relative, resolve, sep } from 'path';

/**
 * Media paths arrive from clients as either an absolute http(s) URL or a
 * reference to an uploaded file. Nothing outside the upload root may ever be
 * read from disk, so every local path is resolved here before it reaches a
 * filesystem sink.
 *
 * `resolveUploadPath` is the single guard: shape checks (NUL, `..`), a
 * `path.resolve` + `path.relative` containment check, and a canonical
 * `realpath` check so a symlink planted inside the upload root cannot point
 * outside it.
 */

export const isHttpMediaUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const escapesRoot = (rel: string): boolean =>
  rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);

export const uploadDirectory = (): string =>
  resolve(process.env.UPLOAD_DIRECTORY || './uploads');

const uploadStaticDirectory = (): string =>
  (process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY || 'uploads').replace(
    /^\/+|\/+$/g,
    ''
  );

/**
 * Validate the shape of a client-supplied local path. Rejects NUL bytes and
 * any `..` segment (including percent-encoded forms) before any path is built.
 */
export const assertUploadPathShape = (input: string): string => {
  if (typeof input !== 'string' || !input || input.includes('\0')) {
    throw new Error('Invalid media path');
  }

  const decoded = safeDecode(input);
  if (decoded.includes('\0')) {
    throw new Error('Invalid media path');
  }
  if (decoded.split(/[\\/]+/).includes('..')) {
    throw new Error('Media path escapes the upload directory');
  }

  return decoded;
};

/**
 * The storage key relative to UPLOAD_DIRECTORY. Accepts a filesystem path
 * already inside the root, a public `/uploads/...` path, or a bare key.
 */
export const uploadKeyFromPath = (input: string): string => {
  const decoded = assertUploadPathShape(input);
  const root = uploadDirectory();
  const roots = [root];
  try {
    const realRoot = realpathSync(root);
    if (realRoot !== root) {
      roots.push(realRoot);
    }
  } catch {
    // A missing root is reported by resolveUploadPath's realpath call.
  }

  for (const candidate of roots) {
    const prefix = candidate.endsWith(sep) ? candidate : `${candidate}${sep}`;
    if (decoded === candidate || decoded.startsWith(prefix)) {
      return relative(candidate, decoded).split(sep).join('/');
    }
  }

  const staticDir = uploadStaticDirectory();
  if (staticDir && decoded.startsWith(`/${staticDir}/`)) {
    return decoded.slice(staticDir.length + 2);
  }
  if (staticDir && decoded.startsWith(`${staticDir}/`)) {
    return decoded.slice(staticDir.length + 1);
  }

  return decoded.startsWith('/') ? decoded.slice(1) : decoded;
};

/**
 * Resolve a local media path and prove it stays inside UPLOAD_DIRECTORY.
 * Returns the canonical path that callers must feed to `readFileSync` — never
 * the raw input.
 */
export const resolveUploadPath = (input: string): string => {
  const root = uploadDirectory();
  const resolved = resolve(root, uploadKeyFromPath(input));

  if (escapesRoot(relative(root, resolved))) {
    throw new Error('Media path escapes the upload directory');
  }

  // `path.resolve` does not follow links; canonicalize so a symlink inside the
  // upload root cannot read a file outside it.
  const realRoot = realpathSync(root);
  const realResolved = realpathSync(resolved);
  if (escapesRoot(relative(realRoot, realResolved))) {
    throw new Error('Media path escapes the upload directory');
  }

  return realResolved;
};

/** The public URL for a local upload path, never containing `undefined`. */
export const toPublicUploadUrl = (input: string): string => {
  const key = uploadKeyFromPath(input);
  const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const staticDir = uploadStaticDirectory();
  const publicPath = `/${staticDir}/${key}`;
  return frontendUrl ? `${frontendUrl}${publicPath}` : publicPath;
};
