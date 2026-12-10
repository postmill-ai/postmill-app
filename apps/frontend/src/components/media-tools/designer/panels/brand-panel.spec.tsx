import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrandPanel } from './brand-panel';
import { addBrandLogo, applyBrandColor, applyBrandFont } from './brand-actions';
import { createDesignerStore } from '../designer.store';
import type { Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';

// Unmount between tests explicitly so this file does not rely on Testing Library's
// implicit `afterEach` global for cleanup.
afterEach(cleanup);

const fetchMock = vi.fn();
const swrMock = vi.fn();
const swrData = vi.hoisted(() => ({
  results: [] as Array<{ id: string; path: string; name: string }>,
  stickerResults: [] as Array<{ id: string; path: string; name: string }>,
}));
const activeBrand = vi.hoisted(() => ({
  id: 'brand-1',
  name: 'Acme',
  enabled: true,
  isDefault: true,
  createdAt: '2026-01-01',
  palette: ['#000000', '#112233', '#ffffff'],
  colorRoles: [
    { index: 1, hex: '#112233', role: 'primary' },
    { index: 2, hex: '#ffffff', role: 'background' },
  ],
  logoFileIds: ['f1', 'f2'],
  logoRoles: [{ fileId: 'f1', role: 'main' }],
  fontFamilies: ['Legacy Sans'],
  customFonts: [],
  preferredFormats: [],
  assets: [],
  enforcement: { enabled: false },
})) as Brand;
const brandKit = vi.hoisted(() => ({
  brands: [
    activeBrand,
    { id: 'other', name: 'Campaign', enabled: true, isDefault: false },
  ],
  activeBrand,
  customFonts: [],
  brandUnavailable: false,
  selectBrand: vi.fn(),
  refreshBrands: vi.fn(),
  refreshFonts: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1', role: 'owner' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(vars[key])) : fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({ default: () => null }));
vi.mock('swr', () => ({
  default: (key: string, load: () => Promise<unknown>) => {
    swrMock(key, load);
    const results = String(key).startsWith('brand-sticker-files-') ? swrData.stickerResults : swrData.results;
    return { data: { pages: 1, results }, mutate: vi.fn() };
  },
}));
vi.mock('../brand-kit-context', () => ({ useBrandKit: () => brandKit }));
vi.mock('./use-brand-fonts', () => ({
  useUploadCustomFont: () => ({ uploadMany: vi.fn(), uploading: false }),
  fontServerRenderable: () => true,
}));
const pickerMocks = vi.hoisted(() => ({
  options: [] as Array<Record<string, any>>,
}));
vi.mock('../../use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => {
    pickerMocks.options.push(options);
    return { open: vi.fn(), element: null };
  },
}));
const mediaImportMocks = vi.hoisted(() => ({ importStock: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => mediaImportMocks.importStock,
}));
vi.mock('./brand-actions', () => ({
  addBrandLogo: vi.fn(),
  applyBrandColor: vi.fn(),
  applyBrandFont: vi.fn(),
}));

beforeEach(() => {
  pickerMocks.options.length = 0;
  mediaImportMocks.importStock.mockReset();
});

describe('BrandPanel mode descriptions', () => {
  it('explains General Mode and the default brand without changing selection', () => {
    const store = createDesignerStore();
    render(<BrandPanel store={store} />);

    expect(screen.getByRole('option', { name: 'General Mode — No brand rules' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Acme — Default' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Campaign' })).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Brand / General Mode' }), {
      target: { value: '' },
    });
    expect(brandKit.selectBrand).toHaveBeenCalledWith(null);
  });
});

describe('BrandPanel visual role persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) });
  });

  it('keeps every color and logo role when saving Brand Enforcement', async () => {
    render(<BrandPanel store={createDesignerStore()} />);

    fireEvent.click(screen.getByRole('switch', { name: 'Brand Enforcement' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.palette).toEqual([
      '#000000',
      { hex: '#112233', role: 'primary' },
      { hex: '#ffffff', role: 'background' },
    ]);
    expect(body.logoFileIds).toEqual([{ fileId: 'f1', role: 'main' }, 'f2']);
    expect(body.fontFamilies).toEqual(['Legacy Sans']);
    expect(body.enforcement).toEqual({ enabled: true });
  });
});

describe('BrandPanel referenced files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swrData.results = [{ id: 'f1', path: '/old-logo.png', name: 'Old logo' }];
    fetchMock.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ results: swrData.results }) });
  });

  afterEach(() => {
    delete activeBrand.introFileId;
    delete activeBrand.outroFileId;
  });

  it('loads saved files by id and inserts a logo outside the first Files page', async () => {
    const store = createDesignerStore();
    render(<BrandPanel store={store} />);

    const call = swrMock.mock.calls.find(([key]) => String(key).startsWith('brand-files-'));
    expect(call).toBeDefined();
    expect(call![0]).toContain('f1,f2');
    await call![1]();
    expect(fetchMock).toHaveBeenCalledWith('/files/by-ids?ids=f1%2Cf2');

    fireEvent.click(screen.getByRole('button', { name: 'Old logo' }));
    expect(addBrandLogo).toHaveBeenCalledWith(store, expect.objectContaining({ id: 'f1', path: '/old-logo.png' }));
  });

  it('resolves saved intro and outro files by id and inserts them on the video timeline', async () => {
    activeBrand.introFileId = 'intro-file';
    activeBrand.outroFileId = 'outro-file';
    swrData.results = [
      { id: 'intro-file', path: '/intro.mp4', name: 'Intro clip' },
      { id: 'outro-file', path: '/outro.mp4', name: 'Outro clip' },
    ];
    const store = createDesignerStore();
    store.getState().setMode('video');
    render(<BrandPanel store={store} />);

    const call = swrMock.mock.calls.find(([key]) => String(key).startsWith('brand-files-'));
    expect(call).toBeDefined();
    expect(call![0]).toContain('intro-file,outro-file');
    await call![1]();
    expect(fetchMock).toHaveBeenCalledWith('/files/by-ids?ids=f1%2Cf2%2Cintro-file%2Coutro-file');

    // Names resolve from the by-ids result, not from the first Files page.
    expect(screen.getByRole('button', { name: 'Intro clip' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Outro clip' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply intro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply outro' }));

    const output = store.getState().doc.outputs[0] as any;
    const clips = output.tracks.find((track: any) => track.type === 'video').clips;
    expect(clips).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileId: 'intro-file', src: '/intro.mp4' }),
      expect.objectContaining({ fileId: 'outro-file', src: '/outro.mp4' }),
    ]));
  });
});

