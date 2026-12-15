import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

import { useGenerate } from './use-generate';
import { useReplicateStore } from './replicate.store';

const ok = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

const Harness = () => {
  const generate = useGenerate();
  return (
    <button type="button" onClick={() => generate()}>
      Generate
    </button>
  );
};

beforeEach(() => {
  useReplicateStore.getState().reset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(ok({ jobId: 'job-1' }));
  useReplicateStore.setState({
    selectedCategory: 'video-background',
    selectedModel: {
      id: 'acme/sdxl',
      name: 'SDXL',
      coverImageUrl: null,
      warm: true,
      versionId: 'v1',
      inputSchema: {
        required: ['prompt'],
        properties: { prompt: { type: 'string', title: 'Prompt' } },
      },
    },
    formInput: { prompt: 'remove the background' },
    saveFolderId: null,
  });
});

afterEach(() => {
  cleanup();
  useReplicateStore.getState().reset();
});

describe('useGenerate routing', () => {
  it('routes Video Background to the async video operation', async () => {
    // The allowlist defines video-background as a video/async category. The
    // hardcoded Async list omitted it, so the run failed with "Unknown category".
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/media/replicate/run/async');
    expect(JSON.parse((init as RequestInit).body as string).operation).toBe('video');
    expect(useReplicateStore.getState().error).toBeNull();
  });
});
