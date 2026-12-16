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

  it('falls back to the add-time folder when a result omits its metadata', () => {
    const saves = collectTransloaditSaves(
      { exported: [result({ addedOrder: '2' })] },
      'folder-current',
      new Map([['2', 'folder-added']])
    );

    expect(saves[0].folderId).toBe('folder-added');
  });

  it('keeps a root-added result at the root after the uploader moves', () => {
    const saves = collectTransloaditSaves(
      { exported: [result({ addedOrder: '0' })] },
      'folder-current',
      new Map([['0', '']])
    );

    expect(saves[0].folderId).toBeUndefined();
  });
});
