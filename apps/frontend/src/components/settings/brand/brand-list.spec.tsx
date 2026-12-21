import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import i18next from '@postmill-ai/react/translation/i18next';
import { BrandList } from './brand-list';
import { NewBrandDialog } from './new-brand-dialog';
import type { Brand } from './use-brands';

const fetchMock = vi.fn();
const toasterShow = vi.fn();
const routerPush = vi.fn();
const deleteDialogMock = vi.fn();
const openModalMock = vi.fn();
const refetchBrandsMock = vi.fn();
const mediaOpenMock = vi.fn();
let mediaPickerOptions: { onSelect: (item: { fileId?: string; url: string }) => void | Promise<void> };
let permissions = new Set<string>();
let brandsState: {
  data?: Brand[];
  error?: Error;
  isLoading: boolean;
  mutate: typeof refetchBrandsMock;
};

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
    hasPermission: (resource: string, action: string) => permissions.has(`${resource}:${action}`),
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => brandsState,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: typeof mediaPickerOptions) => {
    mediaPickerOptions = options;
    return { open: mediaOpenMock, element: null };
  },
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: unknown[]) => deleteDialogMock(...args),
}));
vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { resolvedLanguage: 'en' },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: routerPush }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@postmill-ai/react/form/color.picker', () => ({
  ColorPicker: ({ onChange }: { onChange: (event: { target: { name: string; value: string } }) => void }) => (
    <button type="button" onClick={() => onChange({ target: { name: 'newColor', value: '#aabbcc' } })}>
      Pick test colour
    </button>
  ),
}));

const brand = (overrides: Partial<Brand> = {}): Brand => ({
  id: 'brand-a',
  name: 'Brand A',
  enabled: true,
  isDefault: true,
  createdAt: '2026-01-01',
  palette: ['#111111', '#222222'],
  fontFamilies: ['Inter'],
  customFonts: [{ fileId: 'font-a', family: 'Custom Sans', path: '/font.ttf', weights: [400] }],
  preferredFormats: ['ig-post'],
  logoFileIds: ['main-a', 'icon-a'],
  logoRoles: [{ fileId: 'main-a', role: 'main' }, { fileId: 'icon-a', role: 'icon' }],
  assets: [{ url: '/asset.png' }],
  templateCount: 3,
  ...overrides,
});

const incompleteBrand = brand({
  id: 'brand-b',
  name: 'Brand B',
  enabled: false,
  isDefault: false,
  palette: [],
  fontFamilies: [],
  customFonts: [],
  preferredFormats: [],
  logoFileIds: [],
  logoRoles: [],
  assets: [],
  templateCount: 0,
});

