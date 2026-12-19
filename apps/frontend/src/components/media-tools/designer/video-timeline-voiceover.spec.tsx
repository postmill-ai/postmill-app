import React, { act } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';

const { fetchMock, showMock, openModal } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  showMock: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-a' }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({
    status: undefined,
    isLoading: false,
    operationAvailable: () => true,
    toolAvailable: () => true,
    tool: () => undefined,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal, closeAll: vi.fn(), closeById: vi.fn(), closeCurrent: vi.fn() }),
  usePromptModal: () => ({ open: vi.fn() }),
  useHasOpenModals: () => false,
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

class MockAudioContext {
  createGain() {
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
  }
  createBufferSource() {
    return { connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  }
  createMediaElementSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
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

let VideoTimeline: (typeof import('./video-timeline'))['VideoTimeline'];

beforeAll(async () => {
  vi.stubGlobal('AudioContext', MockAudioContext);
  ({ VideoTimeline } = await import('./video-timeline'));
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  showMock.mockReset();
  openModal.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const okJson = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as Response;

const deferred = () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const makeStore = () => {
  const store = createDesignerStore(400, 300);
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'clip-1',
    startMs: 0,
    endMs: 4000,
    src: '/old.mp4',
  } as VideoClip);
  store.getState().loadDesign(store.getState().doc, 'design-a', 'A');
  return store;
};

const makeOtherDesignDoc = () => {
  const other = createDesignerStore(400, 300);
  other.getState().setMode('video');
  return other.getState().doc;
};

describe('VideoTimeline generateVoiceover design switch', () => {
  it('does not modify the design opened while the TTS request is pending', async () => {
    const store = makeStore();
    const gate = deferred();
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/dashboard/media-jobs')) return Promise.resolve(okJson({ jobs: [] }));
      if (url === '/media/text-to-speech') return gate.promise;
      return Promise.resolve(okJson({}));
    });

    render(<VideoTimeline store={store} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/dashboard/media-jobs?designId=design-a')
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Voiceover' }));
    const generate = openModal.mock.calls[0][0].children.props.onGenerate as (
      text: string,
      voiceId: string
    ) => Promise<void>;

    let generating!: Promise<void>;
    await act(async () => {
      generating = generate('Hello world', 'voice-1');
    });

    let tracksBefore = 0;
    act(() => {
      store.getState().loadDesign(makeOtherDesignDoc(), 'design-b', 'B');
      tracksBefore = (store.getState().doc.outputs[0] as VideoOutput).tracks.length;
    });

    await act(async () => {
      gate.resolve(okJson({ id: 'file-1', path: '/voiceover.mp3' }));
      await generating;
    });

    expect(store.getState().designId).toBe('design-b');
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks).toHaveLength(tracksBefore);
    expect(showMock).toHaveBeenCalledWith(
      'Voiceover saved to Files — it was not added because you switched designs',
      'warning'
    );
  }, 10_000);

  const stubRecordedUpload = (gate: ReturnType<typeof deferred>) => {
    vi.stubGlobal('MediaRecorder', class {});
    const originalCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string, ...rest: any[]) => {
      const el = originalCreate(tag, ...(rest as []));
      if (tag === 'audio') {
        Object.defineProperty(el, 'duration', { value: 2 });
        Object.defineProperty(el, 'src', {
          set: () => setTimeout(() => el.onloadedmetadata?.(new Event('loadedmetadata')), 0),
        });
      }
      return el;
    });
    const store = makeStore();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/dashboard/media-jobs')) return Promise.resolve(okJson({ jobs: [] }));
      if (url === '/files/upload-simple' && init?.method === 'POST') return gate.promise;
      return Promise.resolve(okJson({}));
    });
    return store;
  };

  const startRecordedUpload = async () => {
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/dashboard/media-jobs?designId=design-a')
    ));
    fireEvent.click(screen.getByRole('button', { name: '● Record' }));
    const onAdd = openModal.mock.calls[0][0].children.props.onAdd as (
      blob: Blob,
      mimeType: string
    ) => Promise<void>;
    let adding!: Promise<void>;
    await act(async () => {
      adding = onAdd(new Blob(['recorded-bytes'], { type: 'audio/webm' }), 'audio/webm');
    });
    return { adding };
  };

  it('marks a microphone voiceover upload for a persistent Files notice when the timeline unmounts mid-upload', async () => {
    const gate = deferred();
    const store = stubRecordedUpload(gate);
    const { unmount } = render(<VideoTimeline store={store} />);
    const { adding } = await startRecordedUpload();

    const uploadCall = fetchMock.mock.calls.find(
      ([url, init]: [string, RequestInit]) =>
        url === '/files/upload-simple' && init?.method === 'POST'
    );
    expect(uploadCall).toBeTruthy();
    const body = uploadCall![1].body as FormData;
    expect(body.get('voiceoverRecording')).toBe('true');
    expect(body.get('file')).toBeTruthy();

    unmount();
    await act(async () => {
      gate.resolve(okJson({ id: 'file-rec', path: '/recorded.webm' }));
      await adding;
    });

    expect(showMock).not.toHaveBeenCalledWith('Voiceover added to timeline', 'success');
  }, 10_000);

  it('does not modify the design opened while a recorded upload is pending', async () => {
    const gate = deferred();
    const store = stubRecordedUpload(gate);
    render(<VideoTimeline store={store} />);
    const { adding } = await startRecordedUpload();

    let tracksBefore = 0;
    act(() => {
      store.getState().loadDesign(makeOtherDesignDoc(), 'design-b', 'B');
      tracksBefore = (store.getState().doc.outputs[0] as VideoOutput).tracks.length;
    });

    const uploadCall = fetchMock.mock.calls.find(
      ([url, init]: [string, RequestInit]) =>
        url === '/files/upload-simple' && init?.method === 'POST'
    );
    expect(uploadCall).toBeTruthy();
    expect((uploadCall![1].body as FormData).get('voiceoverRecording')).toBe('true');

    await act(async () => {
      gate.resolve(okJson({ id: 'file-rec', path: '/recorded.webm' }));
      await adding;
    });

    expect(store.getState().designId).toBe('design-b');
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks).toHaveLength(tracksBefore);
    expect(showMock).toHaveBeenCalledWith(
      'Voiceover saved to Files — it was not added because you switched designs',
      'warning'
    );
    expect(showMock).not.toHaveBeenCalledWith('Voiceover added to timeline', 'success');
  }, 10_000);

  it('toasts localized budget copy with a settings link on 429 BudgetExceeded', async () => {
    const store = makeStore();
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/dashboard/media-jobs')) return Promise.resolve(okJson({ jobs: [] }));
      if (url === '/media/text-to-speech') {
        return Promise.resolve({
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
      }
      return Promise.resolve(okJson({}));
    });

    render(<VideoTimeline store={store} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/dashboard/media-jobs?designId=design-a')
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Voiceover' }));
    const generate = openModal.mock.calls[0][0].children.props.onGenerate as (
      text: string,
      voiceId: string
    ) => Promise<void>;

    await act(async () => {
      await generate('Hello world', 'voice-1');
    });

    expect(showMock).toHaveBeenCalledWith(
      'AI budget exceeded — contact your admin to increase limits.',
      'warning',
      '/settings/ai/llm-providers',
      'Open settings'
    );
    expect(showMock).not.toHaveBeenCalledWith('org_budget_exceeded', 'warning');
  }, 10_000);
});
