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
  const trailingSlash = rawPath.endsWith('/');
  let body = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  // Adapters treat repeated separators and a trailing slash as equivalent to
  // the collapsed path (WHATWG/R2 basename extraction, posix path.normalize),
  // so collapse empty segments instead of declaring the stored row
  // uncanonicalizable. Keep the resolved prefix shape via allowTrailingSlash.
  if (trailingSlash) {
    body = body.replace(/\/+$/, '');
  }
  const rawSegments = body === '' ? [] : body.split('/');

  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    if (rawSegment === '') {
      continue;
    }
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

  return { segments, trailingSlash: allowTrailingSlash && trailingSlash };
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
   * Concrete storage scopes for flat-key identities (for example
   * `provider:<configId>` or `url:<origin>`). Callers that know the owning
   * provider config use a provider scope so equal basenames in two buckets on
   * the same origin cannot alias; cleanup requests and legacy rows without a
   * config fall back to the origin/directory scope. Stored rows with a known
   * provider also carry the origin scope so organization-erasure tasks (which
   * only know the bucket snapshot, not the config id) can still find them.
   */
  flatKeyScopes?: readonly string[];
  /**
   * Concrete provider config whose bucket holds the object, when known. Scopes
   * the org-relative alias key to that provider so two buckets under the same
   * org cannot alias through an equal org-relative suffix.
   */
  storageProviderId?: string | null;
  /**
   * Persist the org-only alias key alongside the provider-scoped one for
   * stored rows so organization erasure (which has only the bucket snapshot,
   * not a config id) can still resolve a shared-bucket reference. Candidate
   * lookups with a resolved provider must leave this false.
   */
  includeLegacyAliasKey?: boolean;
  /**
   * Resolve safe dot segments while canonicalizing (for stored row paths).
   */
  resolveDotSegments?: boolean;
  /**
   * @deprecated Every path suffix is no longer persisted: unscoped basename and
   * suffix identities over-matched unrelated objects in different directories
   * and organizations (KAN-2486). Alias matching uses the org-scoped relative
   * key below, and flat-key adapters use their own scoped basename identity.
   */
  includeAllSuffixes?: boolean;
}

/**
 * Concrete storage configuration fields needed to derive a bucket-scoped
 * flat-key identity. These are the same metadata persisted on a cleanup task
 * snapshot, so a stored row and an organization-erasure task resolve to the
 * same scope for the same bucket and stay distinct for two buckets that share
 * one endpoint origin.
 */
export interface StorageConfigIdentityMetadata {
  type?: string | null;
  bucket?: string | null;
  endpoint?: string | null;
  publicUrl?: string | null;
  region?: string | null;
}

export interface StoredStorageObjectIdentityOptions {
  /**
   * StorageProviderConfig holding this object's bytes, when known. Scopes this
   * object's flat-key and org-alias identities to that concrete provider so
   * equal basenames in another bucket/organization are not treated as the same
   * object.
   */
  storageProviderId?: string | null;
  /**
   * Concrete provider config metadata for the same object. Adds a
   * bucket/endpoint-scoped flat-key identity so organization erasure (which
   * has the task snapshot, not the config id) can still resolve a reference in
   * the same bucket without matching another bucket on the same origin.
   */
  storageConfig?: StorageConfigIdentityMetadata | null;
  /**
   * Whether this object's owning adapter maps paths to a flat basename key.
   * Defaults to the provider type rule (LOCAL and platform S3 are not flat).
   */
  flatKey?: boolean;
  /**
   * True when the owning config metadata or secondary owner could not be
   * resolved. Persist only the global unresolved guard (without the v5 schema
   * marker) so cleanup fails closed and boot reconciliation retries the row
   * instead of accepting weaker provider/path-only scopes.
   */
  unresolved?: boolean;
  /**
   * Canonical directory prefixes for objects owned by the organization. A
   * secondary thumbnail or generated-poster URL outside every prefix is an
   * external reference, not a storage object, so it contributes no identity
   * key and cannot trip the unresolved guard.
   */
  storagePrefixes?: readonly string[];
}

export interface StoredStorageIdentityOptions extends StoredStorageObjectIdentityOptions {
  /**
   * Per-object ownership overrides keyed by the exact candidate path. A File
   * row's thumbnail or generated poster can remain on the source provider after
   * a cross-provider move, so it must not inherit the primary provider scope.
   */
  objectOptions?:
    | ReadonlyMap<string, StoredStorageObjectIdentityOptions>
    | Record<string, StoredStorageObjectIdentityOptions>;
}

