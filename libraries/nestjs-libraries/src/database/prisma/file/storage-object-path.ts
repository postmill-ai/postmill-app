import { posix as pathPosix } from 'path';

const HTTP_URL = /^https?:\/\//i;

// RFC 3986 path pchar, plus brackets (WHATWG URLs leave them literal in paths).
// Literal characters such as `+` and `@` must stay literal: org-mounted
// S3-family adapters read the URL pathname verbatim as the object key, so
// escaping them would change the key. Configured prefixes must use this same
// encoding so they match persisted canonical paths.
const STORAGE_PATH_SAFE_CHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:@[\]]$/;

function encodeStoragePathSegment(segment: string): string {
  return Array.from(segment)
    .map((char) => {
      // `%` is the escape marker itself; `?`/`#` would change the URL's
      // query/fragment boundary; whitespace/control/non-ASCII get encoded.
      if (char === '%') return '%25';
      if (STORAGE_PATH_SAFE_CHAR.test(char)) return char;
      return encodeURIComponent(char);
    })
    .join('');
}

function encodeStoragePathSegments(pathname: string): string {
  return pathname.split('/').map(encodeStoragePathSegment).join('/');
}

function stripQueryStringAndFragment(value: string): string {
  const hashIndex = value.indexOf('#');
  const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  return queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
}

function normalizePathSegments(
  rawPath: string,
  allowTrailingSlash: boolean,
  resolveDotSegments: boolean,
): { segments: string[]; trailingSlash: boolean } | null {
  if (rawPath.startsWith('//')) {
    return null;
  }

  const trailingSlash = rawPath.endsWith('/');
  if (trailingSlash && !allowTrailingSlash) {
    return null;
  }

  let body = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (trailingSlash) {
    body = body.slice(0, -1);
  }
  const rawSegments = body === '' ? [] : body.split('/');

  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    if (resolveDotSegments) {
      // Stored rows can be persisted with literal or percent-encoded dot
      // segments (for example `/2026/01/15/./export.png`). Resolve them the
      // same way URL/storage adapters do, but refuse a `..` that would climb
      // above the path root so a row can never alias an unrelated object.
      if (decoded === '.') {
        continue;
      }
      if (decoded === '..') {
        if (segments.length === 0) {
          return null;
        }
        segments.pop();
        continue;
      }
    } else if (decoded === '.' || decoded === '..') {
      return null;
    }
    segments.push(encodeStoragePathSegment(decoded));
  }

  return { segments, trailingSlash };
}

function canonicalizeStorageObjectPathInternal(
  rawPath: string,
  allowTrailingSlash: boolean,
  resolveDotSegments: boolean,
): string | null {
  if (!rawPath || rawPath !== rawPath.trim()) {
    return null;
  }

  const stripped = stripQueryStringAndFragment(rawPath);
  if (!stripped) {
    return null;
  }

  if (HTTP_URL.test(stripped)) {
    const schemeEnd = stripped.indexOf('://');
    const scheme = stripped.slice(0, schemeEnd);
    const rest = stripped.slice(schemeEnd + 3);
    const slashIndex = rest.indexOf('/');
    const authority = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    const rawPathname = slashIndex === -1 ? '/' : rest.slice(slashIndex);
    if (!authority || authority.includes('\\')) {
      return null;
    }

    let origin: string;
    try {
      const parsed = new URL(`${scheme}://${authority}`);
      if (
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash
      ) {
        return null;
      }
      origin = parsed.origin;
    } catch {
      return null;
    }

    const normalized = normalizePathSegments(
      rawPathname,
      allowTrailingSlash,
      resolveDotSegments,
    );
    if (!normalized) {
      return null;
    }
    if (normalized.segments.length === 0) {
      return allowTrailingSlash ? `${origin}/` : null;
    }
    return `${origin}/${normalized.segments.join('/')}${
      normalized.trailingSlash ? '/' : ''
    }`;
  }

  const leadingSlash = stripped.startsWith('/');
  const normalized = normalizePathSegments(
    stripped,
    allowTrailingSlash,
    resolveDotSegments,
  );
  if (!normalized) {
    return null;
  }
  if (normalized.segments.length === 0 && !allowTrailingSlash) {
    return null;
  }
  return `${leadingSlash ? '/' : ''}${normalized.segments.join('/')}${
    normalized.trailingSlash ? '/' : ''
  }`;
}


