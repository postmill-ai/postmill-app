import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useImportStockMedia } from './media-import';

const fetchMock = vi.fn();
const rasterizeMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('./media-svg', () => ({
  rasterizeSvgUrlToPngBlob: (...args: unknown[]) => rasterizeMock(...args),
}));

const stockItem = {
  id: 'unsplash-1',
  source: 'stock' as const,
  type: 'photo',
  name: 'Mountain lake',
  url: 'https://images.example/lake.jpg',
  stockSource: 'unsplash',
};

const okResponse = () =>
  ({
    ok: true,
    json: async () => ({ id: 'file-1', path: '/uploads/file-1.jpg' }),
  }) as Response;

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okResponse());
  rasterizeMock.mockReset();
  rasterizeMock.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
});

describe('useImportStockMedia', () => {
  it('passes the aiDesigner marker through to /files/import', async () => {
    const { result } = renderHook(() => useImportStockMedia());

    await result.current(stockItem as any, { aiDesigner: 'reference' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/files/import');
    expect(JSON.parse(init.body)).toMatchObject({
      url: stockItem.url,
      aiDesigner: 'reference',
    });
  });

  it('omits the marker for ordinary imports', async () => {
    const { result } = renderHook(() => useImportStockMedia());

    await result.current(stockItem as any);

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).not.toHaveProperty('aiDesigner');
  });

  it('returns the imported item as a file-sourced media item', async () => {
    const { result } = renderHook(() => useImportStockMedia());

    const imported = await result.current(stockItem as any, {
      aiDesigner: 'reference',
    });

    expect(imported).toMatchObject({
      source: 'file',
      fileId: 'file-1',
      url: '/uploads/file-1.jpg',
    });
  });

  it('sends a content-pack item id (and stock kind) so the server mints the licensed asset', async () => {
    const { result } = renderHook(() => useImportStockMedia());
    const contentPackItem = {
      ...stockItem,
      id: 'vecteezy-42',
      stockSource: 'vecteezy',
      stockType: 'vector',
      type: 'image',
      url: 'https://cdn.example/preview.png',
    };

    await result.current(contentPackItem as any);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/files/import');
    expect(JSON.parse(init.body)).toMatchObject({
      url: contentPackItem.url,
      source: 'vecteezy',
      type: 'vector',
      downloadLocation: 'vecteezy-42',
    });
    expect(rasterizeMock).not.toHaveBeenCalled();
  });

  it('never rasterizes a content-pack SVG preview — the licensed download is resolved server-side', async () => {
    const { result } = renderHook(() => useImportStockMedia());
    const contentPackItem = {
      ...stockItem,
      id: 'adobe-7',
      stockSource: 'adobe-stock',
      stockType: 'icon',
      type: 'image',
      url: 'https://cdn.example/preview.svg',
    };

    await result.current(contentPackItem as any);

    expect(rasterizeMock).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/files/import');
    expect(JSON.parse(init.body)).toMatchObject({
      source: 'adobe-stock',
      type: 'icon',
      downloadLocation: 'adobe-7',
    });
  });

  it('fails a content-pack import that has no asset id instead of storing the preview', async () => {
    const { result } = renderHook(() => useImportStockMedia());
    const contentPackItem = {
      ...stockItem,
      id: undefined as undefined,
      stockSource: 'magnific',
      stockType: 'photo',
    };

    await expect(result.current(contentPackItem as any)).rejects.toThrow(/asset id/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rasterizes SVG sources and preserves folder, attribution, and AI reference metadata', async () => {
    const { result } = renderHook(() => useImportStockMedia());
    const svgItem = {
      ...stockItem,
      url: 'https://cdn.example/vector.svg',
      name: 'Vector artwork.svg',
      stockSource: 'pixabay',
      attribution: { provider: 'Pixabay', userId: 42 },
    };

    const imported = await result.current(svgItem as any, {
      folderId: 'folder-1',
      aiDesigner: 'reference',
    });

    expect(rasterizeMock).toHaveBeenCalledWith(svgItem.url, 2048);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/files/upload-simple');
    const form = init.body as FormData;
    expect((form.get('file') as File).name).toBe('Vector artwork.png');
    expect(form.get('folderId')).toBe('folder-1');
    expect(form.get('source')).toBe('pixabay');
    expect(form.get('attribution')).toBe(JSON.stringify(svgItem.attribution));
    expect(form.get('aiDesigner')).toBe('reference');
    expect(imported).toMatchObject({ source: 'file', fileId: 'file-1' });
  });
});