function storagePathname(canonicalPath: string): string {
  return HTTP_URL.test(canonicalPath)
    ? canonicalPath
        .slice(canonicalPath.indexOf('://') + 3)
        .replace(/^[^/]*/, '')
    : canonicalPath;
}

function canonicalOrigin(canonicalPath: string): string | null {
  if (!HTTP_URL.test(canonicalPath)) return null;
  try {
    return new URL(canonicalPath).origin;
  } catch {
    return null;
  }
}

function canonicalDirectory(canonicalPath: string): string {
  const pathname = storagePathname(canonicalPath);
  const lastSlash = pathname.lastIndexOf('/');
  const directory = lastSlash <= 0 ? '' : pathname.slice(0, lastSlash);
  const origin = canonicalOrigin(canonicalPath);
  return origin ? `${origin}${directory}` : directory || '/';
}

/** Concrete configured provider scope for flat-key identities. */
export function providerFlatKeyScope(providerId: string): string {
  return `provider:${encodeURIComponent(providerId)}`;
}

function originFlatKeyScope(canonicalPath: string): string {
  const origin = canonicalOrigin(canonicalPath);
  return origin
    ? `url:${origin}`
    : `dir:${canonicalDirectory(canonicalPath)}`;
}

function normalizeFlatKeyScopeLocation(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (HTTP_URL.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const pathname = url.pathname.replace(/\/+$/, '');
      return `${url.origin}${pathname}`;
    } catch {
      return trimmed.replace(/\/+$/, '');
    }
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

/**
 * Concrete bucket scope for flat-key identities, derived from the owning
 * config/snapshot rather than only the endpoint origin. Two path-style buckets
 * sharing one origin (`.../bucket-a` and `.../bucket-b`) therefore never alias
 * even after the config row is gone at organization-erasure cleanup time.
 */
export function bucketFlatKeyScope(
  metadata: StorageConfigIdentityMetadata,
): string | null {
  const bucket = metadata.bucket?.trim();
  if (!bucket) return null;
  const type = (metadata.type ?? '').trim().toLowerCase();
  const location =
    normalizeFlatKeyScopeLocation(metadata.endpoint) ??
    normalizeFlatKeyScopeLocation(metadata.publicUrl) ??
    normalizeFlatKeyScopeLocation(metadata.region) ??
    '';
  return `bucket:${encodeURIComponent(type)}:${encodeURIComponent(location)}:${encodeURIComponent(bucket)}`;
}

/**
 * Provider-type rule mirroring the adapter behavior: LOCAL and the platform S3
 * base adapter keep tenant/path-relative keys; org-mounted S3-family, R2 and
 * MediaLocker adapters reduce a path to its basename. Unknown types stay
 * conservative (flat) so a tracked object is not unlinked.
 */
export function storageProviderTypeUsesFlatKey(
  providerType: string | null | undefined,
  storageProviderId: string | null | undefined,
): boolean {
  const normalized = (providerType ?? '').trim().toUpperCase();
  if (normalized === 'LOCAL') return false;
  if (normalized === 'S3' && !storageProviderId) return false;
  return true;
}

function firstPathSegment(canonicalPath: string): string | null {
  const pathname = storagePathname(canonicalPath);
  return pathname.split('/').filter(Boolean)[0] ?? null;
}

function pathStyleBucketScope(
  canonicalPath: string,
  bucket: string,
): string | null {
  const origin = canonicalOrigin(canonicalPath);
  if (!origin) return null;
  const first = firstPathSegment(canonicalPath);
  if (!first) return null;
  let decoded = first;
  try {
    decoded = decodeURIComponent(first);
  } catch {
    // Keep the canonical encoded segment when it cannot be decoded.
  }
  if (decoded !== bucket) return null;
  if (storagePathname(canonicalPath).split('/').filter(Boolean).length < 2) {
    return null;
  }
  return `urlbucket:${origin}/${first}`;
}

/**
 * Legacy/path-derived flat scopes used when no bucket metadata is available
 * (for example test doubles or rows written before config metadata existed).
 * The first path segment plus origin distinguishes path-style buckets; the
 * origin fallback preserves alias matching for rows without concrete bucket
 * metadata. Callers that know bucket metadata never pass the origin fallback.
 */
function legacyPathFlatKeyScopes(canonicalPath: string): string[] {
  const origin = canonicalOrigin(canonicalPath);
  if (!origin) {
    return [`dir:${canonicalDirectory(canonicalPath)}`];
  }
  const first = firstPathSegment(canonicalPath);
  const scopes: string[] = [];
  if (first && storagePathname(canonicalPath).split('/').filter(Boolean).length >= 2) {
    scopes.push(`urlbucket:${origin}/${first}`);
  }
  scopes.push(`url:${origin}`);
  return scopes;
}

/**
 * Platform local/S3 upload paths are tenant-partitioned, so their directory is
 * part of the object key even for adapters that otherwise use flat keys. Keep
 * their default flat identity directory-scoped instead of origin-scoped.
 */
function isPlatformUploadPath(canonicalPath: string, orgId?: string): boolean {
  const pathname = storagePathname(canonicalPath);
  if (pathname.startsWith('/uploads/')) return true;
  if (!orgId) return false;
  const marker = `/${encodeURIComponent(orgId)}/`;
  return pathname.startsWith(marker);
}

function storedFlatKeyScopes(
  canonicalPath: string,
  orgId: string,
  options: StoredStorageObjectIdentityOptions,
): string[] {
  const storageProviderId = options.storageProviderId ?? null;
  const config = options.storageConfig ?? null;
  const flatKey =
    options.flatKey ??
    storageProviderTypeUsesFlatKey(config?.type, storageProviderId);
  if (!flatKey) return [];
  if (!storageProviderId && !config && isPlatformUploadPath(canonicalPath, orgId)) {
    // Platform local/S3 rows use the tenant/path-relative object key, not a
    // flat basename; omit flat identities entirely for adapters that do not
    // use flat keys.
    return [];
  }
  const scopes = new Set<string>();
  if (storageProviderId) {
    scopes.add(providerFlatKeyScope(storageProviderId));
  }
  const bucketScope = config ? bucketFlatKeyScope(config) : null;
  if (bucketScope) {
    scopes.add(bucketScope);
    if (config?.bucket) {
      const pathBucket = pathStyleBucketScope(canonicalPath, config.bucket);
      if (pathBucket) scopes.add(pathBucket);
    }
  } else {
    for (const scope of legacyPathFlatKeyScopes(canonicalPath)) {
      scopes.add(scope);
    }
  }
  return [...scopes];
}

/**
 * Flat-key scopes for a cleanup/reference candidate. A resolved provider
 * config queries its concrete provider scope plus the bucket/endpoint scope
 * derived from that config's metadata, so objects in the same concrete bucket
 * still match even when another organization reads/writes them through a
 * distinct config id, while two buckets on the same origin stay disjoint.
 * Callers without provider config metadata (legacy rows, erasure tasks, test
 * doubles) use the task's bucket/endpoint metadata when present, otherwise the
 * path-derived bucket/origin scope; a provider id without config metadata
 * stays restricted to that provider scope.
 */
export function storageObjectCandidateFlatKeyScopes(
  rawPath: string,
  storageProviderId?: string | null,
  storageConfig?: StorageConfigIdentityMetadata | null,
): string[] {
  const scopes = new Set<string>();
  if (storageProviderId) {
    scopes.add(providerFlatKeyScope(storageProviderId));
  }
  const bucketScope = storageConfig ? bucketFlatKeyScope(storageConfig) : null;
  if (bucketScope) {
    scopes.add(bucketScope);
    const canonicalPath =
      canonicalizeStorageObjectPath(rawPath) ??
      canonicalizeStoredStorageObjectPath(rawPath);
    if (canonicalPath && storageConfig?.bucket) {
      const pathBucket = pathStyleBucketScope(
        canonicalPath,
        storageConfig.bucket
      );
      if (pathBucket) scopes.add(pathBucket);
    }
    return [...scopes];
  }
  if (storageProviderId && !storageConfig) {
    return [...scopes];
  }
  const canonicalPath =
    canonicalizeStorageObjectPath(rawPath) ??
    canonicalizeStoredStorageObjectPath(rawPath);
  if (!canonicalPath) return [...scopes];
  for (const scope of legacyPathFlatKeyScopes(canonicalPath)) {
    scopes.add(scope);
  }
  return [...scopes];
}

function scopedFlatIdentity(scope: string, basename: string): string {
  // `|` is percent-encoded by encodeStoragePathSegment, so it cannot appear in
  // a canonical basename and the scope/value split is unambiguous.
  return `flat:${scope}|${basename}`;
}

/**
 * Identity keys used to match a stored File path/thumbnail to a cleanup
 * candidate even when they use different configured storage URL aliases for
 * the same adapter object (for example the frontend upload URL and the direct
 * public/CDN URL). Includes the canonical URL, the org-scoped relative key
 * after the owning organization segment, and (for flat-key adapters) a
 * provider/origin-scoped basename identity. No unscoped basename or arbitrary
 * path suffix is emitted: those aliased unrelated objects across directories
 * and organizations (KAN-2486).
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
      const scopes =
        options.flatKeyScopes !== undefined
          ? options.flatKeyScopes
          : [originFlatKeyScope(canonicalPath)];
      for (const scope of scopes) {
        identities.add(scopedFlatIdentity(scope, basename));
      }
    }
  }

  // Different configured public aliases (frontend `/uploads/<orgId>/...` and
  // a direct public/CDN URL) can point at the same adapter object. Their
  // common identity is the relative key after the owning org segment, scoped
  // by that org id so two organizations' equal basenames never collide.
  if (orgId) {
    const marker = `/${encodeURIComponent(orgId)}/`;
    const markerIndex = pathname.indexOf(marker);
    if (markerIndex !== -1) {
      const suffix = pathname.slice(markerIndex + marker.length);
      if (suffix) {
        const orgKey = `key:${encodeURIComponent(orgId)}:${suffix}`;
        if (options.storageProviderId) {
          identities.add(
            `key:${providerFlatKeyScope(options.storageProviderId)}|${encodeURIComponent(orgId)}:${suffix}`,
          );
          if (options.includeLegacyAliasKey) {
            identities.add(orgKey);
          }
        } else {
          identities.add(orgKey);
        }
      }
    }
  } else {
    for (const prefix of canonicalPrefixes) {
      if (
        canonicalPath.startsWith(prefix) &&
        canonicalPath.length > prefix.length
      ) {
        identities.add(
          `key:${encodeURIComponent(prefix)}:${canonicalPath.slice(prefix.length)}`,
        );
      }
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
 * v5 extends the v4 scoped identity format (flat-key identities scoped to the
 * concrete bucket, each secondary object scoped to its own owning provider
 * config, with no unscoped basename or every-suffix keys; KAN-2486) by
 * persisting the retained legacy-TIFF identity from metadata.originalTiffPath
 * (KAN-2822). Rows without it (including v2/v3/v4 rows written by an older
 * replica during a rolling deploy) fail cleanup closed and the boot
 * reconciliation rewrites them with their complete v5 identities before
 * relying on the GIN index.
 */
export const STORAGE_IDENTITY_KEYS_SCHEMA_KEY = 'storage-identity:v5';

/**
 * Identity keys persisted on each File row for its path, thumbnail,
 * metadata.generatedPosterUrl and metadata.originalTiffPath, plus the schema
 * marker used to detect stale rows. Computed from the stored strings at write
 * time (and backfilled for existing rows) so the refusal-cleanup reference
 * guard is a bounded indexed lookup instead of a scan over every File row.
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

/**
 * Legacy TIFF bytes retained after the boot backfill converted a row to PNG
 * (KAN-2744 / KAN-2822). The original object stays owned by the row so file
 * delete, retention purge, organization erasure and the storage-reference
 * guard all keep tracking it.
 */
export function originalTiffPathFromMetadata(
  metadata: unknown,
): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const value = (metadata as Record<string, unknown>).originalTiffPath;
  return typeof value === 'string' && value ? value : null;
}