const STORAGE_URL_PREFIX = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+)([\s\S]*)$/;

/**
 * Collapse dot segments and repeated separators in a storage path while
 * preserving the URL origin, matching the object key both local (path.resolve)
 * and platform-S3 (URL pathname + segment validation) adapters resolve.
 *
 * Platform S3 parses http(s) URLs with the WHATWG URL parser, which also trims
 * leading/trailing C0 controls and treats backslashes as separators for these
 * special schemes before resolving dot segments. Mirror that parse first so a
 * path alias that adapter accepts resolves to the same tracked object spelling.
 */
function normalizeStoragePath(filePath: string): string {
  if (!filePath) {
    return filePath;
  }
  if (/^https?:\/\//i.test(filePath)) {
    try {
      const parsed = new URL(filePath);
      const normalizedPath = pathPosix.normalize(parsed.pathname || '/');
      return `${parsed.origin}${normalizedPath}`;
    } catch {
      // Malformed URL: fall through to the generic path normalization below.
    }
  }
  const url = STORAGE_URL_PREFIX.exec(filePath);
  if (!url) {
    return pathPosix.normalize(filePath);
  }
  const origin = url[1];
  const rawPath = url[2];
  if (!rawPath) {
    return origin;
  }
  const normalizedPath = pathPosix.normalize(
    rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
  );
  return `${origin}${normalizedPath}`;
}

/**
 * Canonical adapter-resolved spelling of a storage path. This is the value a
 * File row should persist: trim surrounding whitespace/C0 controls (WHATWG URL
 * parsing does this for http(s)), strip query/fragment, decode percent escapes,
 * collapse dot/repeated segments, and re-encode URL delimiters only (keeping
 * literal `+`/`@`/etc. that org-mounted S3-family adapters resolve verbatim).
 * Keeping stored rows canonical means later refusal cleanup can match them by
 * object identity instead of by the exact spelling a client happened to submit.
 */
export function canonicalStoragePath(filePath: string): string {
  if (!filePath) {
    return filePath;
  }
  if (/^[\s\u0000-\u0020]*https?:\/\//i.test(filePath)) {
    try {
      const parsed = new URL(filePath);
      let pathname = parsed.pathname || '/';
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // Malformed percent-encoding: adapters reject it; keep the URL pathname.
      }
      pathname = pathPosix.normalize(pathname);
      if (!pathname.startsWith('/')) {
        pathname = `/${pathname}`;
      }
      return `${parsed.origin}${encodeStoragePathSegments(pathname)}`;
    } catch {
      // Malformed URL: fall through to the generic path normalization below.
    }
  }
  const stripped = filePath.trim().split(/[?#]/, 1)[0];
  if (!stripped) {
    return stripped;
  }
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    // Malformed percent-encoding: adapters reject it; keep the stripped path.
  }
  return encodeStoragePathSegments(pathPosix.normalize(decoded));
}

/**
 * Safe storage path for server logs: the canonical query/fragment-stripped
 * spelling, or a placeholder when the input cannot be canonicalized. Never
 * echoes the original signed URL, its query credentials, or fragment.
 */
export function storagePathForLog(filePath: string): string {
  try {
    return canonicalStoragePath(filePath) || '[REDACTED_PATH]';
  } catch {
    return '[REDACTED_PATH]';
  }
}

/**
 * The candidate spellings a storage path may resolve to the same object key.
 * Local and platform-S3 adapters ignore query/fragment, trim surrounding
 * whitespace (platform S3), decode percent escapes, and collapse dot/repeated
 * segments, so a client can submit a tracked object's URL through an alias.
 * Tracking/ownership checks must compare every form before a refusal cleanup is
 * allowed to unlink an object.
 */
