import { describe, expect, it } from 'vitest';
import {
  canonicalizeStorageObjectPath,
  canonicalizeStoredStorageObjectPath,
  generatedPosterUrlFromMetadata,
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

  it('marks uncanonicalizable stored paths with a global unresolved marker', () => {
    expect(
      storedFileStorageIdentityKeys(
        'org-1',
        'https://app.example.com/uploads/org-1/bad%ZZ.png',
        null,
      ),
    ).toEqual(['unresolved']);
    expect(
      storedFileStorageIdentityKeys(
        'org-2',
        'https://cdn.example.com/../export.png',
        null,
      ),
    ).toEqual(['unresolved']);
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
