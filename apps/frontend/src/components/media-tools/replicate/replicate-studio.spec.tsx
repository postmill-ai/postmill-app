import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string) =>
      fallback,
}));

import { GenerateButton, ReplicateStudio } from './replicate-studio';
import { useReplicateStore } from './replicate.store';

const MODEL = {
  id: 'bytedance/seedance-1-pro',
  name: 'Seedance 1 Pro',
  coverImageUrl: null as null,
  warm: true,
  versionId: 'v1',
  inputSchema: { required: ['prompt', 'image', 'duration'] },
};

const renderGenerateButton = (saveFolderId: string | null | undefined) => {
  useReplicateStore.setState({
    selectedModel: MODEL,
    formInput: {
      prompt: 'A rocket launching',
      image: { fileId: 'image-1', url: '/uploads/rocket.png' },
      duration: 5,
    },
    runState: 'idle',
    saveFolderId,
  });
  return render(<GenerateButton category="image-to-video" />);
};

describe('GenerateButton save destination', () => {
  beforeEach(() => {
    useReplicateStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useReplicateStore.getState().reset();
  });

  it('allows generating into the Files root', () => {
    renderGenerateButton(null);

    expect(screen.getByRole('button', { name: 'Generate' })).toHaveProperty('disabled', false);
    expect(screen.queryByText('Pick a save folder before generating.')).toBeNull();
  });

  it('blocks generating when no save destination is selected', () => {
    renderGenerateButton(undefined);

    expect(screen.getByRole('button', { name: 'Generate' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Pick a save folder before generating.')).toBeDefined();
  });

  it('allows generating into an actual folder', () => {
    renderGenerateButton('folder-1');

    expect(screen.getByRole('button', { name: 'Generate' })).toHaveProperty('disabled', false);
    expect(screen.queryByText('Pick a save folder before generating.')).toBeNull();
  });
});

describe('ReplicateStudio model picker lock', () => {
  const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

  beforeEach(() => {
    useReplicateStore.getState().reset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/media/replicate/status') return ok({ configured: true });
      if (url === '/media/replicate/categories') {
        return ok([
          {
            key: 'stt',
            medium: 'audio',
            label: 'Speech to Text',
            execution: 'sync',
          },
        ]);
      }
      if (url === '/media/replicate/categories/stt/models') {
        return ok([
          {
            id: 'openai/whisper',
            name: 'Whisper',
            description: '',
            coverImageUrl: null,
            runCount: 1,
            warm: false,
            pricing: 'output',
            price: null,
          },
        ]);
      }
      if (url === '/files/folders') return ok([]);
      return ok({});
    });
    useReplicateStore.setState({
      selectedCategory: 'stt',
      selectedModel: {
        ...MODEL,
        id: 'openai/whisper',
        name: 'Whisper',
        inputSchema: { required: [], properties: {} },
      },
      runState: 'running',
      result: null,
      saveFolderId: null,
    });
  });

  afterEach(() => {
    cleanup();
    useReplicateStore.getState().reset();
  });

  it('disables the full-studio model picker while a run is in flight', async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      value: 1200,
      writable: true,
      configurable: true,
    });
    try {
      render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <ReplicateStudio />
        </SWRConfig>
      );

      const select = (await screen.findByLabelText('Model')) as HTMLSelectElement;
      await waitFor(() => expect(select.disabled).toBe(true));

      act(() => {
        useReplicateStore.setState({
          runState: 'success',
          result: { kind: 'text', urls: [], text: 'done' },
        });
      });

      await waitFor(() => expect(select.disabled).toBe(false));
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        value: originalWidth,
        writable: true,
        configurable: true,
      });
    }
  });
});
