import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { BrandAssets } from './brand-assets';
import type { Brand } from './use-brands';

const fetchMock = vi.fn();
const toasterShow = vi.fn();
const scrollIntoView = vi.fn();
let logoPickerOnSelect: ((item: { fileId: string }) => void) | undefined;
let canUpdateBrand = true;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toasterShow }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([key]) => key !== 'interpolation')
      .reduce((text, [key, value]) => text.replaceAll(
        `{{${key}}}`,
        escapeValue ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;') : String(value),
      ), fallback);
  },
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) =>
      resource === 'brands' && action === 'update' ? canUpdateBrand : true,
  }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: { importName?: string; onSelect: (item: { fileId: string }) => void }) => {
    if (options.importName === 'brand-logo') logoPickerOnSelect = options.onSelect;
    return { open: vi.fn(), element: null };
  },
}));
vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: ({ value, disabled }: { value: string; disabled?: boolean }) => (
    <span data-testid="slider" data-disabled={String(!!disabled)}>{value}</span>
  ),
}));
vi.mock('@postmill-ai/frontend/components/ui/overflow-tabs', () => ({
  OverflowTabs: ({ items, onSelect }: {
    items: Array<{ key: string; label: ReactNode; href?: string }>;
    onSelect?: (key: string) => void;
  }) => (
    <nav>
      {items.map((item) => (
        <button
          key={item.key}
          data-section-key={item.href ? item.key : undefined}
          onClick={() => {
            if (item.href) {
              window.history.replaceState(null, '', `#${item.key}`);
              window.dispatchEvent(new HashChangeEvent('hashchange'));
            }
            onSelect?.(item.key);
          }}
        >
          {item.label}
        </button>
      ))}
    </nav>
  ),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/designer/panels/font-catalog-picker', () => ({
  FontCatalogPicker: ({ onPick }: { onPick: (family: string) => void }) => (
    <button onClick={() => onPick('Inter')}>Pick Inter</button>
  ),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/designer/panels/use-brand-fonts', () => ({
  fontServerRenderable: () => true,
  useCustomFonts: () => ({
    fonts: [{ fileId: 'custom-font', family: 'Uploaded Sans', path: '/font.ttf', weights: [400] }],
    mutate: vi.fn(),
  }),
  useUploadCustomFont: () => ({ uploadMany: vi.fn(), uploading: false }),
}));

const initial: Brand = {
  id: 'brand-1',
  name: 'Brand',
  enabled: true,
  isDefault: true,
  createdAt: '2026-01-01',
  palette: ['#111111', '#222222', '#222222'],
  colorRoles: [{ index: 1, hex: '#222222', role: 'accent' }],
  logoFileIds: ['legacy-logo', 'main-logo'],
  logoRoles: [{ fileId: 'main-logo', role: 'main' }],
  fontFamilies: ['Legacy Sans'],
  customFonts: [],
  preferredFormats: [],
  assets: [],
  enforcement: {},
};

const response = (body: unknown) => ({ ok: true, json: vi.fn().mockResolvedValue(body) });

const renderAssets = (brand: Brand = initial) => render(
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    <BrandAssets brandId="brand-1" initial={brand} />
  </SWRConfig>
);

