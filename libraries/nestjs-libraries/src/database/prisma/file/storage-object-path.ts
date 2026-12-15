const HTTP_URL = /^https?:\/\//i;

function stripQueryStringAndFragment(value: string): string {
  const hashIndex = value.indexOf('#');
  const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  return queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
}

function normalizePathSegments(
  rawPath: string,
  allowTrailingSlash: boolean,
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
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    segments.push(encodeURIComponent(decoded));
  }

  return { segments, trailingSlash };
}

/**
 * Derive the canonical storage-object identity used by the storage adapters
 * from a client-supplied path or public URL: strip query/fragment, decode
 * percent-encoded path segments once, reject traversal/ambiguous segment
 * shapes, and re-encode each segment with the same encoding the platform
 * storage URLs use.
 *
 * Prefixes use the same normalization with a trailing slash allowed.
 */
export function canonicalizeStorageObjectPath(
  rawPath: string,
  options: { allowTrailingSlash?: boolean } = {},
): string | null {
  const allowTrailingSlash = options.allowTrailingSlash ?? false;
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

    const normalized = normalizePathSegments(rawPathname, allowTrailingSlash);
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
  const normalized = normalizePathSegments(stripped, allowTrailingSlash);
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

export interface StorageObjectIdentityOptions {
  /**
   * True when the resolved storage adapter maps a URL or path to its last
   * path segment as the object key (org-mounted S3-family/R2/MediaLocker).
   * Including that basename identity keeps a tracked flat-key object safe when
   * the cleanup request arrives through another configured URL alias or an
   * extra-segment path.
   */
  flatKey?: boolean;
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
  const canonicalPath = canonicalizeStorageObjectPath(rawPath);
  if (!canonicalPath) {
    return identities;
  }

  identities.add(`path:${canonicalPath}`);

  if (options.flatKey) {
    const pathname = HTTP_URL.test(canonicalPath)
      ? canonicalPath.slice(canonicalPath.indexOf('://') + 3).replace(/^[^/]*/, '')
      : canonicalPath;
    const segments = pathname.split('/').filter(Boolean);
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
    const pathname = HTTP_URL.test(canonicalPath)
      ? canonicalPath.slice(canonicalPath.indexOf('://') + 3).replace(/^[^/]*/, '')
      : canonicalPath;
    const marker = `/${encodeURIComponent(orgId)}/`;
    const markerIndex = pathname.indexOf(marker);
    if (markerIndex !== -1) {
      const suffix = pathname.slice(markerIndex + marker.length);
      if (suffix) {
        identities.add(`key:${suffix}`);
      }
    }
  }

  return identities;
}
