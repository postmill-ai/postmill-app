import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig, useSWRConfig } from 'swr';
import { KnowledgeBase } from './knowledge-base';

const fetchMock = vi.fn();
const toasterShow = vi.fn();
let mockUser: { orgId: string; isSuperAdmin: boolean };
let mockBrands: Array<{ id: string; name: string; enabled: boolean }>;
let mockBrandsLoading = false;
let permissionSet: Set<string>;

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback,
    ),
}));
vi.mock('@postmill-ai/react/helpers/utc.date.render', () => ({
  UtcToLocalDateRender: ({ date }: { date: string }) => <span>{date}</span>,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) => permissionSet.has(`${resource}:${action}`),
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => mockUser,
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: mockBrands, isLoading: mockBrandsLoading }),
}));

const response = (body: unknown, ok = true) => ({
  ok,
  json: async () => body,
});

const makeStatus = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  globalEnabled: true,
  organizationEnabled: true,
  indexedItems: 1,
  lastIndexed: '2026-01-02T00:00:00.000Z',
  embeddingModel: 'openai/text-embedding-3-small',
  vectorStore: 'pgvector',
  ...overrides,
});

const makeItems = (count: number, prefix = 'item') =>
  Array.from({ length: count }, (_, index) => ({
    sourceId: `${prefix}-${index + 1}`,
    sourceType: 'text',
    indexedDate: '2026-01-01T00:00:00.000Z',
    chunkCount: 2,
    charCount: 120,
  }));

let currentStatus: ReturnType<typeof makeStatus>;
let currentItems: ReturnType<typeof makeItems>;
let currentSearchHits: Array<{ text: string; sourceType: string; sourceId: string; score: number }>;
let failRefreshes = false;

const CacheStatusControl = ({ orgId }: { orgId: string }) => {
  const { mutate } = useSWRConfig();
  return (
    <button
      onClick={() => mutate(
        `rag-status-${orgId}-brand-1`,
        (current: any) => ({ ...current, enabled: false }),
        false,
      )}
    >
      Disable cached status
    </button>
  );
};

const tree = (cache: Map<any, any>, withCacheControl = false, legacy = false, throwOnRefreshError = false) => (
  <SWRConfig
    value={{
      provider: () => cache,
      dedupingInterval: 0,
      onError: throwOnRefreshError ? (error: Error) => { throw error; } : undefined,
    }}
  >
    <KnowledgeBase brandId={legacy ? undefined : 'brand-1'} legacy={legacy} />
    {withCacheControl ? <CacheStatusControl orgId={mockUser.orgId} /> : null}
  </SWRConfig>
);

const renderKnowledge = (withCacheControl = false, legacy = false, throwOnRefreshError = false) => {
  const cache = new Map<any, any>();
  const view = render(tree(cache, withCacheControl, legacy, throwOnRefreshError));
  return { cache, ...view };
};

const expectButtonDisabled = (name: string | RegExp, disabled = true) => {
  const button = screen.getByRole('button', { name }) as HTMLButtonElement;
  expect(button.disabled).toBe(disabled);
};

