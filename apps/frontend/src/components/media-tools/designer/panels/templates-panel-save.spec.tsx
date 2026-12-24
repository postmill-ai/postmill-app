import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { TemplatesPanel } from './templates-panel';
import { renderDesignLibraryPreview } from '../output-thumbnail';
import { captureStageThumbnail } from '../stage-thumbnail';

const mockFetch = vi.fn();
const mockOpenModal = vi.fn();
const mockDecisionOpen = vi.fn();
const mockToasterShow = vi.fn();
const mockT = (_key: string, fallback: string, params?: Record<string, any>) =>
  Object.entries(params || {}).filter(([key]) => key !== 'interpolation').reduce(
    (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
    fallback,
  );

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
  useDecisionModal: () => ({ open: mockDecisionOpen }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({ useT: () => mockT }));
vi.mock('@postmill-ai/frontend/components/media-tools/designer/brand-kit-context', () => ({
  useBrandKit: () => ({ activeBrand: { id: 'brand-a' } }),
}));
vi.mock('../brand-kit-context', () => ({ useBrandKit: () => ({ activeBrand: { id: 'brand-a' } }) }));
vi.mock('use-debounce', () => ({ useDebounce: (value: string) => [value, {}] }));
vi.mock('../stage-thumbnail', () => ({ captureStageThumbnail: vi.fn() }));
vi.mock('../output-thumbnail', () => ({ renderDesignLibraryPreview: vi.fn() }));
vi.mock('./save-template-modal', () => ({
  SaveTemplateModal: ({ onSave }: { onSave: (category: string) => Promise<boolean> }) => (
    <button type="button" onClick={() => void onSave('Social')}>Confirm save template</button>
  ),
}));

const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

const makeStore = () => {
  const state = {
    designName: 'Current',
    templateId: null as null,
    doc: { mode: 'image', outputs: [{ id: 'out', formatId: 'ig-post', width: 1080, height: 1080, children: [] as never[] }] },
    loadDesign: vi.fn(),
    setTemplateId: vi.fn(),
  };
  return { getState: () => state } as any;
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockDecisionOpen.mockResolvedValue(true);
});

describe('TemplatesPanel template saving', () => {
  it('saves an artboard thumbnail instead of capturing the editor stage', async () => {
    vi.mocked(renderDesignLibraryPreview).mockResolvedValue('data:image/jpeg;base64,artboard');
    mockFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/media/design-templates/folders') return response([]);
      if (url.startsWith('data:image/jpeg')) return { blob: async () => new Blob(['artboard']) };
      if (url === '/files/upload-simple') return response({ id: 'thumb-artboard' });
      if (url === '/media/design-templates' && options?.method === 'POST') return response({ id: 'new-template' });
      return response({ templates: [], total: 0, page: 1, limit: 24, categories: [], unfiledCount: 0 });
    });
    const store = makeStore();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <TemplatesPanel store={store} onClose={vi.fn()} guard={vi.fn().mockResolvedValue(true)} showSaveCurrent />
      </SWRConfig>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Save current as template' }));
    const config = mockOpenModal.mock.calls.at(-1)![0];
    render(<>{config.children(vi.fn())}</>);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save template' }));

    await waitFor(() => expect(store.getState().setTemplateId).toHaveBeenCalledWith('new-template'));
    expect(renderDesignLibraryPreview).toHaveBeenCalledWith(store.getState().doc);
    expect(captureStageThumbnail).not.toHaveBeenCalled();
    const post = mockFetch.mock.calls.find(([url, options]) =>
      url === '/media/design-templates' && (options as RequestInit)?.method === 'POST');
    expect(JSON.parse(String(post![1].body))).toMatchObject({
      thumbnailFileId: 'thumb-artboard',
      doc: store.getState().doc,
    });
  });
});