describe('BrandAssets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canUpdateBrand = true;
    logoPickerOnSelect = undefined;
    window.history.replaceState(null, '', '/brands/brand-1/kit');
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    fetchMock.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === 'PUT') return Promise.resolve(response({}));
      if (url.startsWith('/files/by-ids')) return Promise.resolve(response({ results: [] }));
      if (url.startsWith('/media/design-templates')) return Promise.resolve(response({ templates: [], total: 0 }));
      return Promise.resolve(response({}));
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('keeps every section mounted and retains unsaved roles across deep-link navigation', async () => {
    renderAssets();
    expect(screen.getByText('Brand fonts')).toBeTruthy();
    expect(screen.getByText('Preferred formats')).toBeTruthy();
    expect(screen.getByText('Your brand colors')).toBeTruthy();
    expect(screen.getByText(/uses colors or fonts outside your brand/)).toBeTruthy();
    expect(screen.getByText('Legacy Sans')).toBeTruthy();
    expect(screen.getByText('Uploaded Sans')).toBeTruthy();
    // Every section the nav offers must have a scroll target, so a new
    // `sections` entry without a matching id fails here.
    const sectionKeys = Array.from(document.querySelectorAll<HTMLElement>('[data-section-key]'))
      .map((item) => item.dataset.sectionKey!);
    expect(sectionKeys).toEqual(expect.arrayContaining(['colors', 'fonts', 'logos', 'images', 'formats', 'templates']));
    for (const section of sectionKeys) {
      expect(document.getElementById(section), `#${section} target`).not.toBeNull();
    }

    const colorRole = screen.getByRole('combobox', { name: 'Color role for #111111' });
    fireEvent.change(colorRole, { target: { value: 'primary' } });
    expect(screen.getByRole('status', { name: 'Brand Kit save status' }).textContent).toBe('Unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'Fonts' }));

    expect((colorRole as HTMLSelectElement).value).toBe('primary');
    expect(screen.getByRole('status', { name: 'Brand Kit save status' }).textContent).toBe('Unsaved changes');
    expect(scrollIntoView).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.palette).toEqual([
      { hex: '#111111', role: 'primary' },
      { hex: '#222222', role: 'accent' },
      '#222222',
    ]);
    expect(body.logoFileIds).toEqual(['legacy-logo', { fileId: 'main-logo', role: 'main' }]);
    expect(body.fontFamilies).toEqual(['Legacy Sans']);
    expect(screen.getByRole('status', { name: 'Brand Kit save status' }).textContent).toBe('All changes saved');
  });

  it('opens the initial hash and adds each catalog family only once', () => {
    window.history.replaceState(null, '', '/brands/brand-1/kit#fonts');
    renderAssets();
    expect(scrollIntoView).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Pick Inter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick Inter' }));
    expect(screen.getAllByText('Inter')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Remove Inter' })).toBeTruthy();
  });

  it('assigns an unassigned legacy logo without changing logo order', async () => {
    renderAssets();
    fireEvent.change(screen.getByRole('combobox', { name: 'Logo role for legacy-logo' }), { target: { value: 'icon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.logoFileIds).toEqual([
      { fileId: 'legacy-logo', role: 'icon' },
      { fileId: 'main-logo', role: 'main' },
    ]);
  });

  it('renders literal special characters in logo-role accessible names', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(response(
      url.startsWith('/files/by-ids')
        ? { results: [{ id: 'legacy-logo', path: '/logo.png', name: 'Logo & icon.png' }] }
        : { templates: [], total: 0 },
    )));
    renderAssets({ ...initial, logoFileIds: ['legacy-logo'], logoRoles: [] });

    expect(await screen.findByRole('combobox', { name: 'Logo role for Logo & icon.png', exact: true })).toBeTruthy();
  });

  it('replaces a first Main logo at the same index without changing the remaining order', async () => {
    renderAssets({
      ...initial,
      logoFileIds: ['main-logo', 'legacy-logo'],
      logoRoles: [{ fileId: 'main-logo', role: 'main' }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Replace', exact: true }));
    expect(logoPickerOnSelect).toBeDefined();
    act(() => logoPickerOnSelect!({ fileId: 'replacement-logo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.logoFileIds).toEqual([
      { fileId: 'replacement-logo', role: 'main' },
      'legacy-logo',
    ]);
  });

  it('preserves legacy ids and priority across media tabs and saves only explicit toggles', async () => {
    renderAssets({
      ...initial,
      preferredFormats: ['legacy-format', 'ig-story', 'tiktok-video', 'ig-post'],
    });

    expect(screen.getByRole('button', { name: 'Image (2)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Video (1)' })).toBeTruthy();
    expect(screen.getByRole('checkbox', {
      name: 'Image: Instagram Story, 1080 by 1920 pixels',
    })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', {
      name: 'Saved legacy format legacy-format',
    })).toHaveProperty('checked', true);
    expect(screen.queryByRole('checkbox', { name: /Video: TikTok Video/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Video (1)' }));
    const short = screen.getByRole('checkbox', { name: 'Video: YouTube Short, 1080 by 1920 pixels' });
    expect(screen.getByRole('checkbox', {
      name: 'Video: TikTok Video, 1080 by 1920 pixels',
    })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', {
      name: 'Saved legacy format legacy-format',
    })).toHaveProperty('checked', true);
    fireEvent.click(short);

    fireEvent.click(screen.getByRole('button', { name: 'Image (2)' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Image: Instagram Post, 1080 by 1080 pixels' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.preferredFormats).toEqual(['legacy-format', 'ig-story', 'tiktok-video', 'short']);
  });

  it('round-trips an untouched mixed preference list without migrating or dropping ids', async () => {
    const preferredFormats = ['future-format', 'custom', 'ig-reel', 'custom-video', 'tiktok'];
    renderAssets({ ...initial, preferredFormats });

    expect(screen.getByRole('button', { name: 'Image (2)', exact: true })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Image: Custom Size, 1080 by 1080 pixels' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Image: Instagram Reel, 1080 by 1920 pixels' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Image: TikTok Video, 1080 by 1920 pixels' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Saved legacy format future-format' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Saved legacy format custom' })).toHaveProperty('checked', true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.preferredFormats).toEqual(preferredFormats);
  });

  it('enables the on-brand switch for members who can update brands', () => {
    renderAssets();
    expect(screen.getByTestId('slider').getAttribute('data-disabled')).toBe('false');
  });

  it('disables the on-brand switch for members who cannot update brands', () => {
    canUpdateBrand = false;
    renderAssets();
    expect(screen.getByTestId('slider').getAttribute('data-disabled')).toBe('true');
  });
});


describe('BrandAssets stickers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canUpdateBrand = true;
    window.history.replaceState(null, '', '/brands/brand-1/kit#stickers');
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    fetchMock.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === 'PUT') return Promise.resolve(response({}));
      if (url.startsWith('/files/by-ids')) return Promise.resolve(response({ results: [] }));
      if (url.startsWith('/media/design-templates')) return Promise.resolve(response({ templates: [], total: 0 }));
      return Promise.resolve(response({}));
    });
  });

  it('edits sticker captions without moving stickers into reference images', async () => {
    renderAssets({
      ...initial,
      assets: [
        { fileId: 'reference-file', url: '/reference.png', caption: 'Product reference' },
        { fileId: 'sticker-file', url: '/sunny.png', caption: 'Sunny Bakery', kind: 'sticker' },
      ],
    });

    expect(document.getElementById('stickers')).not.toBeNull();
    const caption = screen.getByDisplayValue('Sunny Bakery');
    expect(caption).toBeTruthy();
    expect(screen.getByDisplayValue('Product reference')).toBeTruthy();
    fireEvent.change(caption, { target: { value: 'Sunny sticker' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-1', expect.objectContaining({ method: 'PUT' })));
    const body = JSON.parse(fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-1' && options?.method === 'PUT')![1].body);
    expect(body.assets).toEqual([
      { fileId: 'reference-file', url: '/reference.png', caption: 'Product reference' },
      { fileId: 'sticker-file', url: '/sunny.png', caption: 'Sunny sticker', kind: 'sticker' },
    ]);
  });
});