describe('KnowledgeBase', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUser = { orgId: 'org-1', isSuperAdmin: false };
    mockBrands = [{ id: 'brand-1', name: 'Brand One', enabled: true }];
    mockBrandsLoading = false;
    permissionSet = new Set(['brands:update', 'ai-config:update']);
    currentStatus = makeStatus();
    currentItems = makeItems(1);
    currentSearchHits = [{ text: 'A useful answer', sourceType: 'text', sourceId: 'item-1', score: 0.9 }];
    failRefreshes = false;
    fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      const method = options?.method || 'GET';
      if (url.startsWith('/rag/status')) return response(currentStatus, !failRefreshes);
      if (url.startsWith('/rag/items?')) {
        const request = new URL(url, 'https://app.postmill.ai');
        const offset = Number(request.searchParams.get('offset') || 0);
        const limit = Number(request.searchParams.get('limit') || 20);
        return response({
          items: currentItems.slice(offset, offset + limit),
          total: currentItems.length,
          offset,
          limit,
        }, !failRefreshes);
      }
      if (url === '/rag/enabled' && method === 'PUT') {
        currentStatus = { ...currentStatus, enabled: true, organizationEnabled: true };
        return response({ ragEnabled: true });
      }
      if (url === '/rag/settings' && method === 'PUT') return response({ success: true });
      if (url === '/rag/settings') {
        return response({
          enabled: currentStatus.globalEnabled,
          vectorStore: 'pgvector',
          chunkSize: 500,
          chunkOverlap: 100,
        });
      }
      if (url === '/rag/search' && method === 'POST') return response({ results: currentSearchHits });
      if (url === '/rag/index' && method === 'POST') return response({ success: true });
      if (url === '/rag/backfill' && method === 'POST') return response({ indexed: 1 });
      if (url.startsWith('/rag/items/') && method === 'DELETE') return response({ success: true });
      return response({});
    });
  });

  it('distinguishes platform-off and prevents every dependent submission', async () => {
    currentStatus = makeStatus({ enabled: false, globalEnabled: false, organizationEnabled: false });
    renderKnowledge();

    expect((await screen.findAllByRole('alert')).length).toBe(1);
    expect(screen.getByText('Knowledge is turned off for this deployment. Contact the platform operator to turn it on.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable Knowledge' })).toBeNull();
    expectButtonDisabled('+ Add Content');
    expectButtonDisabled('Learn from my posts');
    const input = screen.getByPlaceholderText('Search what the AI knows…') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'launch' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expectButtonDisabled('Search');
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();

    expect(fetchMock.mock.calls.filter(([, options]) => options?.method && options.method !== 'GET')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalledWith('/rag/settings');
  });

  it('explains org-off without permission instead of showing a dead enable button', async () => {
    currentStatus = makeStatus({ enabled: false, organizationEnabled: false });
    permissionSet = new Set(['brands:update']);
    renderKnowledge();

    expect((await screen.findAllByRole('alert')).length).toBe(1);
    expect(screen.getByText('Knowledge is turned off for this organization. Ask an administrator with AI settings permission to enable it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable Knowledge' })).toBeNull();
    expectButtonDisabled('+ Add Content');
    expectButtonDisabled('Learn from my posts');
  });

  it('distinguishes a disabled Brand Kit for editors and read-only users', async () => {
    mockBrands = [{ id: 'brand-1', name: 'Brand One', enabled: false }];
    const { unmount } = renderKnowledge();

    expect((await screen.findAllByRole('alert')).length).toBe(1);
    expect(screen.getByText('This Brand Kit is turned off. Turn it on from Voice & Tone to add to or search its Knowledge.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Voice & Tone' }).getAttribute('href')).toBe('/brands/brand-1/voice');
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable Knowledge' })).toBeNull();
    expectButtonDisabled('+ Add Content');
    expectButtonDisabled('Learn from my posts');
    expect((screen.getByPlaceholderText('Search what the AI knows…') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/rag/items/text/item-1?brandId=brand-1', expect.objectContaining({ method: 'DELETE' }));
    });
    unmount();

    permissionSet = new Set();
    renderKnowledge();
    expect(await screen.findByText('This Brand Kit is turned off. Ask an administrator to turn it on from Voice & Tone.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open Voice & Tone' })).toBeNull();
  });

  it('keeps embedding details inside super-admin advanced settings', async () => {
    mockUser = { orgId: 'org-1', isSuperAdmin: true };
    currentStatus = makeStatus({ enabled: false, globalEnabled: false, organizationEnabled: false });
    renderKnowledge();

    expect(await screen.findByText('Knowledge is turned off for this deployment. Open Advanced settings to allow it, then enable it for this organization.')).toBeTruthy();
    expect(screen.queryByText('Embedding model')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enable Knowledge' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Advanced settings' }));

    expect(await screen.findByText('Embedding model')).toBeTruthy();
    expect(screen.getByText('openai/text-embedding-3-small')).toBeTruthy();
    expect(screen.getByText('Allow Knowledge on this deployment')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/rag/settings');
  });

  it('uses plain labels and preserves read-only search when Knowledge is enabled', async () => {
    permissionSet = new Set();
    renderKnowledge();

    expect(await screen.findByText('Items the AI learned')).toBeTruthy();
    expect(screen.getByText('Last learned')).toBeTruthy();
    expect(screen.getByText('Sections')).toBeTruthy();
    expect(screen.getByText('Characters')).toBeTruthy();
    expect(screen.getByText('Learned on')).toBeTruthy();
    expect(screen.queryByText('Embedding model')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expectButtonDisabled('+ Add Content');
    expectButtonDisabled('Learn from my posts');

    const input = screen.getByPlaceholderText('Search what the AI knows…') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'launch' } });
    expectButtonDisabled('Search', false);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('A useful answer')).toBeTruthy();
  });

  it('offers only supported plain-text formats for file content', async () => {
    renderKnowledge();
    expect(await screen.findByText('item-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Content' }));
    fireEvent.click(screen.getByRole('button', { name: 'File' }));

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('.txt,.md,.csv');
  });

  it('rejects a PDF before reading or indexing it even when the picker filter is bypassed', async () => {
    renderKnowledge();
    expect(await screen.findByText('item-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Content' }));
    fireEvent.click(screen.getByRole('button', { name: 'File' }));

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const readAsText = vi.spyOn(FileReader.prototype, 'readAsText');
    fireEvent.change(input, {
      target: {
        files: [new File(['%PDF-1.7\u0000binary'], 'brief.PDF', { type: 'application/pdf' })],
      },
    });

    expect(readAsText).not.toHaveBeenCalled();
    expect(toasterShow).toHaveBeenCalledWith(
      'File type ".pdf" is not allowed. Allowed types: .txt, .md, .csv',
      'warning',
    );
    expect(screen.queryByText(/File loaded:/)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith('/rag/index', expect.anything());
    readAsText.mockRestore();
  });

  it('preserves Unassigned Knowledge wording and enabled deletion', async () => {
    renderKnowledge(false, true);

    expect(await screen.findByText('Unassigned Knowledge')).toBeTruthy();
    expect(screen.getByText('Content not assigned to a Brand Kit, including legacy and org-wide auto-indexed content. Review or delete it here; re-add it to a Brand Kit for brand-scoped retrieval.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/rag/items/text/item-1?scope=unassigned', expect.objectContaining({ method: 'DELETE' }));
    });
    expect(toasterShow).toHaveBeenCalledWith('Item deleted', 'success');
  });

  it('keeps a successful add when refreshing Knowledge fails', async () => {
    renderKnowledge(false, false, true);
    expect(await screen.findByText('item-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Add Content' }));
    fireEvent.change(screen.getByPlaceholderText('Paste or type something for the AI to learn...'), {
      target: { value: 'New Knowledge item' },
    });
    failRefreshes = true;
    fireEvent.click(screen.getByRole('button', { name: 'Add to Knowledge' }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toasterShow).toHaveBeenCalledWith('Added to Knowledge', 'success');
    expect(toasterShow).not.toHaveBeenCalledWith('Could not add content', 'warning');
  });

  it('keeps a successful delete when refreshing Knowledge fails', async () => {
    renderKnowledge(false, false, true);
    expect(await screen.findByText('item-1')).toBeTruthy();
    failRefreshes = true;
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toasterShow).toHaveBeenCalledWith('Item deleted', 'success');
    expect(toasterShow).not.toHaveBeenCalledWith('Failed to delete item', 'warning');
  });

  it('keeps a successful backfill when refreshing Knowledge fails', async () => {
    renderKnowledge(false, false, true);
    expect(await screen.findByText('item-1')).toBeTruthy();
    failRefreshes = true;
    fireEvent.click(screen.getByRole('button', { name: 'Learn from my posts' }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toasterShow).toHaveBeenCalledWith('Finished learning from your posts — added 1 new items', 'success');
    expect(toasterShow).not.toHaveBeenCalledWith('Could not learn from your posts', 'warning');
  });

  it('clears every loaded SWR page after enabling and revalidates on revisit without stale search results', async () => {
    currentItems = makeItems(21);
    currentSearchHits = [{ text: 'Old search result', sourceType: 'text', sourceId: 'item-1', score: 0.9 }];
    const { cache } = renderKnowledge(true);

    expect(await screen.findByText('item-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('item-21')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Search what the AI knows…'), { target: { value: 'launch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('Old search result')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Disable cached status' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Old search result')).toBeNull();
    fetchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Enable Knowledge' }));

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Knowledge enabled for this organization', 'success');
    });
    const itemRequests = fetchMock.mock.calls.filter(([url, options]) => url.startsWith('/rag/items?') && !options?.method);
    const offsets = itemRequests.map(([url]) => new URL(url, 'https://app.postmill.ai').searchParams.get('offset')).sort();
    expect(offsets).toEqual(['20']);
    expect(cache.get('rag-items-org-1-offset=0&limit=20&brandId=brand-1')?.data).toBeUndefined();
    expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('/rag/status'))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith('/rag/enabled', expect.objectContaining({ method: 'PUT' }));
    expect(screen.queryByText('Old search result')).toBeNull();
    expectButtonDisabled('+ Add Content', false);
    expectButtonDisabled('Learn from my posts', false);

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('item-1')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => new URL(url, 'https://app.postmill.ai').searchParams.get('offset') === '0')).toHaveLength(1);
  });

  it('scopes status and item caches to the current organization', async () => {
    const { cache, rerender } = renderKnowledge();
    expect(await screen.findByText('item-1')).toBeTruthy();
    expect(Array.from(cache.keys())).toEqual(expect.arrayContaining([
      'rag-status-org-1-brand-1',
      'rag-items-org-1-offset=0&limit=20&brandId=brand-1',
    ]));

    mockUser = { orgId: 'org-2', isSuperAdmin: false };
    currentItems = makeItems(1, 'org-two-item');
    rerender(tree(cache));
    expect(await screen.findByText('org-two-item-1')).toBeTruthy();
    expect(screen.queryByText('item-1')).toBeNull();
    expect(Array.from(cache.keys())).toEqual(expect.arrayContaining([
      'rag-status-org-2-brand-1',
      'rag-items-org-2-offset=0&limit=20&brandId=brand-1',
    ]));
  });
});
