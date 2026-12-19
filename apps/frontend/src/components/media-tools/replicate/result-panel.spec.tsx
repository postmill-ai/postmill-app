import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback || key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (value: string) => value }),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/audio-player', () => ({
  AudioPlayer: () => null,
}));

vi.mock('./players/video-player', () => ({
  VideoPlayer: () => null,
}));

vi.mock('./use-generate', () => ({
  useGenerate: () => vi.fn(),
}));

import { ResultPanel } from './result-panel';
import { useReplicateStore } from './replicate.store';

const MODEL = {
  id: 'black-forest-labs/flux-dev',
  name: 'Flux Dev',
  coverImageUrl: null,
  warm: true,
  versionId: 'v1',
  inputSchema: null,
};

const setErrorState = (error: string, budgetExceeded: boolean) => {
  useReplicateStore.setState({
    selectedModel: MODEL,
    selectedCategory: 'text-to-image',
    runState: 'error',
    result: null,
    error,
    budgetExceeded,
  });
};

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

const wrap = (ui: React.ReactElement) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>
  );

const WHISPER_MODEL = {
  ...MODEL,
  id: 'openai/whisper',
  name: 'Whisper',
};

const OTHER_MODEL = {
  ...MODEL,
  id: 'other/transcriber',
  name: 'Other transcriber',
};

beforeEach(() => {
  useReplicateStore.getState().reset();
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
});

describe('ResultPanel model selection while polling', () => {
  it('KAN-2687: ignores a completed job after the model selection changes', async () => {
    let resolveJob!: (value: Response) => void;
    const pendingJob = new Promise<Response>((resolve) => {
      resolveJob = resolve;
    });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/jobs/')) return pendingJob;
      return Promise.resolve(ok({}));
    });
    useReplicateStore.setState({
      selectedCategory: 'stt',
      selectedModel: WHISPER_MODEL,
      runState: 'running',
      result: { kind: 'text', urls: [], jobId: 'job-stt' },
      error: null,
      budgetExceeded: false,
    });

    wrap(<ResultPanel medium="audio" />);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/media/replicate/jobs/job-stt')
    );

    act(() => {
      useReplicateStore.getState().setSelectedModel(OTHER_MODEL);
    });
    await waitFor(() =>
      expect(useReplicateStore.getState().selectedModel?.id).toBe('other/transcriber')
    );

    await act(async () => {
      resolveJob(
        ok({
          status: 'completed',
          result: {
            kind: 'text',
            urls: [],
            text: 'old model transcript',
          },
          error: null,
        })
      );
    });

    await waitFor(() => expect(useReplicateStore.getState().runState).toBe('idle'));
    expect(screen.queryByText('old model transcript')).toBeNull();
    expect(useReplicateStore.getState().result).toBeNull();
  });

  it('KAN-2687: ignores a completed job when the selection changed outside the picker', async () => {
    let resolveJob!: (value: Response) => void;
    const pendingJob = new Promise<Response>((resolve) => {
      resolveJob = resolve;
    });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/media/replicate/jobs/')) return pendingJob;
      return Promise.resolve(ok({}));
    });
    useReplicateStore.setState({
      selectedCategory: 'stt',
      selectedModel: WHISPER_MODEL,
      runState: 'running',
      result: { kind: 'text', urls: [], jobId: 'job-stt' },
      error: null,
      budgetExceeded: false,
    });

    wrap(<ResultPanel medium="audio" />);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/media/replicate/jobs/job-stt')
    );

    act(() => {
      useReplicateStore.setState({ selectedModel: OTHER_MODEL });
    });

    await act(async () => {
      resolveJob(
        ok({
          status: 'completed',
          result: { kind: 'text', urls: [], text: 'old model transcript' },
          error: null,
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByText('old model transcript')).toBeNull();
    expect(useReplicateStore.getState().runState).toBe('idle');
    expect(useReplicateStore.getState().result).toBeNull();
  });

  it('KAN-2687: clears the displayed result when the model selection changes', () => {
    useReplicateStore.setState({
      selectedCategory: 'stt',
      selectedModel: WHISPER_MODEL,
      runState: 'success',
      result: { kind: 'text', urls: [], text: 'old model transcript' },
      error: null,
      budgetExceeded: false,
    });

    wrap(<ResultPanel medium="audio" />);
    expect(screen.getByText('old model transcript')).toBeTruthy();

    act(() => {
      useReplicateStore.getState().setSelectedModel(OTHER_MODEL);
    });

    expect(screen.queryByText('old model transcript')).toBeNull();
    expect(useReplicateStore.getState().result).toBeNull();
    expect(useReplicateStore.getState().runState).toBe('idle');
  });
});

describe('ResultPanel budget refusal', () => {
  it('shows the budget message with a Settings → AI link and no Replicate-balance advice', () => {
    setErrorState(
      'AI budget exceeded — contact your admin to increase limits.',
      true
    );

    render(<ResultPanel medium="image" />);

    expect(
      screen.getByText(
        'AI budget exceeded — contact your admin to increase limits.'
      )
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open settings' }).getAttribute('href')).toBe(
      '/settings/ai/llm-providers'
    );
    expect(screen.queryByText(/Replicate balance/)).toBeNull();
  });

  it('keeps the Replicate-balance advice for a non-budget failure', () => {
    setErrorState('Generation failed', false);

    render(<ResultPanel medium="image" />);

    expect(screen.getByText(/Replicate balance/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open settings' })).toBeNull();
  });
});
