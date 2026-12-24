import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach, beforeAll, afterAll } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback,
}));

const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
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

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null as null }),
}));

const closestAspectRatioMock = vi.fn((_width: number, _height: number) => '1:1');
vi.mock('@postmill-ai/frontend/components/media-tools/replicate/aspect-ratio', () => ({
  closestAspectRatio: (width: number, height: number) => closestAspectRatioMock(width, height),
}));

const addImageClipMock = vi.fn();
vi.mock('@postmill-ai/frontend/components/media-tools/designer/add-media-to-timeline', () => ({
  addMediaToTimeline: vi.fn(),
  addVoiceoverToTimeline: vi.fn(),
  probeAudioDuration: vi.fn(),
  probeVideoMetadata: vi.fn(),
  addImageClipToTimeline: (store: unknown, options: unknown) => addImageClipMock(store, options),
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { AiPanel } from './ai-panel';

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

// jsdom never fires img.onload for real URLs — stub Image so the probed
// natural size is deterministic and onload fires immediately.
class MockImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 400;
  naturalHeight = 300;
  set src(_v: string) {
    setTimeout(() => this.onload?.(), 0);
  }
}

beforeAll(() => vi.stubGlobal('Image', MockImage));
afterAll(() => vi.unstubAllGlobals());

const addElementMock = vi.fn();
let docMode: 'image' | 'video' = 'image';
let jobsPayload: unknown[] = [];
let outputSize = { width: 100, height: 100 };

const readState = () => ({
  doc: { mode: docMode, outputs: [outputSize] },
  currentOutput: 0,
  addElement: addElementMock,
});
const store = Object.assign(
  (selector: (state: ReturnType<typeof readState>) => unknown) => selector(readState()),
  { getState: readState }
);

const renderPanel = (onClose?: () => void) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AiPanel store={store} onClose={onClose} />
    </SWRConfig>
  );

const typePrompt = async (text: string) => {
  const input = await screen.findByPlaceholderText('Describe the image...');
  fireEvent.change(input, { target: { value: text } });
};

const callsTo = (path: string) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes(path));

const generateLegacyAndClick = async () => {
  await typePrompt('a cat');
  fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
  fireEvent.click(await screen.findByTitle('Click to add to canvas'));
};

const defaultFetch = (url: string) => {
  if (url.includes('/media/generation-providers')) {
    return Promise.resolve(
      ok({
        providers: [{ identifier: 'google', name: 'Google AI Studio' }],
        default: { providerId: 'google-ai', model: 'imagen-3' },
      })
    );
  }
  if (url.includes('/media/studio/google/status')) {
    return Promise.resolve(ok({ configured: true, enabled: true }));
  }
  if (url.includes('/media/studio/google/jobs')) return Promise.resolve(ok(jobsPayload));
  if (url.includes('/media/generate-image-with-prompt')) {
    return Promise.resolve(ok({ id: 'f1', path: '/uploads/x.png', name: 'x' }));
  }
  if (url.includes('/generate')) return Promise.resolve(ok({ jobId: 'job-1' }));
  return Promise.resolve(ok({}));
};

beforeEach(() => {
  sessionStorage.clear();
  docMode = 'image';
  jobsPayload = [];
  outputSize = { width: 100, height: 100 };
  closestAspectRatioMock.mockClear();
  addElementMock.mockClear();
  toastShow.mockClear();
  addImageClipMock.mockReset().mockReturnValue('clip-1');
  fetchMock.mockReset();
  fetchMock.mockImplementation(defaultFetch);
});

afterEach(cleanup);

describe('AiPanel provider picker wiring', () => {
  it('follows the current output aspect instead of caching the initial canvas', async () => {
    const view = renderPanel();
    await waitFor(() => expect(closestAspectRatioMock).toHaveBeenCalledWith(100, 100));

    outputSize = { width: 100, height: 200 };
    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <AiPanel store={store} />
      </SWRConfig>
    );
    await waitFor(() => expect(closestAspectRatioMock).toHaveBeenCalledWith(100, 200));
  });

  it('posts the unchanged legacy payload on the Default path', async () => {
    renderPanel();
    await typePrompt('a cat');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(callsTo('/media/generate-image-with-prompt')).toHaveLength(1));
    const [, init] = callsTo('/media/generate-image-with-prompt')[0];
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ prompt: 'a cat' });
    expect(callsTo('/media/studio/google/generate')).toHaveLength(0);
  });

  it('hides the legacy Generate and routes generation through the compact studio when a provider is picked', async () => {
    renderPanel();
    await typePrompt('a cat');
    const select = (await screen.findByLabelText('Provider:')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'google' } });

    // Exactly one Generate button remains — the compact studio's, not the legacy one.
    const generate = await screen.findByRole('button', { name: 'Generate' });
    expect(screen.getAllByRole('button', { name: 'Generate' })).toHaveLength(1);
    fireEvent.click(generate);

    await waitFor(() => expect(callsTo('/media/studio/google/generate')).toHaveLength(1));
    expect(callsTo('/media/generate-image-with-prompt')).toHaveLength(0);
    const [, init] = callsTo('/media/studio/google/generate')[0];
    expect(JSON.parse((init as RequestInit).body as string).input.prompt).toBe('a cat');
  });
});

