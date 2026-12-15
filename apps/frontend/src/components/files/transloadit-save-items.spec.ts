import { describe, expect, it } from 'vitest';
import { collectSaveMediaItems, toSaveMediaBody } from './transloadit-save-items';

// The shape Transloadit returns under `result.transloadit[0].results`: step
// name → output files, each carrying the Uppy metadata from upload.
const ASSEMBLY_RESULTS = {
  ':original': [
    {
      url: 'https://cdn.example.com/uploads/asset.jpg',
      name: 'asset.jpg',
      user_meta: { addedOrder: 1, folderId: 'folder-1' },
    },
  ],
  resized: [
    {
      url: 'https://cdn.example.com/uploads/asset-1000.jpg',
      name: 'asset.jpg',
      user_meta: { addedOrder: 1, folderId: 'folder-1' },
    },
    {
      url: 'https://cdn.example.com/uploads/second-1000.jpg',
      name: 'second.jpg',
      user_meta: { addedOrder: 0, folderId: 'folder-1' },
    },
  ],
};

describe('collectSaveMediaItems', () => {
  it('keeps the folder each result was uploaded into', () => {
    const items = collectSaveMediaItems(ASSEMBLY_RESULTS, null);

    expect(items).toHaveLength(3);
    expect(items.every((item) => item.folderId === 'folder-1')).toBe(true);
    expect(items.every((item) => toSaveMediaBody(item).folderId === 'folder-1')).toBe(true);
  });

  it('sends the open folder on the save-media body instead of only Uppy metadata', () => {
    const [item] = collectSaveMediaItems({
      ':original': [
        {
          url: 'https://cdn.example.com/uploads/asset.jpg',
          name: 'asset.jpg',
          user_meta: { addedOrder: 0, folderId: 'folder-9' },
        },
      ],
    });

    expect(toSaveMediaBody(item)).toEqual({
      name: 'asset.jpg',
      originalName: 'asset.jpg',
      path: 'https://cdn.example.com/uploads/asset.jpg',
      folderId: 'folder-9',
    });
  });

  it('falls back to the folder open at completion when a result has no metadata', () => {
    const [item] = collectSaveMediaItems(
      {
        ':original': [
          {
            url: 'https://cdn.example.com/uploads/restored.jpg',
            name: 'restored.jpg',
          },
        ],
      },
      'folder-2'
    );

    expect(item.folderId).toBe('folder-2');
  });

  it('treats a blank metadata folder as the root and omits folderId from the body', () => {
    const [item] = collectSaveMediaItems(
      {
        ':original': [
          {
            url: 'https://cdn.example.com/uploads/root.jpg',
            name: 'root.jpg',
            user_meta: { addedOrder: 0, folderId: '' },
          },
        ],
      },
      'folder-open-at-completion'
    );

    expect(item.folderId).toBeNull();
    expect(toSaveMediaBody(item)).not.toHaveProperty('folderId');
  });

  it('saves a step output referenced twice once and keeps each result add order', () => {
    const items = collectSaveMediaItems({
      ':original': [
        {
          url: 'https://cdn.example.com/uploads/asset.jpg',
          name: 'asset.jpg',
          user_meta: { addedOrder: 1 },
        },
      ],
      shared: [
        {
          url: 'https://cdn.example.com/uploads/asset.jpg',
          name: 'asset.jpg',
          user_meta: { addedOrder: 1 },
        },
        {
          url: 'https://cdn.example.com/uploads/second.jpg',
          name: 'second.jpg',
          user_meta: { addedOrder: 0 },
        },
      ],
    });

    expect(items.map((item) => item.path)).toEqual([
      'https://cdn.example.com/uploads/asset.jpg',
      'https://cdn.example.com/uploads/second.jpg',
    ]);
    expect(items.map((item) => item.order)).toEqual([1, 0]);
  });
});
