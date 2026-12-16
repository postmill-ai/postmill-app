import { describe, it, expect } from 'vitest';
import { ancestorsOf, folderPathSegments, resolveFolderPath, type FolderItem } from './folder.utils';

const folder = (
  id: string,
  name: string,
  parentId: string | null,
  children: FolderItem[] = []
): FolderItem => ({
  id,
  name,
  color: null,
  parentId,
  children,
  _count: { files: 0, children: children.length },
});

const TREE: FolderItem[] = [
  folder('d1', 'Brand assets', null, [
    folder('d1a', 'Logos', 'd1', [folder('d1a1', 'Dark', 'd1a')]),
  ]),
  folder('d2', 'Campaigns', null),
];

// Folder creation doesn't enforce sibling-name uniqueness, so both "Launch"
// folders are reachable only by id.
const DUPLICATE_SIBLINGS: FolderItem[] = [
  folder('dup-parent', 'Campaigns', null, [
    folder('dup-a', 'Launch', 'dup-parent'),
    folder('dup-b', 'Launch', 'dup-parent', [
      folder('dup-b1', 'Launch', 'dup-b'),
    ]),
  ]),
];

describe('ancestorsOf', () => {
  it('returns the root→leaf chain for a nested folder', () => {
    expect(ancestorsOf(TREE, 'd1a1').map(f => f.name)).toEqual([
      'Brand assets',
      'Logos',
      'Dark',
    ]);
  });

  it('returns just the folder itself at the top level', () => {
    expect(ancestorsOf(TREE, 'd2').map(f => f.name)).toEqual(['Campaigns']);
  });

  it('is empty at the root and for an unknown id', () => {
    expect(ancestorsOf(TREE, null)).toEqual([]);
    expect(ancestorsOf(TREE, 'gone')).toEqual([]);
  });
});

describe('folderPathSegments', () => {
  it('uses names when every level is unambiguous', () => {
    expect(folderPathSegments(TREE, 'd1a1')).toEqual([
      'Brand assets',
      'Logos',
      'Dark',
    ]);
  });

  it('uses an id for a folder whose sibling name is shared', () => {
    expect(folderPathSegments(DUPLICATE_SIBLINGS, 'dup-a')).toEqual([
      'Campaigns',
      'dup-a',
    ]);
    expect(folderPathSegments(DUPLICATE_SIBLINGS, 'dup-b')).toEqual([
      'Campaigns',
      'dup-b',
    ]);
  });

  it('keeps a unique name below an ambiguous level', () => {
    expect(folderPathSegments(DUPLICATE_SIBLINGS, 'dup-b1')).toEqual([
      'Campaigns',
      'dup-b',
      'Launch',
    ]);
  });

  it('is empty at the root', () => {
    expect(folderPathSegments(TREE, null)).toEqual([]);
  });
});

describe('resolveFolderPath', () => {
  it('resolves name segments to the deepest folder id', () => {
    expect(resolveFolderPath(TREE, ['Brand assets', 'Logos', 'Dark'])).toBe('d1a1');
    expect(resolveFolderPath(TREE, ['Brand assets'])).toBe('d1');
  });

  it('resolves an id segment to that exact sibling', () => {
    expect(resolveFolderPath(DUPLICATE_SIBLINGS, ['Campaigns', 'dup-b'])).toBe('dup-b');
    expect(resolveFolderPath(DUPLICATE_SIBLINGS, ['Campaigns', 'dup-a'])).toBe('dup-a');
  });

  it('keeps resolving a legacy name-only path to the first match', () => {
    expect(resolveFolderPath(DUPLICATE_SIBLINGS, ['Campaigns', 'Launch'])).toBe('dup-a');
  });

  it('is null for the root and for a path that no longer exists', () => {
    expect(resolveFolderPath(TREE, [])).toBeNull();
    expect(resolveFolderPath(TREE, ['Brand assets', 'Renamed'])).toBeNull();
    // A name that exists deeper but not at this level does not match.
    expect(resolveFolderPath(TREE, ['Logos'])).toBeNull();
  });

  it('round-trips with folderPathSegments for duplicate siblings', () => {
    expect(resolveFolderPath(DUPLICATE_SIBLINGS, folderPathSegments(DUPLICATE_SIBLINGS, 'dup-b'))).toBe('dup-b');
    expect(resolveFolderPath(DUPLICATE_SIBLINGS, folderPathSegments(DUPLICATE_SIBLINGS, 'dup-b1'))).toBe('dup-b1');
  });

  it('round-trips with ancestorsOf', () => {
    const path = ancestorsOf(TREE, 'd1a').map(f => f.name);
    expect(resolveFolderPath(TREE, path)).toBe('d1a');
  });
});
