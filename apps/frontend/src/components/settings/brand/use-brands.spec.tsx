import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { useBrands } from './use-brands';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

describe('useBrands', () => {
  beforeEach(() => fetchMock.mockReset());

  it('exposes failed requests through SWR instead of returning an empty list', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    const { result } = renderHook(() => useBrands(), { wrapper });

    await waitFor(() => expect(result.current.error).toMatchObject({
      message: 'Failed to load brands',
      messageKey: 'failed_to_load_brands',
    }));
    expect(result.current.data).toBeUndefined();
  });

  it('preserves a genuine empty response', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue([]) });

    const { result } = renderHook(() => useBrands(), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.error).toBeUndefined();
  });
});
