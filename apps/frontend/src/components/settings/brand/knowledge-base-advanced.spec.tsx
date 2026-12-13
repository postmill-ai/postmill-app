import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { KnowledgeBase } from './knowledge-base';

const fetchMock = vi.fn();
const toasterShow = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ isSuperAdmin: true }),
}));

const response = (body: unknown, ok = true) => ({
  ok,
  json: async () => body,
});

const settings = {
  enabled: true,
  vectorStore: 'qdrant',
  qdrantUrl: 'https://qdrant.example.test',
  qdrantCollection: 'knowledge',
  qdrantConfigured: true,
  distance: 'Cosine',
  pgTable: 'postmill_rag',
  pgConfigured: false,
  pineconeIndex: '',
  pineconeHost: '',
  pineconeConfigured: false,
  embeddingDimension: 1536,
  chunkSize: 600,
  chunkOverlap: 125,
  chunkStrategy: 'semantic',
  fusionStrategy: 'weighted-sum',
  rrfK: 90,
  vectorWeight: 0.8,
  bm25Weight: 0.2,
  bm25K1: 1.5,
  bm25B: 0.6,
  autoIndex: true,
  autoIndexSources: ['https://example.test/blog/*'],
};

describe('KnowledgeBase advanced settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/rag/settings' && options?.method === 'PUT') return response({ success: true });
      if (url === '/rag/settings') return response(settings);
      if (url.startsWith('/rag/status')) {
        return response({
          enabled: true,
          globalEnabled: true,
          organizationEnabled: true,
          indexedItems: 0,
          lastIndexed: null,
          embeddingModel: 'openai/text-embedding-3-small',
          vectorStore: 'qdrant',
        });
      }
      if (url.startsWith('/rag/items')) {
        return response({ items: [], total: 0, offset: 0, limit: 20 });
      }
      return response({});
    });
  });

  it('shows and saves only settings that affect runtime behavior', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <KnowledgeBase brandId="brand-1" />
      </SWRConfig>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Advanced settings \(most people can skip these\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Show advanced settings' }));

    expect(screen.getByText('Vector database')).toBeTruthy();
    expect(screen.getByDisplayValue('600')).toBeTruthy();
    expect(screen.getByDisplayValue('125')).toBeTruthy();
    expect(screen.getByText('Embedding Dimension')).toBeTruthy();
    for (const unsupported of ['Strategy', 'Fixed Size', 'Fusion', 'RRF K', 'Vector Weight', 'BM25 Weight', 'BM25', 'Auto-Index', 'URL Patterns']) {
      expect(screen.queryByText(unsupported)).toBeNull();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/rag/settings', expect.objectContaining({ method: 'PUT' }));
    });
    const [, options] = fetchMock.mock.calls.find(([url, request]) => url === '/rag/settings' && request?.method === 'PUT')!;
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({
      enabled: true,
      vectorStore: 'qdrant',
      qdrantUrl: 'https://qdrant.example.test',
      qdrantCollection: 'knowledge',
      distance: 'Cosine',
      embeddingDimension: 1536,
      chunkSize: 600,
      chunkOverlap: 125,
    });
    for (const unsupported of ['chunkStrategy', 'fusionStrategy', 'rrfK', 'vectorWeight', 'bm25Weight', 'bm25K1', 'bm25B', 'autoIndex', 'autoIndexSources']) {
      expect(body).not.toHaveProperty(unsupported);
    }
  });
});