describe('AiPanel video-mode landing (prod regression cmvft5lss0020synvehyb9hjd)', () => {
  it('lands a legacy result as a timeline clip in video mode (addElement is a no-op there)', async () => {
    docMode = 'video';
    const onClose = vi.fn();
    renderPanel(onClose);
    await generateLegacyAndClick();

    await waitFor(() =>
      expect(addImageClipMock).toHaveBeenCalledWith(store, {
        url: '/uploads/x.png',
        fileId: 'f1',
        width: 400,
        height: 300,
      })
    );
    expect(addElementMock).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith('Image added to timeline', 'success');
    expect(onClose).toHaveBeenCalled();
  });

  it('lands a CompactStudioResult as a timeline clip in video mode', async () => {
    docMode = 'video';
    const onClose = vi.fn();
    jobsPayload = [
      {
        id: 'job-1',
        operation: 'image',
        status: 'completed',
        artifactUrl: '/uploads/cat.png',
        fileId: 'file-9',
        error: null,
        createdAt: '2026-10-19T00:00:00.000Z',
      },
    ];
    renderPanel(onClose);
    await typePrompt('a cat');
    const select = (await screen.findByLabelText('Provider:')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'google' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    await waitFor(() =>
      expect(addImageClipMock).toHaveBeenCalledWith(store, {
        url: '/uploads/cat.png',
        fileId: 'file-9',
        width: 400,
        height: 300,
      })
    );
    expect(toastShow).toHaveBeenCalledWith('Image added to timeline', 'success');
    expect(onClose).toHaveBeenCalled();
  });

  it('warns instead of toasting success when the timeline cannot take the clip', async () => {
    docMode = 'video';
    addImageClipMock.mockReturnValue(null);
    const onClose = vi.fn();
    renderPanel(onClose);
    await generateLegacyAndClick();

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith('Could not add the image to the timeline', 'warning')
    );
    expect(toastShow).not.toHaveBeenCalledWith('Image added to timeline', 'success');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the addElement path in image mode', async () => {
    docMode = 'image';
    const onClose = vi.fn();
    renderPanel(onClose);
    await generateLegacyAndClick();

    await waitFor(() =>
      expect(addElementMock).toHaveBeenCalledWith(
        expect.objectContaining({ src: '/uploads/x.png', fileId: 'f1', naturalWidth: 400, naturalHeight: 300 })
      )
    );
    expect(addImageClipMock).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledWith('Image added to canvas', 'success');
    expect(onClose).toHaveBeenCalled();
  });
});

describe('AiPanel storage-cap failure', () => {
  it('shows the storage reason with a billing link and no retry on a 402', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/media/generate-image-with-prompt')
        ? Promise.resolve({
            ok: false,
            status: 402,
            json: async () => ({ message: 'Hosted storage limit reached.' }),
          } as Response)
        : defaultFetch(url)
    );

    renderPanel();
    await typePrompt('a cat');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    expect(
      await screen.findByText(
        'Your storage is full, so the generated image cannot be saved. Free up space or add storage in Billing.'
      )
    ).toBeTruthy();
    // A retry repeats the same refusal (and bills the provider again), so the
    // panel must not offer it.
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    const billing = screen.getByRole('link', { name: 'Move to billing' });
    expect(billing.getAttribute('href')).toBe('/billing');
    expect(toastShow).not.toHaveBeenCalledWith('Image generated', 'success');
  });

  it('still offers a retry for a non-storage failure', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/media/generate-image-with-prompt')
        ? Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({}),
          } as Response)
        : defaultFetch(url)
    );

    renderPanel();
    await typePrompt('a cat');
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    expect(
      await screen.findByText('Image generation failed. Please try again.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('AiPanel storage-cap translations', () => {
  const localeRoot = path.resolve(
    __dirname,
    '../../../../../../../libraries/react-shared-libraries/src/translation/locales'
  );

  it('ships the storage-full message in every locale catalog', () => {
    const english = JSON.parse(
      fs.readFileSync(path.join(localeRoot, 'en', 'translation.json'), 'utf8')
    ) as Record<string, string>;
    expect(english.image_generation_storage_full).toBeTruthy();

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = JSON.parse(
        fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
      ) as Record<string, string>;
      expect(
        catalog.image_generation_storage_full,
        `${locale} image_generation_storage_full`
      ).toBeTruthy();
      if (locale !== 'en') {
        expect(
          catalog.image_generation_storage_full,
          `${locale} image_generation_storage_full is translated`
        ).not.toBe(english.image_generation_storage_full);
      }
    }
  });
});
