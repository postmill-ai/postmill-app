import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { BrandList } from './brand-list';
import type { Brand } from './use-brands';

const fetchMock = vi.fn();
const toasterShow = vi.fn();
const pushMock = vi.fn();
let permissions: Record<string, boolean> = {};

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
      permissions[`${resource}:${action}`] === true,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));

const brand = (id: string, name: string): Brand => ({
  id,
  name,
  enabled: true,
  isDefault: false,
  createdAt: '2026-01-01T00:00:00Z',
});

const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

const renderBrandList = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <BrandList />
    </SWRConfig>
  );

describe('BrandList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissions = {
      'brands:create': true,
      'brands:update': true,
      'brands:delete': true,
    };
  });

  it('shows the load error and a retry instead of the empty state when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(response(undefined, false));

    renderBrandList();

    await waitFor(() => expect(screen.getByText('Failed to load brands')).toBeTruthy());
    expect(screen.queryByText(/No brands yet/)).toBeNull();

    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByText('Failed to load brands')).toBeNull();
  });

  it('keeps the empty state for a genuine empty response', async () => {
    fetchMock.mockResolvedValue(response([]));

    renderBrandList();

    await waitFor(() => expect(screen.getByText(/No brands yet/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('renders the brand rows on success', async () => {
    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));

    renderBrandList();

    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByText(/No brands yet/)).toBeNull();
  });

  it('hides creation from a viewer', async () => {
    permissions = {};
    fetchMock.mockResolvedValue(response([]));

    renderBrandList();

    await waitFor(() => expect(screen.getByText(/No brands yet/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Create Brand' })).toBeNull();
  });

  it('uses brands:create rather than brands:update for the create action', async () => {
    permissions = { 'brands:create': true };
    fetchMock.mockResolvedValue(response([]));

    renderBrandList();

    const createButton = await screen.findByRole('button', { name: 'Create Brand' });
    fireEvent.click(createButton);
    fireEvent.change(screen.getByPlaceholderText('Brand name...'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/brands', expect.objectContaining({ method: 'POST' })));
  });

  it('hides update and delete controls independently from create', async () => {
    permissions = { 'brands:create': true };
    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));

    renderBrandList();

    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Set as Default' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Create Brand' })).toBeTruthy();
  });
});
