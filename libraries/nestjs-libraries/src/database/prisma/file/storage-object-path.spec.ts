import { describe, expect, it } from 'vitest';
import {
  canonicalStoragePath,
  canonicalizeStorageObjectPath,
  canonicalizeStoragePrefix,
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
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
          (key) => key !== 'storage-identity:v3'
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
      ).filter((key) => key !== 'storage-identity:v3')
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
      ).filter((key) => key !== 'storage-identity:v3')
    );
    for (const key of storedA) {
      expect(storedB.has(key)).toBe(false);
    }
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
        'storage-identity:v3',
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
        'storage-identity:v3',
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
    ).toEqual(['storage-identity:v3', 'unresolved']);
    expect(
      storedFileStorageIdentityKeys(
        'org-2',
        'https://cdn.example.com/../export.png',
        null,
      ),
    ).toEqual(['storage-identity:v3', 'unresolved']);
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