export function storagePathVariants(filePath: string): string[] {
  const variants = new Set<string>();
  const add = (value: string) => {
    if (value) {
      variants.add(value);
    }
  };
  const addNormalized = (value: string) => {
    add(value);
    add(normalizeStoragePath(value));
    add(canonicalStoragePath(value));
  };

  const bases = [filePath];
  const trimmed = filePath.trim();
  if (trimmed && trimmed !== filePath) {
    bases.push(trimmed);
  }
  for (const base of bases) {
    add(base);
    const stripped = base.split(/[?#]/, 1)[0];
    addNormalized(stripped);
    if (!stripped) {
      continue;
    }
    try {
      addNormalized(decodeURIComponent(stripped));
    } catch {
      // Malformed percent-encoding: adapters reject it too; keep raw/stripped.
    }
  }
  return [...variants];
}

/**
 * Derive the canonical storage-object identity used by the storage adapters
 * from a client-supplied path or public URL: strip query/fragment, decode
 * percent-encoded path segments once, reject traversal/ambiguous segment
 * shapes, and re-encode each segment with the same pchar-preserving encoding
 * `canonicalStoragePath` uses (keeping RFC 3986 pchar characters such as `@`
 * and `&` literal).
 *
 * Prefixes use the same normalization with a trailing slash allowed.
 */
export function canonicalizeStorageObjectPath(
  rawPath: string,
  options: { allowTrailingSlash?: boolean } = {},
): string | null {
  return canonicalizeStorageObjectPathInternal(
    rawPath,
    options.allowTrailingSlash ?? false,
    false,
  );
}

/**
 * Canonical directory-boundary form of a configured storage public-URL prefix:
 * trim surrounding whitespace, normalize the origin/segments with the shared
 * storage-object canonicalizer, and ensure a trailing slash.
 */
export function canonicalizeStoragePrefix(
  rawPrefix: string | null | undefined,
): string | null {
  const trimmed = rawPrefix?.trim();
  if (!trimmed) return null;
  const canonical = canonicalizeStorageObjectPath(trimmed, {
    allowTrailingSlash: true,
  });
  if (!canonical) return null;
  return canonical.endsWith('/') ? canonical : `${canonical}/`;
}

/**
 * Canonicalize a path already stored on a File row. Unlike a client request,
 * a stored row may contain safe dot segments persisted verbatim by an earlier
 * save-media call; resolve them so the reference guard still recognizes the
 * same storage object. Encoded slashes, invalid encoding, and dot segments
 * that escape the path root are still refused.
 */
export function canonicalizeStoredStorageObjectPath(
  rawPath: string,
): string | null {
  return canonicalizeStorageObjectPathInternal(rawPath, false, true);
}

export interface StorageObjectIdentityOptions {
  /**
   * True when the resolved storage adapter maps a URL or path to its last
   * path segment as the object key (org-mounted S3-family/R2/MediaLocker).
   * Including that basename identity keeps a tracked flat-key object safe when
   * the cleanup request arrives through another configured URL alias or an
   * extra-segment path.
   */
  flatKey?: boolean;
  /**
   * Resolve safe dot segments while canonicalizing (for stored row paths).
   */
  resolveDotSegments?: boolean;
  /**
   * Include every path suffix as a key identity. Stored rows use this so a
   * cleanup request under any configured provider prefix can match the
   * adapter-relative key even when the stored URL uses another prefix shape.
   */
  includeAllSuffixes?: boolean;
}

function storagePathname(canonicalPath: string): string {
  return HTTP_URL.test(canonicalPath)
    ? canonicalPath
        .slice(canonicalPath.indexOf('://') + 3)
        .replace(/^[^/]*/, '')
    : canonicalPath;
}

/**
 * Identity keys used to match a stored File path/thumbnail to a cleanup
 * candidate even when they use different configured storage URL aliases for
 * the same adapter object (for example the frontend upload URL and the direct
 * public/CDN URL). Includes the canonical URL plus the adapter-relative key
 * after each matching configured prefix and after the owning organization
 * segment. For flat-key adapters it also includes the last path segment.
 */
export function storageObjectIdentityKeys(
  rawPath: string,
  canonicalPrefixes: readonly string[],
  orgId?: string,
  options: StorageObjectIdentityOptions = {},
): Set<string> {
  const identities = new Set<string>();
  const canonicalPath = options.resolveDotSegments
    ? canonicalizeStoredStorageObjectPath(rawPath)
    : canonicalizeStorageObjectPath(rawPath);
  if (!canonicalPath) {
    return identities;
  }

  identities.add(`path:${canonicalPath}`);

  const pathname = storagePathname(canonicalPath);
  const segments = pathname.split('/').filter(Boolean);

  if (options.flatKey) {
    const basename = segments[segments.length - 1];
    if (basename) {
      identities.add(`flat:${basename}`);
    }
  }

  // Different configured public aliases (frontend `/uploads/<orgId>/...` and
  // a direct public/CDN URL) can point at the same adapter object. The part
  // after each accepted prefix is the adapter-relative key for both.
  for (const prefix of canonicalPrefixes) {
    if (
      canonicalPath.startsWith(prefix) &&
      canonicalPath.length > prefix.length
    ) {
      identities.add(`key:${canonicalPath.slice(prefix.length)}`);
    }
  }

  // Also relate an alias whose prefix is not org-scoped to the canonical
  // org-scoped form by stripping the owning org segment from the pathname.
  if (orgId) {
    const marker = `/${encodeURIComponent(orgId)}/`;
    const markerIndex = pathname.indexOf(marker);
    if (markerIndex !== -1) {
      const suffix = pathname.slice(markerIndex + marker.length);
      if (suffix) {
        identities.add(`key:${suffix}`);
      }
    }
  }

  if (options.includeAllSuffixes) {
    for (let index = 0; index < segments.length; index += 1) {
      identities.add(`key:${segments.slice(index).join('/')}`);
    }
  }

  return identities;
}

export function unresolvedStorageIdentityKey(): string {
  // Global on purpose: custom storage providers can be shared across
  // organizations, so an uncanonicalizable stored row in one organization must
  // keep refused-import cleanup in every organization from deleting its bytes.
  return 'unresolved';
}

/**
 * Version marker persisted inside every current File.storageIdentityKeys array.
 * Rows without it predate generated-poster identity persistence (including
 * nonempty path/thumbnail-only arrays written by an older replica during a
 * rolling deploy), so refused cleanup fails closed and the boot reconciliation
 * rewrites them with their complete identities before relying on the GIN index.
 */
export const STORAGE_IDENTITY_KEYS_SCHEMA_KEY = 'storage-identity:v2';

/**
 * Identity keys persisted on each File row for its path, thumbnail and
 * metadata.generatedPosterUrl, plus the schema marker used to detect stale
 * rows. Computed from the stored strings at write time (and backfilled for
 * existing rows) so the refusal-cleanup reference guard is a bounded indexed
 * lookup instead of a scan over every File row.
 */
export function generatedPosterUrlFromMetadata(
  metadata: unknown,
): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const value = (metadata as Record<string, unknown>).generatedPosterUrl;
  return typeof value === 'string' && value ? value : null;
}

export function storedStorageIdentityKeys(
  orgId: string,
  rawPath: string | null | undefined,
): string[] {
  if (!rawPath) {
    return [];
  }
  const keys = storageObjectIdentityKeys(rawPath, [], orgId, {
    flatKey: true,
    resolveDotSegments: true,
    includeAllSuffixes: true,
  });
  if (keys.size === 0) {
    // Conservatively fail closed: a stored path that cannot be canonicalized
    // (for example an encoded slash) may still alias a shared storage object,
    // so any cleanup must treat the unresolved row as a potential reference
    // instead of deleting its bytes.
    return [unresolvedStorageIdentityKey()];
  }
  return [...keys];
}

export function storedFileStorageIdentityKeys(
  orgId: string,
  path: string | null | undefined,
  thumbnail?: string | null,
  generatedPosterUrl?: string | null,
): string[] {
  const keys = new Set<string>([STORAGE_IDENTITY_KEYS_SCHEMA_KEY]);
  for (const candidate of [path, thumbnail, generatedPosterUrl]) {
    if (!candidate) continue;
    for (const key of storedStorageIdentityKeys(orgId, candidate)) {
      keys.add(key);
    }
  }
  return [...keys];
}
