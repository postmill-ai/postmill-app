import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { KnowledgeBase } from './knowledge-base';

const fetchMock = vi.fn();
const toasterShow = vi.fn();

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
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/helpers/utc.date.render', () => ({
  UtcToLocalDateRender: ({ date }: { date: string }) => <span>{date}</span>,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) => `${resource}:${action}` === 'ai-config:update',
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1', isSuperAdmin: false }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [{ id: 'brand-1', name: 'Brand One', enabled: true }], isLoading: false }),
}));

const response = (body: unknown, ok = true) => ({
  ok,
  json: async () => body,
});

describe('KnowledgeBase enable failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      const method = options?.method || 'GET';
      if (url.startsWith('/rag/status')) {
        return response({
          enabled: false,
          globalEnabled: true,
          organizationEnabled: false,
          indexedItems: 0,
          lastIndexed: null,
          embeddingModel: 'openai/text-embedding-3-small',
          vectorStore: 'pgvector',
        });
      }
      if (url.startsWith('/rag/items?')) return response({ items: [], total: 0, offset: 0, limit: 20 });
      if (url === '/rag/enabled' && method === 'PUT') throw new Error('network down');
      return response({});
    });
  });

  it('warns instead of silently rejecting when the enable request fails', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <KnowledgeBase brandId="brand-1" />
      </SWRConfig>,
    );

    const enable = await screen.findByRole('button', { name: 'Enable Knowledge' });
    fireEvent.click(enable);

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Failed to enable Knowledge', 'warning');
    });
    expect((screen.getByRole('button', { name: 'Enable Knowledge' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
