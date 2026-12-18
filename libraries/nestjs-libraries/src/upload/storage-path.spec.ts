import { describe, expect, it } from 'vitest';
import { isStoragePathWithinPrefixes } from './storage-path';

const orgPrefixes = [
  '/uploads/org-1/',
  'https://app.example.com/uploads/org-1/',
  'https://cdn.example.com/org-1/',
];

describe('isStoragePathWithinPrefixes', () => {
  it('accepts absolute and relative paths inside the org namespace', () => {
    expect(
      isStoragePathWithinPrefixes('https://app.example.com/uploads/org-1/a.png', orgPrefixes),
    ).toBe(true);
    expect(isStoragePathWithinPrefixes('/uploads/org-1/a.png', orgPrefixes)).toBe(true);
    expect(
      isStoragePathWithinPrefixes('https://cdn.example.com/org-1/2026/a.png?version=2', orgPrefixes),
    ).toBe(true);
  });

  it('rejects another org or a shared root that merely shares a prefix', () => {
    expect(
      isStoragePathWithinPrefixes('https://app.example.com/uploads/org-2/a.png', orgPrefixes),
    ).toBe(false);
    expect(
      isStoragePathWithinPrefixes('https://app.example.com/uploads/org-10/a.png', orgPrefixes),
    ).toBe(false);
    expect(isStoragePathWithinPrefixes('/uploads/a.png', orgPrefixes)).toBe(false);
    expect(
      isStoragePathWithinPrefixes('https://app.example.com/uploads/org-1', orgPrefixes),
    ).toBe(false);
  });

  it('rejects raw and percent-encoded traversal out of the namespace', () => {
    expect(
      isStoragePathWithinPrefixes('/uploads/org-1/../org-2/a.png', orgPrefixes),
    ).toBe(false);
    expect(
      isStoragePathWithinPrefixes('/uploads/org-1/%2e%2e/org-2/a.png', orgPrefixes),
    ).toBe(false);
    expect(
      isStoragePathWithinPrefixes('/uploads/org-1/%2e%2e%2Forg-2/a.png', orgPrefixes),
    ).toBe(false);
    expect(
      isStoragePathWithinPrefixes('/uploads/org-1/%5c..%5corg-2/a.png', orgPrefixes),
    ).toBe(false);
  });

  it('allows a BYO provider root because that provider is bound to the org', () => {
    expect(
      isStoragePathWithinPrefixes('https://byo.example.com/key.png', ['https://byo.example.com/']),
    ).toBe(true);
  });

  it('accepts raw spellings that canonicalize to an owned prefix', () => {
    expect(
      isStoragePathWithinPrefixes(
        '  https://CDN.Example.com/org-1/a.png  ',
        ['https://cdn.example.com/org-1/'],
      ),
    ).toBe(true);
  });

  it('matches pchar path characters in configured prefixes', () => {
    expect(
      isStoragePathWithinPrefixes(
        'https://CDN.Example.com/Photos@2024/export.png',
        ['https://cdn.example.com/Photos@2024'],
      ),
    ).toBe(true);
    expect(
      isStoragePathWithinPrefixes(
        'https://cdn.example.com/Photos&2025/export.png',
        ['https://cdn.example.com/Photos&2025/'],
      ),
    ).toBe(true);
  });
});