const response = (body: unknown = {}, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn().mockResolvedValue(body),
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

const renderList = () => render(<BrandList />, { wrapper });
const renderDialog = (close = vi.fn(), onCreated = vi.fn().mockResolvedValue(undefined)) => {
  render(<NewBrandDialog close={close} onCreated={onCreated} />);
  return { close, onCreated };
};

const createButton = () => screen.getByRole('button', { name: 'Create brand', exact: true });

describe('BrandList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissions = new Set(['brands:read', 'brands:create', 'brands:update', 'brands:delete', 'media:read']);
    brandsState = { data: [brand(), incompleteBrand], isLoading: false, mutate: refetchBrandsMock };
    refetchBrandsMock.mockResolvedValue([]);
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/files/by-ids')) {
        const ids = new URL(url, 'http://local').searchParams.get('ids')?.split(',') || [];
        return Promise.resolve(response({
          results: ids.map((id) => ({ id, path: `/${id}.png`, name: `${id}.png` })),
        }));
      }
      return Promise.resolve(response({}));
    });
  });

  afterEach(() => {
    cleanup();
    i18next.resolvedLanguage = 'en';
    vi.restoreAllMocks();
  });

  it('renders visual cards, fallbacks, counts, statuses, and incomplete cues', async () => {
    renderList();

    await screen.findByRole('img', { name: 'Brand A logo' });
    const cardA = document.querySelector('[data-brand-id="brand-a"]') as HTMLElement;
    const cardB = document.querySelector('[data-brand-id="brand-b"]') as HTMLElement;
    expect(within(cardA).getByRole('img', { name: 'Brand A logo' }).getAttribute('src')).toBe('/main-a.png');
    expect(within(cardA).getByText('Default')).toBeTruthy();
    expect(within(cardA).getByText('Inter')).toBeTruthy();
    expect(within(cardA).getByText('templates').parentElement?.textContent).toContain('3');
    expect(within(cardA).getByText('fonts').parentElement?.textContent).toContain('2');
    expect(within(cardB).getByText('BB')).toBeTruthy();
    expect(within(cardB).getByText('Disabled')).toBeTruthy();
    expect(within(cardB).getByText('No colors yet')).toBeTruthy();
    expect(within(cardB).getByText('No font selected')).toBeTruthy();
    expect(within(cardB).getByRole('link', { name: 'Add logo, colors, and font to complete the basics' })).toBeTruthy();
  });

  it('keeps every direct child of the brand list in the listitem role', async () => {
    renderList();

    await screen.findByRole('img', { name: 'Brand A logo' });
    const list = screen.getByRole('list', { name: 'Brands' });
    const children = Array.from(list.children);

    // Two brand cards plus the trailing "New brand" action — a button outside a
    // listitem is what axe reports as aria-required-children.
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.getAttribute('role')).toBe('listitem');
    }
    expect(within(list).getAllByRole('listitem')).toHaveLength(children.length);
  });

  it('joins the missing basics with the language list separator', async () => {
    brandsState = {
      data: [brand({ id: 'brand-d', name: 'Brand D', logoFileIds: [], logoRoles: [], palette: [] })],
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    renderList();

    await screen.findByText('Brand D');
    expect(screen.getByRole('link', { name: 'Add logo and colors to complete the basics' })).toBeTruthy();

    // The list connector follows the resolved language, not an English comma.
    i18next.resolvedLanguage = 'fr';
    cleanup();
    renderList();
    await screen.findByText('Brand D');
    expect(screen.getByRole('link', { name: 'Add logo et colors to complete the basics' })).toBeTruthy();
  });

  it('batches more than 100 displayed logos without per-brand requests', async () => {
    brandsState.data = Array.from({ length: 101 }, (_, index) => brand({
      id: `brand-${index}`,
      name: `Brand ${index}`,
      logoFileIds: [`logo-${index}`],
      logoRoles: [],
    }));
    renderList();

    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/files/by-ids'));
      expect(calls).toHaveLength(2);
      const sizes = calls.map(([url]) => new URL(String(url), 'http://local').searchParams.get('ids')?.split(',').length);
      expect(sizes).toEqual([100, 1]);
    });
  });

  it('retains edit/default navigation and confirmed delete actions in the menu', async () => {
    renderList();
    await screen.findByRole('img', { name: 'Brand A logo' });

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Brand B' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(routerPush).toHaveBeenCalledWith('/brands/brand-b/voice');

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Brand B' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-b/default', { method: 'POST' }));

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Brand A' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands/brand-a', { method: 'DELETE' }));
    expect(deleteDialogMock).toHaveBeenCalledWith('Delete "Brand A"?');
  });

  it('separates create, update, and delete permissions', async () => {
    permissions = new Set(['brands:read', 'brands:update', 'media:read']);
    renderList();
    await screen.findByRole('img', { name: 'Brand A logo' });

    expect(screen.queryByRole('button', { name: 'Create brand' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ New brand' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Change logo for / })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Brand A' }));
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('keeps read-only cards useful without mutation entry points', async () => {
    permissions = new Set(['brands:read', 'media:read']);
    renderList();
    await screen.findByRole('img', { name: 'Brand A logo' });

    expect(screen.queryByRole('button', { name: /^Change logo for / })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ New brand' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Brand A' }));
    expect(screen.getByRole('menuitem', { name: 'View' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Set as default' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('updates only the intended card logo and preserves remaining roles', async () => {
    renderList();
    await screen.findByRole('img', { name: 'Brand A logo' });
    fireEvent.click(screen.getByRole('button', { name: 'Change logo for Brand A' }));
    expect(mediaOpenMock).toHaveBeenCalled();

    await act(async () => {
      await mediaPickerOptions.onSelect({ fileId: 'new-main', url: '/new-main.png' });
    });

    const update = fetchMock.mock.calls.find(([url, options]) => url === '/brands/brand-a' && (options as { method?: string })?.method === 'PUT');
    expect(JSON.parse((update![1] as { body: string }).body)).toEqual({
      logoFileIds: [
        { fileId: 'new-main', role: 'main' },
        { fileId: 'icon-a', role: 'icon' },
      ],
    });
    expect(fetchMock.mock.calls.some(([url, options]) => url === '/brands/brand-b' && (options as { method?: string })?.method === 'PUT')).toBe(false);
  });

  it('renders user text unescaped in logo alt text and action labels', async () => {
    brandsState = {
      data: [brand({ id: 'brand-c', name: "Rick's Café", isDefault: false })],
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    renderList();

    await screen.findByRole('img', { name: "Rick's Café logo" });
    expect(screen.getByRole('button', { name: "Change logo for Rick's Café" })).toBeTruthy();
    expect(screen.getByRole('button', { name: "Actions for Rick's Café" })).toBeTruthy();
  });

  it('does not HTML-escape a brand name in the delete prompt', async () => {
    brandsState = {
      data: [brand({ id: 'brand-c', name: "Rick's Café", isDefault: false })],
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    renderList();

    fireEvent.click(await screen.findByRole('button', { name: "Actions for Rick's Café" }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));

    await waitFor(() => expect(deleteDialogMock).toHaveBeenCalledWith('Delete "Rick\'s Café"?'));
  });

  it('opens the same New brand dialog from the header and final grid card', async () => {
    renderList();
    await screen.findByRole('img', { name: 'Brand A logo' });

    fireEvent.click(screen.getByRole('button', { name: 'Create brand' }));
    fireEvent.click(screen.getByRole('button', { name: '+ New brand' }));
    expect(openModalMock).toHaveBeenCalledTimes(2);
    expect(openModalMock.mock.calls[0][0].title).toBe('New brand');
    expect(openModalMock.mock.calls[1][0].children).toBeTypeOf('function');
  });

  it('renders loading, empty, and failed states with accessible actions', async () => {
    brandsState = { data: undefined, isLoading: true, mutate: refetchBrandsMock };
    const { rerender } = renderList();
    expect(screen.getByRole('status', { name: 'Loading brands' })).toBeTruthy();

    brandsState = { data: [], isLoading: false, mutate: refetchBrandsMock };
    rerender(<BrandList />);
    expect(screen.getByText('No brands yet', { exact: true })).toBeTruthy();
    // The empty state carries the create action; no second "+ New brand" tile.
    expect(screen.getByRole('button', { name: 'Create your first brand' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+ New brand' })).toBeNull();

    brandsState = {
      data: undefined,
      error: Object.assign(new Error('Failed to load brands'), {
        messageKey: 'failed_to_load_brands',
      }),
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    rerender(<BrandList />);
    expect(screen.getByRole('alert').textContent).toContain('Failed to load brands');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetchBrandsMock).toHaveBeenCalled();
  });

  it('shows the load failure instead of the empty state when a refresh fails after an empty load', () => {
    brandsState = {
      data: [],
      error: Object.assign(new Error('Failed to load brands'), {
        messageKey: 'failed_to_load_brands',
      }),
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    renderList();

    expect(screen.queryByText('No brands yet', { exact: true })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Failed to load brands');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetchBrandsMock).toHaveBeenCalled();
  });

  it('keeps the refresh warning and stale brands when a revalidation fails after a non-empty load', () => {
    brandsState = {
      data: [brand()],
      error: Object.assign(new Error('Failed to load brands'), {
        messageKey: 'failed_to_load_brands',
      }),
      isLoading: false,
      mutate: refetchBrandsMock,
    };
    renderList();

    expect(screen.getByRole('alert').textContent).toContain('Some brand details could not be refreshed.');
    expect(screen.getByText('Brand A')).toBeTruthy();
    expect(screen.queryByText('No brands yet', { exact: true })).toBeNull();
  });
});

describe('NewBrandDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(response({}, 201));
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('focuses the name and shows inline required validation without requesting', async () => {
    renderDialog();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Brand name (required)' }));

    fireEvent.click(createButton());
    expect(await screen.findByText('Name is required')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates with only a name and refreshes before closing', async () => {
    const { close, onCreated } = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Brand name (required)' }), { target: { value: '  Name only  ' } });
    fireEvent.click(createButton());

    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ name: 'Name only' });
    expect(onCreated).toHaveBeenCalled();
    expect(toasterShow).toHaveBeenCalledWith('Brand created', 'success');
  });

  it('preserves creation success when the brand list refresh fails', async () => {
    const onCreated = vi.fn().mockRejectedValue(new Error('Refresh failed'));
    const { close } = renderDialog(vi.fn(), onCreated);
    fireEvent.change(screen.getByRole('textbox', { name: 'Brand name (required)' }), { target: { value: 'Created brand' } });
    fireEvent.click(createButton());

    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toasterShow).toHaveBeenCalledWith('Brand created', 'success');
    expect(toasterShow).toHaveBeenCalledWith('Some brand details could not be refreshed.', 'warning');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends an optional main logo, palette, and instructions with preview and replace', async () => {
    const { close } = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Brand name (required)' }), { target: { value: 'Rich brand' } });
    fireEvent.change(screen.getByRole('textbox', { name: /What does this brand do/ }), { target: { value: '  Botanical skincare  ' } });
    await act(async () => mediaPickerOptions.onSelect({ fileId: 'logo-1', url: '/logo-1.png' }));
    expect(screen.getByRole('img', { name: 'New brand logo preview' }).getAttribute('src')).toBe('/logo-1.png');
    await act(async () => mediaPickerOptions.onSelect({ fileId: 'logo-2', url: '/logo-2.png' }));
    expect(screen.getByRole('img', { name: 'New brand logo preview' }).getAttribute('src')).toBe('/logo-2.png');
    fireEvent.click(screen.getByRole('button', { name: 'Pick test colour' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add color' }));
    fireEvent.click(createButton());

    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      name: 'Rich brand',
      instructions: 'Botanical skincare',
      palette: ['#aabbcc'],
      logoFileIds: [{ fileId: 'logo-2', role: 'main' }],
    });
  });

  it('cancels without creating', () => {
    const { close } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [402, {}, 'Your plan has reached its Brand Kit limit. Upgrade your plan to create another brand.'],
    [403, {}, 'You do not have permission to create brands.'],
    [400, { message: 'A brand with this name already exists.' }, 'A brand with this name already exists.'],
  ])('keeps drafts and shows inline errors for %i', async (status, body, message) => {
    const { close } = renderDialog();
    const name = screen.getByRole('textbox', { name: 'Brand name (required)' });
    fireEvent.change(name, { target: { value: 'Keep this draft' } });
    fetchMock.mockResolvedValue(response(body, status));
    fireEvent.click(createButton());

    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect((name as HTMLInputElement).value).toBe('Keep this draft');
    expect(close).not.toHaveBeenCalled();
  });

  it('uses a readable 402 fallback if the response body is unavailable', async () => {
    renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Brand name (required)' }), { target: { value: 'At limit' } });
    fetchMock.mockResolvedValue({ ok: false, status: 402, json: vi.fn().mockRejectedValue(new Error('Body used')) });
    fireEvent.click(createButton());

    expect((await screen.findByRole('alert')).textContent).toContain('Brand Kit limit');
  });

  it('prevents duplicate submissions while creating', async () => {
    let resolveRequest: (value: ReturnType<typeof response>) => void;
    const pending = new Promise<ReturnType<typeof response>>((resolve) => { resolveRequest = resolve; });
    fetchMock.mockReturnValue(pending);
    const { close } = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Brand name (required)' }), { target: { value: 'Once' } });

    fireEvent.click(createButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(createButton());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveRequest!(response({}, 201));
    await waitFor(() => expect(close).toHaveBeenCalled());
  });
});