function objectIdentityOptionsFor(
  options: StoredStorageIdentityOptions,
  candidate: string,
): StoredStorageObjectIdentityOptions {
  const map = options.objectOptions;
  if (!map) return options;
  const entry =
    map instanceof Map
      ? map.get(candidate)
      : (map as Record<string, StoredStorageObjectIdentityOptions>)[candidate];
  if (!entry) return options;
  return {
    storageProviderId:
      entry.storageProviderId !== undefined
        ? entry.storageProviderId
        : options.storageProviderId,
    storageConfig:
      entry.storageConfig !== undefined
        ? entry.storageConfig
        : options.storageConfig,
    flatKey: entry.flatKey !== undefined ? entry.flatKey : options.flatKey,
    unresolved:
      entry.unresolved !== undefined ? entry.unresolved : options.unresolved,
    storagePrefixes:
      entry.storagePrefixes !== undefined
        ? entry.storagePrefixes
        : options.storagePrefixes,
  };
}

export function storedStorageIdentityKeys(
  orgId: string,
  rawPath: string | null | undefined,
  options: StoredStorageObjectIdentityOptions = {},
): string[] {
  if (!rawPath) {
    return [];
  }
  if (options.unresolved) {
    return [unresolvedStorageIdentityKey()];
  }
  const canonicalPath = canonicalizeStoredStorageObjectPath(rawPath);
  if (!canonicalPath) {
    // Conservatively fail closed: a stored path that cannot be canonicalized
    // (for example an encoded slash) may still alias a shared storage object,
    // so any cleanup must treat the unresolved row as a potential reference
    // instead of deleting its bytes.
    return [unresolvedStorageIdentityKey()];
  }
  const config = options.storageConfig ?? null;
  const flatKeyScopes = storedFlatKeyScopes(canonicalPath, orgId, options);
  const keys = storageObjectIdentityKeys(rawPath, [], orgId, {
    flatKey:
      options.flatKey !== undefined
        ? options.flatKey
        : storageProviderTypeUsesFlatKey(config?.type, options.storageProviderId),
    resolveDotSegments: true,
    flatKeyScopes,
    storageProviderId: options.storageProviderId,
    includeLegacyAliasKey: true,
  });
  if (keys.size === 0) {
    return [unresolvedStorageIdentityKey()];
  }
  return [...keys];
}

