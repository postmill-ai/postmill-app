import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) =>
    key === 'transcript_unavailable'
      ? 'Transcript unavailable (translated)'
      : fallback || key,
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

beforeEach(() => {
  useReplicateStore.getState().reset();
  fetchMock.mockReset();
});

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;
const wrap = (ui: React.ReactElement) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>
  );

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
});


describe('ResultPanel completed transcript loading', () => {
  const setRunningJob = (category: string, jobId: string) => {
    useReplicateStore.setState({
      selectedModel: MODEL,
      selectedCategory: category,
      runState: 'running',
      result: { kind: 'text', urls: [], jobId },
      error: null,
      budgetExceeded: false,
    });
  };

  it('KAN-2579: shows an error and retry when a completed transcript could not be loaded', async () => {
    fetchMock.mockResolvedValue(
      ok({
        status: 'completed',
        result: { kind: 'text', urls: [] },
        error: 'Transcript could not be loaded. Please try again.',
        errorCode: 'transcript_unavailable',
      })
    );
    setRunningJob('stt', 'job-stt-error');

    wrap(<ResultPanel medium="audio" />);

    await waitFor(() =>
      expect(screen.getByText('Transcript unavailable (translated)')).toBeTruthy()
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('No speech was detected.')).toBeNull();
  });

  it('KAN-2579: renders a genuinely empty transcript instead of a blank success result', async () => {
    fetchMock.mockResolvedValue(
      ok({
        status: 'completed',
        result: { kind: 'text', urls: [], text: '' },
        error: null,
      })
    );
    setRunningJob('stt', 'job-stt-empty');

    wrap(<ResultPanel medium="audio" />);

    expect(await screen.findByText('No speech was detected.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New' })).toBeTruthy();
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
