import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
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

beforeEach(() => {
  useReplicateStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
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