function secondaryPathIsExternalReference(
  rawPath: string,
  canonicalPrefixes: readonly string[],
): boolean {
  if (!canonicalPrefixes.length) return false;
  const trimmed = rawPath.trim();
  if (!HTTP_URL.test(trimmed)) return false;
  const canonical = canonicalizeStoredStorageObjectPath(rawPath);
  if (canonical) {
    return !canonicalPrefixes.some(
      (prefix) =>
        canonical.startsWith(prefix) && canonical.length > prefix.length,
    );
  }
  // A malformed URL still fails closed as unresolved when its origin belongs
  // to one of the organization's configured storage prefixes. An unrelated
  // external origin is not a storage object at all.
  try {
    const origin = new URL(trimmed).origin;
    return !canonicalPrefixes.some((prefix) => {
      if (!HTTP_URL.test(prefix)) return false;
      try {
        return new URL(prefix).origin === origin;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function storedFileStorageIdentityKeys(
  orgId: string,
  path: string | null | undefined,
  thumbnail?: string | null,
  generatedPosterUrl?: string | null,
  options: StoredStorageIdentityOptions = {},
  originalTiffPath?: string | null,
): string[] {
  if (options.unresolved) {
    return [unresolvedStorageIdentityKey()];
  }
  const canonicalPrefixes = (options.storagePrefixes ?? [])
    .map((prefix) => canonicalizeStoragePrefix(prefix))
    .filter((prefix): prefix is string => !!prefix);
  const keys = new Set<string>([STORAGE_IDENTITY_KEYS_SCHEMA_KEY]);
  const candidates: Array<{ value: string | null | undefined; secondary: boolean }> = [
    { value: path, secondary: false },
    { value: thumbnail, secondary: true },
    { value: generatedPosterUrl, secondary: true },
    { value: originalTiffPath, secondary: true },
  ];
  for (const { value: candidate, secondary } of candidates) {
    if (!candidate) continue;
    const objectOptions = objectIdentityOptionsFor(options, candidate);
    if (objectOptions.unresolved) {
      return [unresolvedStorageIdentityKey()];
    }
    if (
      secondary &&
      secondaryPathIsExternalReference(candidate, canonicalPrefixes)
    ) {
      continue;
    }
    for (const key of storedStorageIdentityKeys(
      orgId,
      candidate,
      objectOptions,
    )) {
      keys.add(key);
    }
  }
  return [...keys];
}
