import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({ default: (): null => null }));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

// Capture whatever the preview opens (the Save-to-Files dialog) so the test can render it.
let opened: React.ReactNode = null;
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    closeAll: vi.fn(),
    openModal: (opts: { children: React.ReactNode }) => {
      opened = opts.children;
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (): null => null,
}));

const mockImportStock = vi.fn();
vi.mock('./media-import', () => ({
  useImportStockMedia: () => mockImportStock,
}));

const mockOpenInDesigner = vi.fn();
vi.mock('./open-in-designer', () => ({
  openInDesigner: (...args: unknown[]) => mockOpenInDesigner(...args),
}));

const mockRasterize = vi.fn();
vi.mock('./media-svg', () => ({
  rasterizeSvgUrlToPngBlob: (...args: unknown[]) => mockRasterize(...args),
}));

import { StockPreviewModal } from './stock-preview-modal';

const okJson = (body: unknown) =>
  ({ ok: true, json: async () => body, text: async () => '' }) as unknown as Response;

const iconItem = (source: string) => ({
  id: '123',
  url: source === 'iconify' ? 'https://api.iconify.design/mdi/home.svg' : 'https://cdn.magnific/preview.png',
  thumbUrl: 'https://cdn/thumb.png',
  description: 'home',
  author: 'Someone',
  authorUrl: '',
  width: 24,
  height: 24,
  source,
  prefix: source === 'iconify' ? 'mdi' : 'magnific',
  iconName: 'home',
  license: 'x',
});

async function openSaveAndSubmit(
  item: Record<string, unknown>,
  type: 'icon' | 'vector'
) {
  render(<StockPreviewModal item={item as any} type={type} />);
  fireEvent.click(screen.getByText('Save to Files'));
  cleanup();
  render(<>{opened}</>);
  fireEvent.click(screen.getByText('Save File'));
  await waitFor(() =>
    expect(
      mockFetch.mock.calls.some(([u]) => u === '/files/import' || u === '/files/upload-simple')
    ).toBe(true)
  );
  return mockFetch.mock.calls.find(
    ([u]) => u === '/files/import' || u === '/files/upload-simple'
  )!;
}

beforeEach(() => {
  opened = null;
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => okJson([]));
  mockRasterize.mockReset();
  mockRasterize.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
  mockImportStock.mockReset();
  mockOpenInDesigner.mockReset();
});

afterEach(() => cleanup());

describe('StockPreviewModal — import permissions', () => {
  it('hides Save to Files and Save & Post for roles without media:create', () => {
    render(<StockPreviewModal item={iconItem('iconify') as any} type="icon" canImport={false} />);
    expect(screen.queryByText('Save to Files')).toBeNull();
    expect(screen.queryByText('Open in Designer')).toBeNull();

    cleanup();
    render(<StockPreviewModal item={iconItem('giphy') as any} type="sticker" canImport={false} />);
    expect(screen.queryByText('Save & Post')).toBeNull();
    expect(screen.queryByText('Save to Files')).toBeNull();
  });

  it('keeps import actions when media:create is allowed', () => {
    render(<StockPreviewModal item={iconItem('iconify') as any} type="icon" />);
    expect(screen.getByText('Save to Files')).toBeTruthy();
    expect(screen.getByText('Open in Designer')).toBeTruthy();
  });
});

describe('StockPreviewModal — Save to Files', () => {
  it('imports a premium content-pack icon server-side with its licensed downloadLocation', async () => {
    const [url, init] = await openSaveAndSubmit(iconItem('magnific'), 'icon');

    expect(url).toBe('/files/import');
    expect(mockRasterize).not.toHaveBeenCalled();
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      source: 'magnific',
      type: 'icon',
      downloadLocation: '123',
      name: 'magnific-magnific-home.png',
    });
  });

  it('imports a premium content-pack SVG vector server-side instead of rasterizing the preview', async () => {
    const [url, init] = await openSaveAndSubmit(
      { ...iconItem('vecteezy'), url: 'https://cdn.vecteezy/preview.svg' },
      'vector'
    );

    expect(url).toBe('/files/import');
    expect(mockRasterize).not.toHaveBeenCalled();
    expect(JSON.parse(init.body)).toMatchObject({ downloadLocation: '123', type: 'vector' });
  });

  it('still rasterizes a free SVG icon and uploads it as a PNG', async () => {
    const [url, init] = await openSaveAndSubmit(iconItem('iconify'), 'icon');

    expect(url).toBe('/files/upload-simple');
    expect(mockRasterize).toHaveBeenCalledWith('https://api.iconify.design/mdi/home.svg', 512);
    const file = (init.body as FormData).get('file') as File;
    expect(file.name).toBe('iconify-mdi-home.png');
  });

  it('names a non-SVG vector import .jpg and a rasterized SVG vector .png', async () => {
    const [, jpgInit] = await openSaveAndSubmit(
      { ...iconItem('pixabay'), url: 'https://cdn.pixabay/v.jpg' },
      'vector'
    );
    expect(JSON.parse(jpgInit.body).name).toBe('pixabay-123.jpg');

    cleanup();
    mockFetch.mockClear();
    const [url, svgInit] = await openSaveAndSubmit(
      { ...iconItem('pixabay'), url: 'https://cdn.pixabay/v.svg' },
      'vector'
    );
    expect(url).toBe('/files/upload-simple');
    expect(((svgInit.body as FormData).get('file') as File).name).toBe('pixabay-123.png');
  });
});

describe('StockPreviewModal — Open in Designer', () => {
  it('mints a content-pack asset before navigating to the Designer', async () => {
    mockImportStock.mockResolvedValue({
      source: 'file',
      fileId: 'licensed-1',
      url: '/uploads/licensed.png',
    });

    render(<StockPreviewModal item={iconItem('vecteezy') as any} type="photo" />);
    fireEvent.click(screen.getByText('Open in Designer'));

    await waitFor(() => expect(mockOpenInDesigner).toHaveBeenCalled());

    expect(mockImportStock).toHaveBeenCalledWith(
      expect.objectContaining({ stockSource: 'vecteezy', id: '123', stockType: 'photo' })
    );
    expect(mockOpenInDesigner).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'image',
        artifactUrl: '/uploads/licensed.png',
        fileId: 'licensed-1',
      }),
      expect.anything()
    );
  });

  it('does not import a free stock photo before opening the Designer', async () => {
    const photo = iconItem('unsplash');

    render(<StockPreviewModal item={photo as any} type="photo" />);
    fireEvent.click(screen.getByText('Open in Designer'));

    expect(mockImportStock).not.toHaveBeenCalled();
    expect(mockOpenInDesigner).toHaveBeenCalledWith(
      expect.objectContaining({ artifactUrl: photo.url }),
      expect.anything()
    );
  });
});

describe('StockPreviewModal — Save & Post', () => {
  it('mints a content-pack sticker from its id instead of posting the preview', async () => {
    const sticker = {
      ...iconItem('vecteezy'),
      url: 'https://cdn.vecteezy/preview.gif',
      thumbUrl: 'https://cdn.vecteezy/thumb.gif',
    };

    render(<StockPreviewModal item={sticker as any} type="sticker" />);
    fireEvent.click(screen.getByText('Save & Post'));

    await waitFor(() =>
      expect(mockFetch.mock.calls.some(([u]) => u === '/files/import')).toBe(true)
    );

    const [, init] = mockFetch.mock.calls.find(([u]) => u === '/files/import')!;
    expect(JSON.parse(init.body)).toMatchObject({
      url: sticker.url,
      source: 'vecteezy',
      type: 'sticker',
      downloadLocation: '123',
    });
  });
});
