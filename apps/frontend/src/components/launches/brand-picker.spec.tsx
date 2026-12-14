import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { BrandPicker } from './brand-picker';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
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
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

const brand = (id: string, name: string) => ({
  id,
  name,
  enabled: true,
  isDefault: false,
  createdAt: '2026-01-01T00:00:00Z',
});

const response = (body: unknown, ok = true, status = ok ? 200 : 500) => ({
  ok,
  status,
  json: async () => body,
});

const renderPicker = (onError?: (error: unknown) => void) => {
  const value = {
    provider: () => new Map(),
    dedupingInterval: 0,
    shouldRetryOnError: false,
    ...(onError ? { onError } : {}),
  };
  return render(
    <SWRConfig value={value}>
      <BrandPicker />
    </SWRConfig>
  );
};

describe('BrandPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLaunchStore.setState({ brandId: null });
  });

  it('shows a failure pill that retries instead of vanishing when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(response(undefined, false));

    renderPicker();

    await waitFor(() => expect(screen.getByText('Failed to load brands')).toBeTruthy());

    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));
    fireEvent.click(screen.getByRole('button', { name: /Failed to load brands/ }));

    await waitFor(() => expect(screen.getByText('Brand')).toBeTruthy());
    expect(screen.queryByText('Failed to load brands')).toBeNull();
  });

  it('renders nothing when the role cannot read brands (403)', async () => {
    fetchMock.mockResolvedValue(response({ error: 'Forbidden' }, false, 403));
    let failure: unknown;

    const { container } = renderPicker((error) => {
      failure = error;
    });

    await waitFor(() => expect(failure).toBeDefined());
    expect(screen.queryByText('Failed to load brands')).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it('reads brands under the org-scoped cache key', async () => {
    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));
    const cache = new Map<string, unknown>();

    render(
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
        <BrandPicker />
      </SWRConfig>
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const keys = [...cache.keys()];
    expect(keys).toContain('brands-list-org-1');
    // A constant key would keep the previous org's brands after an org switch.
    expect(keys).not.toContain('brands-list');
  });

  it('renders nothing for a genuine empty response', async () => {
    fetchMock.mockResolvedValue(response([]));

    const { container } = renderPicker();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('opens the brand menu on success', async () => {
    fetchMock.mockResolvedValue(response([brand('brand-1', 'Acme')]));

    renderPicker();

    fireEvent.click(await screen.findByRole('button', { name: 'Brand' }));
    expect(screen.getByText('Acme')).toBeTruthy();
    expect(screen.getByText('No Brand')).toBeTruthy();
  });
});