describe('BrandPanel stickers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swrData.results = [];
    swrData.stickerResults = [{ id: 'sticker-file', path: '/sunny.png', name: 'Sunny Bakery' }];
    activeBrand.assets = [
      { fileId: 'reference-file', url: '/reference.png', caption: 'Reference' },
      { fileId: 'sticker-file', url: '/sunny.png', caption: 'Sunny Bakery', kind: 'sticker' },
    ];
    fetchMock.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ results: swrData.stickerResults }) });
  });

  afterEach(() => {
    activeBrand.assets = [];
    brandKit.activeBrand = activeBrand;
  });

  it('lists only stickers and loads their Files by id for one-click insertion', async () => {
    const store = createDesignerStore();
    render(<BrandPanel store={store} />);

    expect(screen.getByRole('button', { name: 'Sunny Bakery' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reference' })).toBeNull();
    const call = swrMock.mock.calls.find(([key]) => String(key).startsWith('brand-sticker-files-'));
    expect(call![0]).toContain('sticker-file');
    expect(call![0]).not.toContain('reference-file');
    await call![1]();
    expect(fetchMock).toHaveBeenCalledWith('/files/by-ids?ids=sticker-file');

    fireEvent.click(screen.getByRole('button', { name: 'Sunny Bakery' }));
    expect(addBrandLogo).toHaveBeenCalledWith(store, expect.objectContaining({ id: 'sticker-file', path: '/sunny.png' }));
  });

  it('shows newly saved stickers after brand data refreshes', () => {
    brandKit.activeBrand = { ...activeBrand, assets: [] };
    const store = createDesignerStore();
    const { rerender } = render(<BrandPanel store={store} />);
    expect(screen.getByText('No stickers yet. Remove a background, then choose Save as sticker.')).toBeTruthy();

    brandKit.activeBrand = {
      ...activeBrand,
      assets: [{ fileId: 'sticker-file', url: '/sunny.png', caption: 'Sunny Bakery', kind: 'sticker' }],
    };
    rerender(<BrandPanel store={store} />);
    expect(screen.getByRole('button', { name: 'Sunny Bakery' })).toBeTruthy();
  });
});

describe('BrandPanel active-page selection', () => {
  it('enables palette and font actions for selected text on a later page', () => {
    vi.clearAllMocks();
    const store = createDesignerStore();
    store.getState().addPage();
    store.getState().addElement({
      id: 'page-2-text', type: 'text', text: 'Headline', x: 0, y: 0, width: 300, height: 80,
      rotation: 0, opacity: 1, locked: false, hidden: false, fontFamily: 'Inter', fill: '#ffffff',
    });
    store.getState().setSelectedIds(['page-2-text']);
    render(<BrandPanel store={store} />);

    const color = screen.getByTitle('#112233');
    const font = screen.getByRole('button', { name: 'Legacy Sans' });
    expect(color).toHaveProperty('disabled', false);
    expect(font).toHaveProperty('disabled', false);
    fireEvent.click(color);
    fireEvent.click(font);
    expect(applyBrandColor).toHaveBeenCalledWith(store, '#112233');
    expect(applyBrandFont).toHaveBeenCalledWith(store, 'Legacy Sans');
  });
});

describe('BrandPanel content-pack intro/outro videos', () => {
  beforeEach(() => {
    brandKit.activeBrand = activeBrand;
    fetchMock.mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) });
  });

  const pickerFor = (title: string) =>
    pickerMocks.options.find((options) => options.title === title)!;

  it('mints a content-pack intro video before saving its file id', async () => {
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/intro.mp4', fileId: 'licensed-intro',
      width: 1920, height: 1080, type: 'video',
    });
    render(<BrandPanel store={createDesignerStore()} />);
    const onSelect = pickerFor('Intro video').onSelect as (item: Record<string, unknown>) => Promise<void>;

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.mp4', width: 1920, height: 1080,
        type: 'video', stockSource: 'vecteezy', id: 'vecteezy-video-1', stockType: 'video',
      });
    });

    expect(mediaImportMocks.importStock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'vecteezy-video-1', stockSource: 'vecteezy', stockType: 'video',
    }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const [, init] = fetchMock.mock.calls.at(-1)!;
    expect(JSON.parse(init.body)).toMatchObject({ introFileId: 'licensed-intro' });
  });

  it('saves a free stock intro video without an unnecessary import', async () => {
    render(<BrandPanel store={createDesignerStore()} />);
    const onSelect = pickerFor('Intro video').onSelect as (item: Record<string, unknown>) => Promise<void>;

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/free.mp4', width: 1920, height: 1080,
        type: 'video', stockSource: 'pexels', fileId: 'free-file',
      });
    });

    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const [, init] = fetchMock.mock.calls.at(-1)!;
    expect(JSON.parse(init.body)).toMatchObject({ introFileId: 'free-file' });
  });
});
