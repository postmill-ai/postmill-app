import { describe, expect, it } from 'vitest';
import {
  canonicalStoragePath,
  canonicalizeStorageObjectPath,
  canonicalizeStoragePrefix,
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storageObjectCandidateFlatKeyScopes,
  storageObjectIdentityKeys,
  storedFileStorageIdentityKeys,
} from './storage-object-path';

describe('storage-object-path — canonical identities', () => {
  it('strictly rejects dot segments in request paths but resolves them for stored rows', () => {
    const variant =
      'https://app.example.com/uploads/org-1/2026/01/15/./export.png?v=2';
    expect(canonicalizeStorageObjectPath(variant)).toBeNull();
    expect(canonicalizeStoredStorageObjectPath(variant)).toBe(
      'https://app.example.com/uploads/org-1/2026/01/15/export.png',
    );
  });

  it('resolves safe stored dot segments but refuses traversal above the root', () => {
    expect(
      canonicalizeStoredStorageObjectPath(
        'https://app.example.com/uploads/org-1/2026/01/15/../15/export.png',
      ),
    ).toBe('https://app.example.com/uploads/org-1/2026/01/15/export.png');
    expect(
      canonicalizeStoredStorageObjectPath(
        'https://app.example.com/../org-2/export.png',
      ),
    ).toBeNull();
    expect(
      canonicalizeStoredStorageObjectPath(
        'https://app.example.com/uploads/org-1/a%2Fb.png',
      ),
    ).toBeNull();
  });

  it('matches aliases, flat keys, and stored query/encoded variants through shared identities', () => {
    const aliases = [
      'https://app.example.com/uploads/org-1/',
      'https://cdn.example.com/org-1/',
    ];
    const request = storageObjectIdentityKeys(
      'https://cdn.example.com/org-1/2026/01/15/export.png',
      aliases,
      'org-1',
      { flatKey: true },
    );
    const stored = new Set(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/2026/01/15/./export%2Epng?v=2',
        null,
      ),
    );

    expect([...request].some((key) => stored.has(key))).toBe(true);
  });


  it('keeps equal basenames in different directories and organizations disjoint', () => {
    const keysFor = (orgId: string, path: string) =>
      new Set(
        storedFileStorageIdentityKeys(orgId, path, null).filter(
          (key) => key !== 'storage-identity:v5'
        )
      );

    const orgADirA = keysFor('org-a', '/uploads/org-a/dir-a/shared.png');
    const orgADirB = keysFor('org-a', '/uploads/org-a/dir-b/shared.png');
    const orgBDirA = keysFor('org-b', '/uploads/org-b/dir-a/shared.png');
    const orgBFlatA = keysFor(
      'org-b',
      'https://app.example.com/uploads/org-b/dir-a/shared.png'
    );

    for (const other of [orgADirB, orgBDirA, orgBFlatA]) {
      for (const key of orgADirA) {
        expect(other.has(key)).toBe(false);
      }
    }
    expect([...orgADirA].some((key) => key.startsWith('flat:'))).toBe(false);
    expect([...orgBFlatA].some((key) => key.startsWith('flat:'))).toBe(false);
    expect([...orgADirA].some((key) => key === 'key:shared.png')).toBe(false);
    expect(orgADirA.has('key:org-a:dir-a/shared.png')).toBe(true);
  });

  it('scopes flat-key identities to the concrete provider/origin and only emits them when requested for the adapter', () => {
    const storedA = new Set(
      storedFileStorageIdentityKeys(
        'org-a',
        'https://cdn.example.com/dir1/shared.png',
        null,
        null,
        { storageProviderId: 'cfg-a' }
      ).filter((key) => key !== 'storage-identity:v5')
    );
    expect(
      storedA.has('flat:provider:cfg-a|shared.png')
    ).toBe(true);
    expect(
      storedA.has('flat:url:https://cdn.example.com|shared.png')
    ).toBe(true);
    expect(storageObjectCandidateFlatKeyScopes(
      'https://cdn.example.com/dir2/shared.png',
      'cfg-a'
    )).toEqual(['provider:cfg-a']);
    expect(
      storageObjectCandidateFlatKeyScopes(
        'https://cdn.example.com/dir2/shared.png',
        'cfg-b'
      )
    ).toEqual(['provider:cfg-b']);

    const storedB = new Set(
      storedFileStorageIdentityKeys(
        'org-b',
        'https://other-cdn.example.com/dir1/shared.png',
        null,
        null,
        { storageProviderId: 'cfg-b' }
      ).filter((key) => key !== 'storage-identity:v5')
    );
    for (const key of storedA) {
      expect(storedB.has(key)).toBe(false);
    }
  });

  it('scopes flat-key identities to the concrete bucket so same-origin buckets stay disjoint and bucket aliases still match', () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const configA = {
      type: 'S3',
      bucket: 'bucket-a',
      endpoint,
    };
    const configB = {
      type: 'S3',
      bucket: 'bucket-b',
      endpoint,
    };
    const keysA = new Set(
      storedFileStorageIdentityKeys(
        'org-a',
        `${endpoint}/bucket-a/shared.png`,
        null,
        null,
        { storageProviderId: 'cfg-a', storageConfig: configA }
      ).filter((key) => key.startsWith('flat:'))
    );
    const keysAAlias = new Set(
      storedFileStorageIdentityKeys(
        'org-a',
        `${endpoint}/bucket-a/dir/shared.png`,
        null,
        null,
        { storageProviderId: 'cfg-a', storageConfig: configA }
      ).filter((key) => key.startsWith('flat:'))
    );
    const keysB = new Set(
      storedFileStorageIdentityKeys(
        'org-b',
        `${endpoint}/bucket-b/shared.png`,
        null,
        null,
        { storageProviderId: 'cfg-b', storageConfig: configB }
      ).filter((key) => key.startsWith('flat:'))
    );
    expect(keysA.size).toBeGreaterThan(0);
    for (const key of keysA) {
      expect(keysB.has(key)).toBe(false);
    }
    expect([...keysA].some((key) => keysAAlias.has(key))).toBe(true);

    const candidateA = storageObjectCandidateFlatKeyScopes(
      `${endpoint}/bucket-a/shared.png`,
      null,
      configA
    );
    expect(
      candidateA.some((scope) =>
        keysA.has(`flat:${scope}|shared.png`)
      )
    ).toBe(true);
    expect(
      candidateA.some((scope) =>
        keysB.has(`flat:${scope}|shared.png`)
      )
    ).toBe(false);
    const candidateB = storageObjectCandidateFlatKeyScopes(
      `${endpoint}/bucket-b/shared.png`,
      null,
      configB
    );
    expect(
      candidateB.some((scope) =>
        keysB.has(`flat:${scope}|shared.png`)
      )
    ).toBe(true);
  });

  it('queries the concrete bucket scope alongside the provider scope for resolved candidates', () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const configQ = { type: 'S3', bucket: 'bucket-a', endpoint };
    const configQ2 = { type: 'S3', bucket: 'bucket-a', endpoint };
    const configOther = { type: 'S3', bucket: 'bucket-b', endpoint };
    const storedOrg2 = new Set(
      storedFileStorageIdentityKeys(
        'org-2',
        `${endpoint}/bucket-a/dir/shared.png`,
        null,
        null,
        { storageProviderId: 'Q2', storageConfig: configQ2 }
      ).filter((key) => key.startsWith('flat:'))
    );
    const candidate = storageObjectCandidateFlatKeyScopes(
      `${endpoint}/bucket-a/shared.png`,
      'Q',
      configQ
    );
    expect(candidate).toContain('provider:Q');
    expect(
      candidate.some((scope) =>
        storedOrg2.has(`flat:${scope}|shared.png`)
      )
    ).toBe(true);

    const candidateOther = storageObjectCandidateFlatKeyScopes(
      `${endpoint}/bucket-b/shared.png`,
      'Qb',
      configOther
    );
    expect(
      candidateOther.some((scope) =>
        storedOrg2.has(`flat:${scope}|shared.png`)
      )
    ).toBe(false);

    // Without config metadata a resolved provider stays provider-scoped.
    expect(
      storageObjectCandidateFlatKeyScopes(
        `${endpoint}/bucket-a/shared.png`,
        'Q'
      )
    ).toEqual(['provider:Q']);
  });

  it('scopes each secondary object to its own owning provider', () => {
    const thumbnail = 'https://cdn-q.example.com/dir/thumb.png';
    const keys = new Set(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://cdn-p.example.com/org-1/video.mp4',
        thumbnail,
        null,
        {
          storageProviderId: 'P',
          objectOptions: new Map([
            [thumbnail, { storageProviderId: 'Q' }],
          ]),
        }
      )
    );
    expect(keys.has('flat:provider:P|video.mp4')).toBe(true);
    expect(keys.has('flat:provider:Q|thumb.png')).toBe(true);
    expect(keys.has('flat:provider:P|thumb.png')).toBe(false);
  });

  it('includes generated poster identities and extracts the poster URL from metadata', () => {
    expect(
      generatedPosterUrlFromMetadata({
        generatedPosterUrl:
          'https://app.example.com/uploads/org-1/2026/01/15/./poster.jpg',
      }),
    ).toBe('https://app.example.com/uploads/org-1/2026/01/15/./poster.jpg');
    expect(generatedPosterUrlFromMetadata({ generatedPosterUrl: '' })).toBeNull();
    expect(generatedPosterUrlFromMetadata(null)).toBeNull();

    const keys = storedFileStorageIdentityKeys(
      'org-1',
      'https://app.example.com/uploads/org-1/video.mp4',
      null,
      'https://app.example.com/uploads/org-1/2026/01/15/./poster.jpg',
    );
    expect(keys).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://app.example.com/uploads/org-1/video.mp4',
        'path:https://app.example.com/uploads/org-1/2026/01/15/poster.jpg',
        'key:org-1:video.mp4',
        'key:org-1:2026/01/15/poster.jpg',
      ]),
    );
  });

  it('stamps the current identity schema marker even on path-only rows', () => {
    expect(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/export.png',
        null,
      ),
    ).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://app.example.com/uploads/org-1/export.png',
      ])
    );
  });

  it('marks uncanonicalizable stored paths with a global unresolved marker', () => {
    expect(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/bad%ZZ.png',
        null,
      ),
    ).toEqual(['storage-identity:v5', 'unresolved']);
    expect(
      storedFileStorageIdentityKeys(
        'org-2',
        'https://cdn.example.com/../export.png',
        null,
      ),
    ).toEqual(['storage-identity:v5', 'unresolved']);
  });

  it('keeps RFC 3986 pchar path characters literal in configured prefixes and paths', () => {
    const path = 'https://cdn.example.com/Photos@2024/a&b+c.png';
    expect(canonicalizeStorageObjectPath(path)).toBe(path);
    expect(canonicalizeStorageObjectPath(path)).toBe(canonicalStoragePath(path));
    expect(
      canonicalizeStorageObjectPath('https://cdn.example.com/Photos@2024/', {
        allowTrailingSlash: true,
      }),
    ).toBe('https://cdn.example.com/Photos@2024/');
    expect(
      canonicalizeStoragePrefix('  https://CDN.Example.com/Photos@2024  '),
    ).toBe('https://cdn.example.com/Photos@2024/');
    expect(
      canonicalizeStoragePrefix('https://cdn.example.com/Photos&2025'),
    ).toBe('https://cdn.example.com/Photos&2025/');
  });

  it('collapses empty segments and trailing slashes instead of marking stored paths unresolved', () => {
    expect(canonicalizeStorageObjectPath('https://pub-x.r2.dev//abc.png')).toBe(
      'https://pub-x.r2.dev/abc.png',
    );
    expect(canonicalizeStorageObjectPath('https://example.com/a/')).toBe(
      'https://example.com/a',
    );
    expect(
      canonicalizeStoredStorageObjectPath('/uploads/org-1//dir///a.png/'),
    ).toBe('/uploads/org-1/dir/a.png');

    // Reproductions from KAN-2716: neither trailing-slash external thumbnails
    // nor R2 double-slash paths may trip the global unresolved guard.
    const externalThumb = storedFileStorageIdentityKeys(
      'org1',
      'https://cdn.example.com/org1/a.png',
      'https://example.com/a/',
    );
    expect(externalThumb).not.toContain('unresolved');
    expect(externalThumb).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://cdn.example.com/org1/a.png',
      ]),
    );

    const r2DoubleSlash = storedFileStorageIdentityKeys(
      'org1',
      'https://pub-x.r2.dev//abc.png',
      null,
    );
    expect(r2DoubleSlash).not.toContain('unresolved');
    expect(r2DoubleSlash).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://pub-x.r2.dev/abc.png',
      ]),
    );
  });

  it('ignores external thumbnail and poster URLs outside the org storage prefixes', () => {
    const keys = storedFileStorageIdentityKeys(
      'org-1',
      'https://cdn.example.com/org-1/video.mp4',
      'https://example.com/thumb/',
      'https://cdn.example.com/org-1/poster.jpg',
      { storagePrefixes: ['https://cdn.example.com/org-1/'] },
    );
    expect(keys).not.toContain('unresolved');
    expect(keys.some((key) => key.includes('https://example.com'))).toBe(false);
    expect(keys).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://cdn.example.com/org-1/video.mp4',
        'path:https://cdn.example.com/org-1/poster.jpg',
      ]),
    );

    // A malformed external URL is not a storage object either, while a
    // malformed URL under an owned origin still fails closed as unresolved.
    const malformedExternal = storedFileStorageIdentityKeys(
      'org-1',
      'https://cdn.example.com/org-1/a.png',
      'https://example.com/bad%ZZ.png',
      null,
      { storagePrefixes: ['https://cdn.example.com/org-1/'] },
    );
    expect(malformedExternal).not.toContain('unresolved');

    const malformedOwned = storedFileStorageIdentityKeys(
      'org-1',
      'https://cdn.example.com/org-1/a.png',
      'https://cdn.example.com/org-1/bad%ZZ.png',
      null,
      { storagePrefixes: ['https://cdn.example.com/org-1/'] },
    );
    expect(malformedOwned).toContain('unresolved');
  });

  it('persists retained original TIFF identities and extracts the path from metadata', () => {
    expect(
      originalTiffPathFromMetadata({ originalTiffPath: '/uploads/org-1/scan.tif' })
    ).toBe('/uploads/org-1/scan.tif');
    expect(originalTiffPathFromMetadata({ originalTiffPath: '' })).toBeNull();
    expect(originalTiffPathFromMetadata({ originalTiffPath: 42 })).toBeNull();
    expect(originalTiffPathFromMetadata(null)).toBeNull();

    const keys = new Set(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/scan.png',
        null,
        null,
        {},
        'https://app.example.com/uploads/org-1/./scan.tif'
      )
    );
    expect(keys.has('path:https://app.example.com/uploads/org-1/scan.tif')).toBe(true);
    expect(keys.has('key:org-1:scan.tif')).toBe(true);
  });

  it('persists generated poster identities alongside path and thumbnail', () => {
    const poster =
      'https://app.example.com/uploads/org-1/./2026/01/15/poster.jpg?v=2';
    expect(
      generatedPosterUrlFromMetadata({ generatedPosterUrl: poster })
    ).toBe(poster);
    expect(generatedPosterUrlFromMetadata(null)).toBeNull();
    expect(generatedPosterUrlFromMetadata({})).toBeNull();

    const keys = new Set(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/2026/01/15/video.mp4',
        null,
        poster
      )
    );
    expect(
      keys.has(
        'path:https://app.example.com/uploads/org-1/2026/01/15/poster.jpg'
      )
    ).toBe(true);
  });
});
