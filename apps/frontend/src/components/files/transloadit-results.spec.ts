import { describe, expect, it } from 'vitest';
import { collectTransloaditSaves } from './transloadit-results';

const result = ({
  url = 'https://tmp.transloadit.com/assemblies/assembly-id/export.png',
  name = 'export.png',
  addedOrder = '0',
}: Partial<{ url: string; name: string; addedOrder: string }> = {}) => ({
  url,
  name,
  user_meta: { addedOrder },
});

describe('collectTransloaditSaves', () => {
  it('keeps same-named results that are stored at different paths', () => {
    const saves = collectTransloaditSaves({
      exported: [
        result({
          url: 'https://tmp.transloadit.com/assemblies/assembly-id/first/export.png',
          addedOrder: '0',
        }),
        result({
          url: 'https://tmp.transloadit.com/assemblies/assembly-id/second/export.png',
          addedOrder: '1',
        }),
      ],
    });

    expect(saves.map((save) => save.path)).toEqual([
      'https://tmp.transloadit.com/assemblies/assembly-id/first/export.png',
      'https://tmp.transloadit.com/assemblies/assembly-id/second/export.png',
    ]);
  });

  it('saves a result listed under more than one step only once', () => {
    const shared = result({});

    const saves = collectTransloaditSaves({
      ':original': [shared],
      exported: [shared],
    });

    expect(saves).toHaveLength(1);
    expect(saves[0].path).toBe(shared.url);
  });

  it('falls back to the add-time folder when a result omits folder metadata', () => {
    const saves = collectTransloaditSaves(
      {
        exported: [
          {
            url: 'https://tmp.transloadit.com/assemblies/assembly-id/export.png',
            name: 'export.png',
            user_meta: { addedOrder: '0' },
          },
        ],
      },
      'folder-open-at-completion',
      new Map([[0, 'folder-added-from']])
    );

    expect(saves[0].folderId).toBe('folder-added-from');
  });

  it('treats an add-time empty folder marker as the library root', () => {
    const saves = collectTransloaditSaves(
      {
        exported: [
          {
            url: 'https://tmp.transloadit.com/assemblies/assembly-id/export.png',
            name: 'export.png',
            user_meta: { addedOrder: '0' },
          },
        ],
      },
      'folder-open-at-completion',
      new Map([[0, '']])
    );

    expect(saves[0].folderId).toBeUndefined();
  });

  it('carries the derived name, original name and add order', () => {
    const saves = collectTransloaditSaves({
      exported: [
        result({
          url: 'https://tmp.transloadit.com/assemblies/assembly-id/folder/my-video.mp4',
          name: 'my-video.mp4',
          addedOrder: '7',
        }),
      ],
    });

    expect(saves).toEqual([
      {
        name: 'my-video.mp4',
        originalName: 'my-video.mp4',
        path: 'https://tmp.transloadit.com/assemblies/assembly-id/folder/my-video.mp4',
        order: 7,
      },
    ]);
  });

  it('prefers the add-time folder recorded for a metadata-less result', () => {
    const saves = collectTransloaditSaves(
      { exported: [result({ addedOrder: '2' })] },
      'folder-current',
      new Map([[2, 'folder-a']])
    );

    expect(saves[0].folderId).toBe('folder-a');
  });

  it('keeps a metadata-less root-added result at the root', () => {
    const saves = collectTransloaditSaves(
      { exported: [result({ addedOrder: '2' })] },
      'folder-current',
      new Map([[2, undefined]])
    );

    expect(saves[0].folderId).toBeUndefined();
  });

  it('falls back to the current folder when a result has no add order', () => {
    const saves = collectTransloaditSaves(
      { exported: [{ url: 'https://cdn.test/a.png', name: 'a.png', user_meta: {} }] },
      'folder-current',
      new Map([[0, 'folder-zero']])
    );

    expect(saves[0].folderId).toBe('folder-current');
  });
});
