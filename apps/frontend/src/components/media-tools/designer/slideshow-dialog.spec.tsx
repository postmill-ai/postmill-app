import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({
    status: undefined as undefined,
    isLoading: false,
    operationAvailable: () => true,
    toolAvailable: () => true,
    tool: (): undefined => undefined,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn(), closeById: vi.fn(), closeCurrent: vi.fn() }),
  usePromptModal: () => ({ open: vi.fn() }),
  useHasOpenModals: () => false,
}));

const pickerMocks = vi.hoisted(() => ({ options: [] as Array<Record<string, any>> }));
const mediaImportMocks = vi.hoisted(() => ({ importStock: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => {
    pickerMocks.options.push(options);
    return { open: vi.fn(), element: null as null };
  },
}));
vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => mediaImportMocks.importStock,
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

// video-timeline builds a module-scope AudioContext singleton, which jsdom
// lacks — stub it before the module is imported.
class MockAudioContext {
  createGain() {
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
  }
  createBufferSource() {
    return { connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  }
  createMediaElementSource() {
    return { connect: vi.fn() };
  }
  get destination() {
    return {};
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

let SlideshowDialog: (typeof import('./video-timeline'))['SlideshowDialog'];

beforeAll(async () => {
  vi.stubGlobal('AudioContext', MockAudioContext);
  ({ SlideshowDialog } = await import('./video-timeline'));
});

const toaster = { show: vi.fn() };

const wrap = (ui: React.ReactElement) =>
  render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>);

beforeEach(() => {
  fetchMock.mockReset();
  toaster.show.mockReset();
  pickerMocks.options.length = 0;
  mediaImportMocks.importStock.mockReset();
});

afterEach(cleanup);

describe('SlideshowDialog error surfacing', () => {
  it('toasts localized budget copy with a settings link on 429 BudgetExceeded', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      clone() {
        return this;
      },
      json: async () => ({
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      }),
    } as unknown as Response);

    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('Describe the slideshow...'), {
      target: { value: 'a slideshow' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() =>
      expect(toaster.show).toHaveBeenCalledWith(
        'AI budget exceeded — contact your admin to increase limits.',
        'warning',
        '/settings/ai/llm-providers',
        'Open settings'
      ),
    );
    expect(toaster.show).not.toHaveBeenCalledWith('org_budget_exceeded', 'warning');
  });

  it('toasts the server error message when generate-slide 409s', async () => {
    // Prod regression: the dialog closed on a 409 { error, category } without
    // surfacing the reason — the user only saw "Slideshow failed to generate".
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'Text-to-speech is not available. Configure a TTS-capable media provider (ElevenLabs or OpenAI) in Settings > Media.',
        category: 'speech',
      }),
    } as Response);

    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('Describe the slideshow...'), {
      target: { value: 'fresh farm vegetables slideshow, rustic style' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() =>
      expect(toaster.show).toHaveBeenCalledWith(
        'Text-to-speech is not available. Configure a TTS-capable media provider (ElevenLabs or OpenAI) in Settings > Media.',
        'warning',
      ),
    );
  });

  it('falls back to the generic message when the 409 body carries none', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({}),
    } as Response);

    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('Describe the slideshow...'), {
      target: { value: 'a slideshow' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() =>
      expect(toaster.show).toHaveBeenCalledWith('Slideshow generation failed', 'warning'),
    );
  });

  it('hands the job id to onResult on success', async () => {
    const onResult = vi.fn();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'slide-job-1', status: 'pending' }),
    } as Response);

    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={onResult} />);
    fireEvent.change(await screen.findByPlaceholderText('Describe the slideshow...'), {
      target: { value: 'a slideshow' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(onResult).toHaveBeenCalledWith('video', 'slide-job-1'));
    expect(toaster.show).not.toHaveBeenCalled();
  });
});

describe('SlideshowDialog image imports', () => {
  const imagesPicker = () => pickerMocks.options.find((options) => options.title === 'Add images')!;

  it('mints content-pack images before handing them to the slideshow provider', async () => {
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed-slide.png', fileId: 'licensed-slide',
      width: 1200, height: 800, type: 'image',
    });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'slide-job-1', status: 'pending' }),
    } as Response);
    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    const onConfirm = imagesPicker().onConfirm as (items: Array<Record<string, unknown>>) => Promise<unknown>;

    let outcome: unknown;
    await act(async () => {
      outcome = await onConfirm([{
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-slide-1', stockType: 'photo',
      }]);
    });

    expect(outcome).toEqual(['licensed-slide']);
    expect(mediaImportMocks.importStock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'vecteezy-slide-1', stockSource: 'vecteezy', stockType: 'photo',
    }));
    expect(screen.getByText('licensed-slide.png')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/media/generate-slide', expect.anything()));
    const [, init] = fetchMock.mock.calls.find(([url]) => url === '/media/generate-slide')!;
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      imageUrls: ['/uploads/licensed-slide.png'],
    });
  });

  it('adds free stock images without an unnecessary import', async () => {
    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    const onConfirm = imagesPicker().onConfirm as (items: Array<Record<string, unknown>>) => Promise<unknown>;

    await act(async () => {
      await onConfirm([{
        source: 'stock', url: 'https://cdn.example.test/free.png', width: 1200, height: 800,
        type: 'image', stockSource: 'unsplash',
      }]);
    });

    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(screen.getByText('free.png')).toBeTruthy();
  });

  it('toasts and adds nothing when a licensed import fails', async () => {
    mediaImportMocks.importStock.mockRejectedValue(new Error('Licensed download unavailable'));
    wrap(<SlideshowDialog fetch={fetchMock as never} toaster={toaster as never} onResult={vi.fn()} />);
    const onConfirm = imagesPicker().onConfirm as (items: Array<Record<string, unknown>>) => Promise<unknown>;

    let outcome: unknown;
    await act(async () => {
      outcome = await onConfirm([{
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-slide-1', stockType: 'photo',
      }]);
    });

    expect(outcome).toBe(false);
    expect(toaster.show).toHaveBeenCalledWith('Licensed download unavailable', 'warning');
    expect(screen.queryByText('preview.png')).toBeNull();
  });
});
