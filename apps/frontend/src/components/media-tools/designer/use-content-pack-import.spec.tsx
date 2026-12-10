import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import { useContentPackImport } from './use-content-pack-import';

const mocks = vi.hoisted(() => ({ importStock: vi.fn() }));

vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => mocks.importStock,
}));

const item = (overrides: Partial<MediaSelectorItem> = {}): MediaSelectorItem => ({
  source: 'stock',
  url: 'https://cdn.example.test/preview.png',
  width: 1200,
  height: 800,
  type: 'image',
  stockSource: 'unsplash',
  ...overrides,
});

beforeEach(() => vi.clearAllMocks());

describe('useContentPackImport', () => {
  it('mints a content-pack selection through the shared import path', async () => {
    const picked = item({
      id: 'vecteezy-1',
      stockSource: 'vecteezy',
      stockType: 'photo',
      url: 'https://cdn.example.test/preview.png',
    });
    const imported = item({
      ...picked,
      source: 'file',
      fileId: 'licensed-1',
      url: '/uploads/licensed.png',
    });
    mocks.importStock.mockResolvedValue(imported);
    const { result } = renderHook(() => useContentPackImport());

    await expect(result.current(picked)).resolves.toBe(imported);

    expect(mocks.importStock).toHaveBeenCalledWith(picked);
  });

  it('leaves free stock untouched without an unnecessary import', async () => {
    const picked = item();
    const { result } = renderHook(() => useContentPackImport());

    await expect(result.current(picked)).resolves.toBe(picked);

    expect(mocks.importStock).not.toHaveBeenCalled();
  });

  it('passes an existing file through unchanged', async () => {
    const picked = item({ source: 'file', fileId: 'file-1', url: '/uploads/file.png' });
    const { result } = renderHook(() => useContentPackImport());

    await expect(result.current(picked)).resolves.toBe(picked);

    expect(mocks.importStock).not.toHaveBeenCalled();
  });
});
